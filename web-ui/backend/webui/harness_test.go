package webui

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"sync"
	"testing"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/test/bufconn"

	"github.com/fredcamps/charmego/internal/catalog"
	"github.com/fredcamps/charmego/internal/changefeed"
	"github.com/fredcamps/charmego/internal/config"
	"github.com/fredcamps/charmego/internal/server"
)

const adminPassword = "admin-password"

// harness runs an in-process CharmeGo over bufconn behind a webui Handler
// served by httptest.
type harness struct {
	t    *testing.T
	web  *Handler
	http *httptest.Server
	conn *grpc.ClientConn
	auth *server.Auth

	settings config.Settings

	mu  sync.Mutex // guards the fields below
	lis *bufconn.Listener
	srv *server.Server
	cat *catalog.Catalog
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	h := &harness{t: t}
	h.settings = config.Default()
	h.settings.DataDirectory = t.TempDir()
	h.settings.VectorDimension = 3
	h.startCharmeGo()
	t.Cleanup(h.stopCharmeGo)

	conn, err := grpc.NewClient("passthrough:///bufnet",
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) {
			h.mu.Lock()
			lis := h.lis
			h.mu.Unlock()
			return lis.DialContext(ctx)
		}),
		grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	h.conn = conn
	t.Cleanup(func() { conn.Close() })

	web, err := New(Options{
		SessionKey: bytes.Repeat([]byte{7}, 32),
		Log:        slog.New(slog.NewTextHandler(io.Discard, nil)),
	}, conn)
	if err != nil {
		t.Fatal(err)
	}
	h.web = web
	t.Cleanup(web.Close)
	h.http = httptest.NewServer(web)
	t.Cleanup(h.http.Close)
	return h
}

// startCharmeGo opens the catalog and auth store and serves them on a new
// bufconn listener.
func (h *harness) startCharmeGo() {
	h.t.Helper()
	broker := changefeed.NewBroker()
	cat, err := catalog.Open(h.settings, catalog.WithBroker(broker))
	if err != nil {
		h.t.Fatal(err)
	}
	auth, err := server.OpenAuth(h.settings.DataDirectory+"/users.json", adminPassword)
	if err != nil {
		h.t.Fatal(err)
	}
	auth.SetBroker(broker)
	srv := server.New(h.settings, cat, auth, slog.New(slog.NewTextHandler(io.Discard, nil)), server.WithBroker(broker))
	lis := bufconn.Listen(1 << 20)
	go srv.Serve(lis)
	h.mu.Lock()
	h.lis, h.srv, h.cat, h.auth = lis, srv, cat, auth
	h.mu.Unlock()
}

func (h *harness) stopCharmeGo() {
	h.mu.Lock()
	srv, cat := h.srv, h.cat
	h.srv, h.cat = nil, nil
	h.mu.Unlock()
	if srv != nil {
		srv.Stop()
		cat.Close()
	}
}

// restartCharmeGo stops CharmeGo and starts a fresh server on a new
// listener behind the same client connection. Session tokens do not survive.
func (h *harness) restartCharmeGo() {
	h.t.Helper()
	h.stopCharmeGo()
	h.startCharmeGo()
}

// login returns an HTTP client with a cookie jar logged in as user.
func (h *harness) login(user, pass string) *http.Client {
	h.t.Helper()
	jar, err := cookiejar.New(nil)
	if err != nil {
		h.t.Fatal(err)
	}
	c := &http.Client{Jar: jar}
	resp, body := h.do(c, "POST", "/api/v1/login", map[string]any{"username": user, "password": pass})
	if resp.StatusCode != http.StatusOK {
		h.t.Fatalf("login(%s) = %d %v", user, resp.StatusCode, body)
	}
	return c
}

// do sends a JSON request with the CSRF header and decodes a JSON object
// response (nil for an empty or non-object body).
func (h *harness) do(c *http.Client, method, path string, body any) (*http.Response, map[string]any) {
	h.t.Helper()
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			h.t.Fatal(err)
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, h.http.URL+path, rd)
	if err != nil {
		h.t.Fatal(err)
	}
	req.Header.Set("X-CharmeGo-UI", "1")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	return resp, out
}

// cookie returns the session cookie held by c, or nil.
func (h *harness) cookie(c *http.Client) *http.Cookie {
	u := h.http.URL
	req, _ := http.NewRequest("GET", u, nil)
	for _, ck := range c.Jar.Cookies(req.URL) {
		if ck.Name == cookieName {
			return ck
		}
	}
	return nil
}
