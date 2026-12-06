package webui

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"google.golang.org/grpc/metadata"

	pb "github.com/fredcamps/charmego/internal/server/gen/charmego/v1"
)

type sseEvent struct {
	name  string
	data  map[string]any
	retry string
}

// sseStream reads the events of one GET /api/v1/events response.
type sseStream struct {
	resp   *http.Response
	events chan sseEvent // closed when the response ends
	cancel context.CancelFunc
}

// events opens an SSE stream for c with the given query string. The
// request is cancelled at the end of the test.
func (h *harness) events(c *http.Client, query string) *sseStream {
	h.t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	h.t.Cleanup(cancel)
	req, err := http.NewRequestWithContext(ctx, "GET", h.http.URL+"/api/v1/events?"+query, nil)
	if err != nil {
		h.t.Fatal(err)
	}
	resp, err := c.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	s := &sseStream{resp: resp, events: make(chan sseEvent, 4096), cancel: cancel}
	go func() {
		defer close(s.events)
		defer resp.Body.Close()
		sc := bufio.NewScanner(resp.Body)
		sc.Buffer(make([]byte, 1<<20), 1<<20)
		var ev sseEvent
		for sc.Scan() {
			line := sc.Text()
			switch {
			case line == "":
				if ev.name != "" {
					s.events <- ev
				}
				ev = sseEvent{}
			case strings.HasPrefix(line, "event: "):
				ev.name = strings.TrimPrefix(line, "event: ")
			case strings.HasPrefix(line, "retry: "):
				ev.retry = strings.TrimPrefix(line, "retry: ")
			case strings.HasPrefix(line, "data: "):
				_ = json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &ev.data)
			}
		}
	}()
	return s
}

// next returns the next event, or false if the stream ended. It fails the
// test after timeout.
func (s *sseStream) next(t *testing.T, timeout time.Duration) (sseEvent, bool) {
	t.Helper()
	select {
	case ev, ok := <-s.events:
		return ev, ok
	case <-time.After(timeout):
		t.Fatalf("no event within %v", timeout)
	}
	return sseEvent{}, false
}

// waitFor skips events until one named name arrives.
func (s *sseStream) waitFor(t *testing.T, name string, timeout time.Duration) sseEvent {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		left := time.Until(deadline)
		if left <= 0 {
			t.Fatalf("no %s event within %v", name, timeout)
		}
		ev, ok := s.next(t, left)
		if !ok {
			t.Fatalf("stream ended while waiting for %s", name)
		}
		if ev.name == name {
			return ev
		}
	}
}

// ended waits for the end of the stream.
func (s *sseStream) ended(t *testing.T, timeout time.Duration) {
	t.Helper()
	deadline := time.After(timeout)
	for {
		select {
		case _, ok := <-s.events:
			if !ok {
				return
			}
		case <-deadline:
			t.Fatalf("stream not ended within %v", timeout)
		}
	}
}

func (h *harness) rpc(c *http.Client, path string, body map[string]any) map[string]any {
	h.t.Helper()
	resp, out := h.do(c, "POST", "/api/v1/rpc/"+path, body)
	if resp.StatusCode != http.StatusOK {
		h.t.Fatalf("%s = %d %v", path, resp.StatusCode, out)
	}
	return out
}

func (h *harness) createStore(c *http.Client, db, st string) {
	h.t.Helper()
	h.rpc(c, "DefinitionService/CreateStore", map[string]any{
		"store": map[string]any{"database": db, "store": st}, "engine": "ENGINE_GRAPH"})
}

func (h *harness) insert(c *http.Client, db, st, id string) {
	h.t.Helper()
	h.rpc(c, "DataService/Insert", map[string]any{
		"store": map[string]any{"database": db, "store": st}, "record": map[string]any{"id": id}})
}

func TestEvents_readyThenChange(t *testing.T) {
	h := newHarness(t)
	anon := &http.Client{}
	resp, body := h.do(anon, "GET", "/api/v1/events?database=shop", nil)
	if resp.StatusCode != http.StatusUnauthorized || body["code"] != "UNAUTHENTICATED" {
		t.Fatalf("no session = %d %v", resp.StatusCode, body)
	}

	c := h.login("admin", adminPassword)
	h.rpc(c, "DefinitionService/CreateDatabase", map[string]any{"name": "shop"})
	h.createStore(c, "shop", "items")

	s := h.events(c, "database=shop")
	for k, want := range map[string]string{
		"Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no",
	} {
		if got := s.resp.Header.Get(k); got != want {
			t.Errorf("%s = %q, want %q", k, got, want)
		}
	}
	if got := s.resp.Header.Get("Access-Control-Allow-Origin"); got != "" {
		t.Errorf("CORS header sent: %q", got)
	}
	s.waitFor(t, "ready", 3*time.Second)
	h.insert(c, "shop", "items", "a")
	ev := s.waitFor(t, "change", 3*time.Second)
	rec, _ := ev.data["record"].(map[string]any)
	if ev.data["store"] != "items" || ev.data["kind"] != "CHANGE_KIND_INSERT" || ev.data["id"] != "a" || rec["id"] != "a" {
		t.Fatalf("change = %v", ev.data)
	}
}

func TestEvents_storeFilter(t *testing.T) {
	h := newHarness(t)
	c := h.login("admin", adminPassword)
	h.createStore(c, "default", "a")
	h.createStore(c, "default", "b")
	s := h.events(c, "database=default&store=b")
	s.waitFor(t, "ready", 3*time.Second)
	h.insert(c, "default", "a", "1")
	h.createStore(c, "default", "c")
	h.insert(c, "default", "b", "2")
	h.rpc(c, "DefinitionService/DropStore", map[string]any{"store": map[string]any{"database": "default", "store": "b"}})
	ev := s.waitFor(t, "change", 3*time.Second)
	if ev.data["store"] != "b" || ev.data["id"] != "2" {
		t.Fatalf("first change = %v, want store b id 2", ev.data)
	}
	ev = s.waitFor(t, "catalog", 3*time.Second)
	if ev.data["kind"] != "CATALOG_KIND_STORE_DROPPED" || ev.data["store"] != "b" {
		t.Fatalf("catalog = %v, want STORE_DROPPED b (STORE_CREATED c filtered)", ev.data)
	}
}

func TestEvents_catalogAndHealth(t *testing.T) {
	h := newHarness(t)
	c := h.login("admin", adminPassword)
	s := h.events(c, "database=default")
	s.waitFor(t, "ready", 3*time.Second)
	h.createStore(c, "default", "items")
	h.rpc(c, "DefinitionService/CreateDatabase", map[string]any{"name": "other"})
	ev := s.waitFor(t, "catalog", 3*time.Second)
	if ev.data["kind"] != "CATALOG_KIND_STORE_CREATED" || ev.data["database"] != "default" || ev.data["store"] != "items" {
		t.Fatalf("catalog = %v", ev.data)
	}
	ev = s.waitFor(t, "catalog", 3*time.Second) // from the catalog feed
	if ev.data["kind"] != "CATALOG_KIND_DATABASE_CREATED" || ev.data["database"] != "other" {
		t.Fatalf("catalog = %v", ev.data)
	}
	ev = s.waitFor(t, "health", 6*time.Second)
	if ev.data["status"] != "SERVING_STATUS_SERVING" {
		t.Fatalf("health = %v", ev.data)
	}

	// The catalog feed alone, without a database.
	feed := h.events(c, "")
	feed.waitFor(t, "ready", 3*time.Second)
	h.rpc(c, "DefinitionService/CreateDatabase", map[string]any{"name": "third"})
	ev = feed.waitFor(t, "catalog", 3*time.Second)
	if ev.data["kind"] != "CATALOG_KIND_DATABASE_CREATED" || ev.data["database"] != "third" {
		t.Fatalf("catalog feed = %v", ev.data)
	}
}

func TestEvents_statsOnlyForSuperuser(t *testing.T) {
	h := newHarness(t)
	if err := h.auth.CreateUser("reader", "reader-password", false); err != nil {
		t.Fatal(err)
	}
	reader := h.events(h.login("reader", "reader-password"), "stats=1")
	admin := h.events(h.login("admin", adminPassword), "stats=1")

	ev := admin.waitFor(t, "stats", 3*time.Second)
	if _, ok := ev.data["uptimeSeconds"]; !ok {
		t.Fatalf("stats = %v", ev.data)
	}
	deadline := time.After(5 * time.Second)
	for {
		select {
		case ev, ok := <-reader.events:
			if !ok {
				t.Fatal("reader stream ended")
			}
			if ev.name == "stats" || ev.name == "error" {
				t.Fatalf("reader got %s %v", ev.name, ev.data)
			}
			continue
		case <-deadline:
		}
		break
	}
}

// watchStreams returns CharmeGo's count of open Watch streams.
func (h *harness) watchStreams() uint32 {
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
	return st.GetWatchStreams()
}

func TestHub_sharesUpstreamPerSession(t *testing.T) {
	h := newHarness(t)
	c := h.login("admin", adminPassword)
	for range 3 {
		h.events(c, "database=default").waitFor(t, "ready", 3*time.Second)
	}
	// One Watch of the database and one of the catalog feed.
	if n := h.watchStreams(); n != 2 {
		t.Fatalf("watch streams = %d, want 2", n)
	}
	if n := h.web.hub.watchOpens.Load(); n != 2 {
		t.Fatalf("Watch calls = %d, want 2", n)
	}
	other := h.login("admin", adminPassword)
	h.events(other, "database=default").waitFor(t, "ready", 3*time.Second)
	if n := h.watchStreams(); n != 4 {
		t.Fatalf("watch streams with a second session = %d, want 4", n)
	}
}

func TestEvents_charmegoRestart(t *testing.T) {
	h := newHarness(t)
	c := h.login("admin", adminPassword)
	s := h.events(c, "database=default")
	s.waitFor(t, "ready", 3*time.Second)
	h.stopCharmeGo()
	ev := s.waitFor(t, "reset", 5*time.Second)
	if r, _ := ev.data["reason"].(string); r == "" {
		t.Fatalf("reset = %v", ev.data)
	}
	s.ended(t, 3*time.Second)
	h.startCharmeGo()

	// Like EventSource: reconnect after each reset until an error arrives.
	deadline := time.Now().Add(15 * time.Second)
	for {
		if time.Now().After(deadline) {
			t.Fatal("no error event after restart")
		}
		s := h.events(c, "database=default")
		var ev sseEvent
		for {
			var ok bool
			ev, ok = s.next(t, 10*time.Second)
			if !ok || ev.name == "reset" || ev.name == "error" {
				break
			}
		}
		s.cancel()
		if ev.name == "error" {
			if ev.data["code"] != "UNAUTHENTICATED" {
				t.Fatalf("error = %v", ev.data)
			}
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func TestEvents_databaseDropped(t *testing.T) {
	h := newHarness(t)
	c := h.login("admin", adminPassword)
	h.rpc(c, "DefinitionService/CreateDatabase", map[string]any{"name": "shop"})
	s := h.events(c, "database=shop")
	s.waitFor(t, "ready", 3*time.Second)
	h.rpc(c, "DefinitionService/DropDatabase", map[string]any{"name": "shop"})
	var drops int
	for {
		ev, ok := s.next(t, 5*time.Second)
		if !ok {
			t.Fatal("stream ended without reset")
		}
		if ev.name == "catalog" && ev.data["kind"] == "CATALOG_KIND_DATABASE_DROPPED" {
			drops++
		}
		if ev.name == "reset" {
			if ev.data["reason"] != "database dropped" {
				t.Fatalf("reset = %v", ev.data)
			}
			break
		}
	}
	if drops != 1 {
		t.Fatalf("DATABASE_DROPPED events = %d, want 1", drops)
	}
	s.ended(t, 3*time.Second)
}

func TestEvents_databaseRenamed(t *testing.T) {
	h := newHarness(t)
	c := h.login("admin", adminPassword)
	h.rpc(c, "DefinitionService/CreateDatabase", map[string]any{"name": "shop"})
	s := h.events(c, "database=shop")
	s.waitFor(t, "ready", 3*time.Second)
	h.rpc(c, "DefinitionService/RenameDatabase", map[string]any{"name": "shop", "newName": "store2"})
	var renames int
	for {
		ev, ok := s.next(t, 5*time.Second)
		if !ok {
			t.Fatal("stream ended without reset")
		}
		if ev.name == "catalog" && ev.data["kind"] == "CATALOG_KIND_DATABASE_RENAMED" {
			renames++
			if ev.data["newName"] != "store2" {
				t.Fatalf("catalog = %v", ev.data)
			}
		}
		if ev.name == "reset" {
			if ev.data["reason"] != "database renamed" {
				t.Fatalf("reset = %v", ev.data)
			}
			break
		}
	}
	if renames != 1 {
		t.Fatalf("DATABASE_RENAMED events = %d, want 1", renames)
	}
	s.ended(t, 3*time.Second)
}

// dropSinks closes every sink of the hub's feeds of kind, as the hub does
// with a sink that is too slow.
func dropSinks(hb *hub, kind feedKind) {
	hb.mu.Lock()
	defer hb.mu.Unlock()
	for _, f := range hb.feeds {
		if f.key.kind != kind {
			continue
		}
		for s := range f.sinks {
			delete(f.sinks, s)
			close(s)
		}
	}
}

func TestEvents_droppedSinkGetsReset(t *testing.T) {
	h := newHarness(t)
	c := h.login("admin", adminPassword)
	s := h.events(c, "database=default")
	s.waitFor(t, "ready", 3*time.Second)
	dropSinks(h.web.hub, feedHealth)
	ev := s.waitFor(t, "reset", 3*time.Second)
	if ev.data["reason"] != "lagged" {
		t.Fatalf("reset = %v", ev.data)
	}
	s.ended(t, 3*time.Second)
}

func TestEvents_unavailableResetSetsRetry(t *testing.T) {
	h := newHarness(t)
	c := h.login("admin", adminPassword)
	s := h.events(c, "database=default")
	s.waitFor(t, "ready", 3*time.Second)
	h.stopCharmeGo()
	ev := s.waitFor(t, "reset", 5*time.Second)
	if ev.data["reason"] != "upstream unavailable" || ev.retry != "5000" {
		t.Fatalf("reset = %v retry %q", ev.data, ev.retry)
	}
}

func TestEvents_openedAfterCloseGetsUnavailableReset(t *testing.T) {
	h := newHarness(t)
	c := h.login("admin", adminPassword)
	h.web.Close() // between Close and server Shutdown
	s := h.events(c, "database=default")
	ev := s.waitFor(t, "reset", 3*time.Second)
	if ev.data["reason"] != "upstream unavailable" || ev.retry != "5000" {
		t.Fatalf("reset = %v retry %q", ev.data, ev.retry)
	}
}
