package webui

import (
	"bytes"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func staticHarness(t *testing.T) (*harness, string) {
	t.Helper()
	h := newHarness(t)
	dir := t.TempDir()
	must := func(err error) {
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.WriteFile(filepath.Join(dir, "index.html"), []byte("<html>app</html>"), 0o644))
	must(os.WriteFile(filepath.Join(dir, "app.js"), []byte("console.log(1)"), 0o644))
	web, err := New(Options{SessionKey: bytes.Repeat([]byte{7}, 32), StaticDir: dir}, h.conn)
	must(err)
	t.Cleanup(web.Close)
	h.web = web
	srv := httptest.NewServer(web)
	t.Cleanup(srv.Close)
	h.http = srv
	return h, dir
}

func get(t *testing.T, url string) (*http.Response, string) {
	t.Helper()
	resp, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp, string(b)
}

func TestStatic_spaFallback(t *testing.T) {
	h, _ := staticHarness(t)
	for _, p := range []string{"/", "/db/shop/g"} {
		resp, body := get(t, h.http.URL+p)
		if resp.StatusCode != 200 || body != "<html>app</html>" {
			t.Errorf("%s = %d %q", p, resp.StatusCode, body)
		}
	}
	resp, body := get(t, h.http.URL+"/app.js")
	if resp.StatusCode != 200 || body != "console.log(1)" || !strings.Contains(resp.Header.Get("Content-Type"), "javascript") {
		t.Errorf("/app.js = %d %q %q", resp.StatusCode, body, resp.Header.Get("Content-Type"))
	}
	if resp, _ := get(t, h.http.URL+"/missing.js"); resp.StatusCode != 404 {
		t.Errorf("/missing.js = %d", resp.StatusCode)
	}
	if resp, _ := get(t, h.http.URL+"/../../etc/passwd"); resp.StatusCode != 200 && resp.StatusCode != 404 {
		t.Errorf("traversal = %d", resp.StatusCode)
	}
	for _, p := range []string{"/api/v1/nope", "/api/v1/rpc/X"} {
		resp, body := h.do(http.DefaultClient, "GET", p, nil)
		if resp.StatusCode != 404 || body["code"] != "NOT_FOUND" || !strings.HasPrefix(resp.Header.Get("Content-Type"), "application/json") {
			t.Errorf("%s = %d %v", p, resp.StatusCode, body)
		}
	}
	// POST to a static path is refused.
	r, err := http.Post(h.http.URL+"/", "text/plain", nil)
	if err != nil {
		t.Fatal(err)
	}
	r.Body.Close()
	if r.StatusCode != 405 {
		t.Errorf("POST / = %d", r.StatusCode)
	}
}

func TestNew_missingStaticDir(t *testing.T) {
	h := newHarness(t)
	_, err := New(Options{SessionKey: bytes.Repeat([]byte{7}, 32), StaticDir: filepath.Join(t.TempDir(), "nope")}, h.conn)
	if err == nil {
		t.Fatal("want error for missing static dir")
	}
}

func TestSecurityHeaders(t *testing.T) {
	h, _ := staticHarness(t)
	c := h.login("admin", adminPassword)
	want := map[string]string{
		"X-Content-Type-Options":  "nosniff",
		"Referrer-Policy":         "same-origin",
		"X-Frame-Options":         "DENY",
		"Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
	}
	check := func(name string, resp *http.Response) {
		t.Helper()
		for k, v := range want {
			if got := resp.Header.Get(k); got != v {
				t.Errorf("%s: %s = %q", name, k, got)
			}
		}
		if resp.Header.Get("Access-Control-Allow-Origin") != "" {
			t.Errorf("%s: CORS header present", name)
		}
	}
	resp, _ := get(t, h.http.URL+"/")
	check("static", resp)
	resp, _ = get(t, h.http.URL+"/missing.js")
	check("static 404", resp)
	resp, _ = h.do(c, "GET", "/api/v1/session", nil)
	check("api", resp)
	resp, _ = h.do(nil2(), "GET", "/api/v1/session", nil)
	check("api 401", resp)
	s := h.events(c, "")
	check("sse", s.resp)
}

func nil2() *http.Client { return &http.Client{} }

type lockedBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuf) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuf) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

func TestRequestLog_noSecrets(t *testing.T) {
	h := newHarness(t)
	var buf lockedBuf
	web, err := New(Options{
		SessionKey: bytes.Repeat([]byte{7}, 32),
		Log:        slog.New(slog.NewTextHandler(&buf, nil)),
	}, h.conn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(web.Close)
	srv := httptest.NewServer(web)
	t.Cleanup(srv.Close)
	h.http = srv

	c := h.login("admin", adminPassword)
	loginLine := ""
	for _, l := range strings.Split(buf.String(), "\n") {
		if strings.Contains(l, "/api/v1/login") {
			loginLine = l
		}
	}
	if !strings.Contains(loginLine, "user=admin") {
		t.Errorf("login request logged without its user: %q", loginLine)
	}
	ck := h.cookie(c)
	if ck == nil {
		t.Fatal("no cookie")
	}
	resp, _ := h.do(c, "POST", "/api/v1/rpc/QueryService/Get", map[string]any{"database": "x", "store": "y", "id": "1"})
	_ = resp
	// Token: read it back from the session cookie via the handler.
	req, _ := http.NewRequest("GET", srv.URL+"/api/v1/session", nil)
	req.AddCookie(ck)
	sess, ok := web.sessionFrom(req)
	if !ok {
		t.Fatal("session not readable")
	}
	log := buf.String()
	for _, want := range []string{"/api/v1/login", "/api/v1/rpc/QueryService/Get", "admin"} {
		if !strings.Contains(log, want) {
			t.Errorf("log lacks %q:\n%s", want, log)
		}
	}
	for name, secret := range map[string]string{"password": adminPassword, "cookie": ck.Value, "token": sess.Token} {
		if secret != "" && strings.Contains(log, secret) {
			t.Errorf("log leaks %s", name)
		}
	}
}

func TestClose_endsSSE(t *testing.T) {
	h := newHarness(t)
	c := h.login("admin", adminPassword)
	s := h.events(c, "")
	if ev, ok := s.next(t, 3*time.Second); !ok || ev.name == "" {
		t.Fatalf("first event = %v %v", ev, ok)
	}
	h.web.Close()
	deadline := time.After(time.Second)
	for {
		select {
		case _, ok := <-s.events:
			if !ok {
				return
			}
		case <-deadline:
			t.Fatal("stream did not end within 1s of Close")
		}
	}
}
