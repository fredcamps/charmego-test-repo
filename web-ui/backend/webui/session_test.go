package webui

import (
	"bytes"
	"context"
	"encoding/base64"
	"net/http"
	"testing"
	"time"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"

	pb "github.com/fredcamps/charmego/internal/server/gen/charmego/v1"
)

func newBare(t *testing.T, key byte, now func() time.Time) *Handler {
	t.Helper()
	h, err := New(Options{SessionKey: bytes.Repeat([]byte{key}, 32), Now: now}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(h.Close)
	return h
}

func TestSession_roundTrip(t *testing.T) {
	now := time.Unix(1_000_000, 0)
	h := newBare(t, 1, func() time.Time { return now })
	in := session{Token: "tok", Username: "bob", Superuser: true, ExpiresAt: now.Add(time.Hour)}
	c, err := h.sealSession(in)
	if err != nil {
		t.Fatal(err)
	}
	out, ok := h.openSession(c)
	if !ok || out.Token != "tok" || out.Username != "bob" || !out.Superuser || !out.ExpiresAt.Equal(in.ExpiresAt) {
		t.Fatalf("got %+v ok=%v", out, ok)
	}
	c2, _ := h.sealSession(in)
	if c == c2 {
		t.Fatal("nonce reused")
	}
}

func TestSession_rejectsTamperedAndForeign(t *testing.T) {
	now := time.Unix(1_000_000, 0)
	clock := func() time.Time { return now }
	h := newBare(t, 1, clock)
	other := newBare(t, 2, clock)
	valid := session{Token: "tok", Username: "bob", ExpiresAt: now.Add(time.Hour)}
	c, _ := h.sealSession(valid)
	raw, _ := base64.RawURLEncoding.DecodeString(c)
	flip := append([]byte(nil), raw...)
	flip[len(flip)-1] ^= 1
	flipNonce := append([]byte(nil), raw...)
	flipNonce[0] ^= 1
	foreign, _ := other.sealSession(valid)
	expired, _ := h.sealSession(session{Token: "t", Username: "u", ExpiresAt: now.Add(-time.Second)})

	for name, v := range map[string]string{
		"flipped tag":   base64.RawURLEncoding.EncodeToString(flip),
		"flipped nonce": base64.RawURLEncoding.EncodeToString(flipNonce),
		"truncated":     base64.RawURLEncoding.EncodeToString(raw[:len(raw)-5]),
		"tiny":          base64.RawURLEncoding.EncodeToString(raw[:3]),
		"empty":         "",
		"foreign key":   foreign,
		"not base64":    "@@@not base64@@@",
		"expired":       expired,
	} {
		if _, ok := h.openSession(v); ok {
			t.Errorf("%s: accepted", name)
		}
	}

	// Over HTTP a bad cookie is a plain 401, never a 500.
	rec := newHarness(t)
	req, _ := http.NewRequest("GET", rec.http.URL+"/api/v1/session", nil)
	req.Header.Set("X-CharmeGo-UI", "1")
	req.AddCookie(&http.Cookie{Name: cookieName, Value: foreign})
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("status = %d", resp.StatusCode)
	}
}

func TestLogin_setsCookie(t *testing.T) {
	h := newHarness(t)
	before := time.Now()
	c := h.login("admin", adminPassword)
	ck := h.cookie(c)
	if ck == nil {
		t.Fatal("no session cookie")
	}
	// Inspect attributes from a raw login.
	resp, body := h.do(&http.Client{}, "POST", "/api/v1/login", map[string]any{"username": "admin", "password": adminPassword})
	var set *http.Cookie
	for _, k := range resp.Cookies() {
		if k.Name == cookieName {
			set = k
		}
	}
	if set == nil || !set.HttpOnly || set.SameSite != http.SameSiteStrictMode || set.Path != "/" || set.Secure {
		t.Fatalf("cookie = %+v", set)
	}
	exp := int64(body["expiresAt"].(float64))
	if d := set.Expires.Unix() - exp; d < -1 || d > 1 {
		t.Fatalf("cookie expires %v, token expires %d", set.Expires, exp)
	}
	if time.Unix(exp, 0).Before(before) {
		t.Fatal("already expired")
	}

	resp, body = h.do(c, "GET", "/api/v1/session", nil)
	if resp.StatusCode != 200 || body["username"] != "admin" || body["superuser"] != true {
		t.Fatalf("session = %d %v", resp.StatusCode, body)
	}
}

func TestLogin_badPassword(t *testing.T) {
	h := newHarness(t)
	resp, body := h.do(&http.Client{}, "POST", "/api/v1/login", map[string]any{"username": "admin", "password": "wrong"})
	if resp.StatusCode != 401 || body["code"] != "UNAUTHENTICATED" {
		t.Fatalf("got %d %v", resp.StatusCode, body)
	}
	if len(resp.Cookies()) != 0 {
		t.Fatalf("cookies set: %v", resp.Cookies())
	}
}

func TestLogin_nonSuperuser(t *testing.T) {
	h := newHarness(t)
	if err := h.auth.CreateUser("reader", "reader-password", false); err != nil {
		t.Fatal(err)
	}
	c := h.login("reader", "reader-password")
	resp, body := h.do(c, "GET", "/api/v1/session", nil)
	if resp.StatusCode != 200 || body["username"] != "reader" || body["superuser"] != false {
		t.Fatalf("session = %d %v", resp.StatusCode, body)
	}
}

func TestLogout_clearsCookie(t *testing.T) {
	h := newHarness(t)
	c := h.login("admin", adminPassword)
	s, ok := h.web.openSession(h.cookie(c).Value)
	if !ok {
		t.Fatal("cookie not openable")
	}
	resp, _ := h.do(c, "POST", "/api/v1/logout", nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("logout = %d", resp.StatusCode)
	}
	if h.cookie(c) != nil {
		t.Fatal("cookie not cleared")
	}
	resp, body := h.do(c, "GET", "/api/v1/session", nil)
	if resp.StatusCode != 401 {
		t.Fatalf("session after logout = %d %v", resp.StatusCode, body)
	}
	// The token itself is dead upstream.
	ctx := metadata.AppendToOutgoingContext(context.Background(), "authorization", "Bearer "+s.Token)
	_, err := pb.NewControlServiceClient(h.conn).ListUsers(ctx, &pb.ListUsersRequest{})
	if status.Code(err) != codes.Unauthenticated {
		t.Fatalf("upstream after logout: %v", err)
	}
}

func TestCSRF_headerRequired(t *testing.T) {
	h := newHarness(t)
	payload := `{"username":"admin","password":"` + adminPassword + `"}`
	req, _ := http.NewRequest("POST", h.http.URL+"/api/v1/login", bytes.NewReader([]byte(payload)))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 403 {
		t.Fatalf("without header = %d", resp.StatusCode)
	}
	resp, _ = h.do(&http.Client{}, "POST", "/api/v1/login", map[string]any{"username": "admin", "password": adminPassword})
	if resp.StatusCode != 200 {
		t.Fatalf("with header = %d", resp.StatusCode)
	}
}

func TestNoCORSHeaders(t *testing.T) {
	h := newHarness(t)
	for _, method := range []string{"GET", "POST", "OPTIONS"} {
		req, _ := http.NewRequest(method, h.http.URL+"/api/v1/session", nil)
		req.Header.Set("Origin", "http://evil.test")
		req.Header.Set("X-CharmeGo-UI", "1")
		req.Header.Set("Access-Control-Request-Method", "GET")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		for k := range resp.Header {
			if len(k) >= 14 && k[:14] == "Access-Control" {
				t.Errorf("%s: header %s present", method, k)
			}
		}
	}
}

func TestSession_deadTokenIsUnauthenticated(t *testing.T) {
	h := newHarness(t)
	c := h.login("admin", adminPassword)
	if resp, body := h.do(c, "GET", "/api/v1/session", nil); resp.StatusCode != 200 || body["username"] != "admin" {
		t.Fatalf("session = %d %v", resp.StatusCode, body)
	}
	h.restartCharmeGo() // tokens do not survive
	resp, body := h.do(c, "GET", "/api/v1/session", nil)
	if resp.StatusCode != 401 || body["code"] != "UNAUTHENTICATED" {
		t.Fatalf("session after restart = %d %v", resp.StatusCode, body)
	}
	if h.cookie(c) != nil {
		t.Fatal("cookie not cleared")
	}
}

func TestSession_upstreamDownIs503(t *testing.T) {
	h := newHarness(t)
	c := h.login("admin", adminPassword)
	h.stopCharmeGo()
	resp, body := h.do(c, "GET", "/api/v1/session", nil)
	if resp.StatusCode != 503 || body["code"] != "UNAVAILABLE" {
		t.Fatalf("session = %d %v", resp.StatusCode, body)
	}
	if h.cookie(c) == nil {
		t.Fatal("cookie must survive an outage")
	}
}

func TestAPI_noStore(t *testing.T) {
	h := newHarness(t)
	c := h.login("admin", adminPassword)
	for _, p := range []string{"/api/v1/session", "/api/v1/nope"} {
		resp, _ := h.do(c, "GET", p, nil)
		if got := resp.Header.Get("Cache-Control"); got != "no-store" {
			t.Errorf("%s Cache-Control = %q", p, got)
		}
	}
	resp, err := http.Get(h.http.URL + "/api/v1/session") // no CSRF header: 403
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Errorf("no csrf Cache-Control = %q", got)
	}
}
