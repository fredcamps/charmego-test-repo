package webui

import (
	"bytes"
	"context"
	"net/http"
	"strings"
	"testing"

	"google.golang.org/grpc/metadata"

	pb "github.com/fredcamps/charmego/internal/server/gen/charmego/v1"
)

func TestRPC_roundTrip(t *testing.T) {
	h := newHarness(t)
	c := h.login("admin", adminPassword)

	resp, body := h.do(c, "POST", "/api/v1/rpc/DefinitionService/CreateDatabase", map[string]any{"name": "shop"})
	if resp.StatusCode != 200 || len(body) != 0 {
		t.Fatalf("CreateDatabase = %d %v", resp.StatusCode, body)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "application/json" {
		t.Fatalf("content-type = %q", ct)
	}
	resp, body = h.do(c, "POST", "/api/v1/rpc/DefinitionService/ListDatabases", map[string]any{})
	names, _ := body["names"].([]any)
	if resp.StatusCode != 200 || !contains(names, "shop") {
		t.Fatalf("ListDatabases = %d %v", resp.StatusCode, body)
	}
	resp, body = h.do(c, "POST", "/api/v1/rpc/DefinitionService/CreateStore", map[string]any{
		"store": map[string]any{"database": "shop", "store": "items"}, "engine": "ENGINE_GRAPH"})
	if resp.StatusCode != 200 {
		t.Fatalf("CreateStore = %d %v", resp.StatusCode, body)
	}
	resp, body = h.do(c, "POST", "/api/v1/rpc/DefinitionService/DescribeStore", map[string]any{
		"store": map[string]any{"database": "shop", "store": "items"}})
	if resp.StatusCode != 200 || body["recordCount"] != "0" {
		t.Fatalf("DescribeStore = %d %v (want recordCount \"0\")", resp.StatusCode, body)
	}
}

func contains(l []any, s string) bool {
	for _, v := range l {
		if v == s {
			return true
		}
	}
	return false
}

func TestRPC_statusMapping(t *testing.T) {
	h := newHarness(t)
	if err := h.auth.CreateUser("reader", "reader-password", false); err != nil {
		t.Fatal(err)
	}
	admin := h.login("admin", adminPassword)
	reader := h.login("reader", "reader-password")
	h.do(admin, "POST", "/api/v1/rpc/DefinitionService/CreateDatabase", map[string]any{"name": "dup"})
	ref := map[string]any{"database": "default", "store": "nope"}

	tests := []struct {
		name   string
		client *http.Client
		path   string
		body   map[string]any
		status int
		code   string
	}{
		{"bad name", admin, "DefinitionService/CreateDatabase", map[string]any{"name": "Bad Name!"}, 400, "INVALID_ARGUMENT"},
		{"duplicate", admin, "DefinitionService/CreateDatabase", map[string]any{"name": "dup"}, 409, "ALREADY_EXISTS"},
		{"drop default", admin, "DefinitionService/DropDatabase", map[string]any{"name": "default"}, 412, "FAILED_PRECONDITION"},
		{"missing store", admin, "DefinitionService/DescribeStore", map[string]any{"store": ref}, 404, "NOT_FOUND"},
		{"reader create", reader, "DefinitionService/CreateStore", map[string]any{"store": ref}, 403, "PERMISSION_DENIED"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			resp, body := h.do(tc.client, "POST", "/api/v1/rpc/"+tc.path, tc.body)
			if resp.StatusCode != tc.status || body["code"] != tc.code {
				t.Fatalf("got %d %v, want %d %s", resp.StatusCode, body, tc.status, tc.code)
			}
			if m, _ := body["message"].(string); m == "" {
				t.Fatalf("empty message: %v", body)
			}
		})
	}
}

// upstreamCalls sums every upstream call count except Stats itself.
func (h *harness) upstreamCalls() uint64 {
	h.t.Helper()
	resp, err := h.login2().Login(context.Background(), &pb.LoginRequest{Username: "admin", Password: adminPassword})
	if err != nil {
		h.t.Fatal(err)
	}
	ctx := metadata.AppendToOutgoingContext(context.Background(), "authorization", "Bearer "+resp.GetToken())
	st, err := pb.NewMonitorServiceClient(h.conn).Stats(ctx, &pb.StatsRequest{})
	if err != nil {
		h.t.Fatal(err)
	}
	var n uint64
	for _, m := range st.GetMethods() {
		if !strings.HasSuffix(m.GetMethod(), "/Stats") && !strings.HasSuffix(m.GetMethod(), "/Login") {
			n += m.GetCalls()
		}
	}
	return n
}

func (h *harness) login2() pb.AuthServiceClient { return pb.NewAuthServiceClient(h.conn) }

func TestRPC_refusals(t *testing.T) {
	h := newHarness(t)
	c := h.login("admin", adminPassword)
	before := h.upstreamCalls()

	post := func(path string, body []byte) (int, string) {
		req, _ := http.NewRequest("POST", h.http.URL+"/api/v1/rpc/"+path, bytes.NewReader(body))
		req.Header.Set("X-CharmeGo-UI", "1")
		resp, err := c.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var b bytes.Buffer
		b.ReadFrom(resp.Body)
		if ct := resp.Header.Get("Content-Type"); ct != "application/json" {
			t.Errorf("%s content-type = %q", path, ct)
		}
		return resp.StatusCode, b.String()
	}
	tests := []struct {
		name, path string
		body       []byte
		want       int
	}{
		{"login", "AuthService/Login", []byte(`{}`), 404},
		{"watch", "MonitorService/Watch", []byte(`{}`), 404},
		{"unknown method", "QueryService/Nope", []byte(`{}`), 404},
		{"unknown service", "Unknown/Get", []byte(`{}`), 404},
		{"malformed", "QueryService/Get", []byte(`{`), 400},
		{"unknown field", "DefinitionService/ListDatabases", []byte(`{"bogus":1}`), 400},
		{"too large", "DefinitionService/CreateDatabase", []byte(`{"name":"` + strings.Repeat("a", 9<<20) + `"}`), 413},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, body := post(tc.path, tc.body)
			if got != tc.want {
				t.Fatalf("status = %d (%s), want %d", got, body, tc.want)
			}
			if !strings.Contains(body, `"code"`) {
				t.Fatalf("body = %q", body)
			}
		})
	}
	resp, body := h.do(c, "GET", "/api/v1/rpc/DefinitionService/ListDatabases", nil)
	if resp.StatusCode != 405 {
		t.Fatalf("GET = %d %v", resp.StatusCode, body)
	}
	if after := h.upstreamCalls(); after != before {
		t.Fatalf("upstream calls %d -> %d, refusals must not reach CharmeGo", before, after)
	}
}

func TestRPC_requiresSession(t *testing.T) {
	h := newHarness(t)
	anon := &http.Client{}
	resp, body := h.do(anon, "POST", "/api/v1/rpc/DefinitionService/ListDatabases", map[string]any{})
	if resp.StatusCode != 401 || body["code"] != "UNAUTHENTICATED" {
		t.Fatalf("no cookie = %d %v", resp.StatusCode, body)
	}
	resp, body = h.do(anon, "POST", "/api/v1/rpc/MonitorService/Health", map[string]any{})
	if resp.StatusCode != 200 {
		t.Fatalf("Health without cookie = %d %v", resp.StatusCode, body)
	}
}

func TestRPC_upstreamUnauthenticated(t *testing.T) {
	h := newHarness(t)
	c := h.login("admin", adminPassword)
	ck := h.cookie(c)
	s, ok := h.web.openSession(ck.Value)
	if !ok {
		t.Fatal("cannot open cookie")
	}
	if _, err := h.login2().Logout(bearer(context.Background(), s.Token), &pb.LogoutRequest{}); err != nil {
		t.Fatal(err)
	}
	resp, body := h.do(c, "POST", "/api/v1/rpc/DefinitionService/ListDatabases", map[string]any{})
	if resp.StatusCode != 401 || body["code"] != "UNAUTHENTICATED" {
		t.Fatalf("revoked = %d %v", resp.StatusCode, body)
	}
	cleared := false
	for _, sc := range resp.Cookies() {
		if sc.Name == cookieName && (sc.MaxAge < 0 || sc.Value == "") {
			cleared = true
		}
	}
	if !cleared {
		t.Fatalf("cookie not cleared: %v", resp.Header["Set-Cookie"])
	}
}

func TestRPC_upstreamDown(t *testing.T) {
	h := newHarness(t)
	c := h.login("admin", adminPassword)
	h.stopCharmeGo()
	resp, body := h.do(c, "POST", "/api/v1/rpc/DefinitionService/ListDatabases", map[string]any{})
	if resp.StatusCode != 503 || body["code"] != "UNAVAILABLE" || body["message"] != "cannot reach CharmeGo" {
		t.Fatalf("down = %d %v", resp.StatusCode, body)
	}
}

func TestRPC_alterStoreSchemaPassesThrough(t *testing.T) {
	h := newHarness(t)
	c := h.login("admin", adminPassword)
	store := map[string]any{"database": "default", "store": "items"}
	resp, body := h.do(c, "POST", "/api/v1/rpc/DefinitionService/CreateStore", map[string]any{"store": store, "engine": "ENGINE_GRAPH"})
	if resp.StatusCode != 200 {
		t.Fatalf("CreateStore = %d %v", resp.StatusCode, body)
	}
	resp, body = h.do(c, "POST", "/api/v1/rpc/DefinitionService/AlterStoreSchema", map[string]any{
		"store":  store,
		"schema": map[string]any{"fields": map[string]any{"name": map[string]any{"type": "FIELD_TYPE_STRING", "required": true}}},
	})
	if resp.StatusCode != 200 {
		t.Fatalf("AlterStoreSchema = %d %v", resp.StatusCode, body)
	}
	s, _ := body["store"].(map[string]any)
	sc, _ := s["schema"].(map[string]any)
	f, _ := sc["fields"].(map[string]any)
	if f["name"] == nil {
		t.Fatalf("response = %v, want store.schema.fields.name", body)
	}
}
