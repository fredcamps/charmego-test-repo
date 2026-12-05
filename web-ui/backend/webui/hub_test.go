package webui

import (
	"context"
	"io"
	"log/slog"
	"strconv"
	"strings"
	"testing"
	"time"

	pb "github.com/fredcamps/charmego/internal/server/gen/charmego/v1"
)

// token logs in to CharmeGo directly and returns a fresh session token.
func (h *harness) token(user, pass string) string {
	h.t.Helper()
	resp, err := h.login2().Login(context.Background(), &pb.LoginRequest{Username: user, Password: pass})
	if err != nil {
		h.t.Fatal(err)
	}
	return resp.GetToken()
}

func (h *harness) newHub(linger time.Duration) *hub {
	h.t.Helper()
	hb := newHub(h.conn, linger, slog.New(slog.NewTextHandler(io.Discard, nil)))
	h.t.Cleanup(hb.close)
	return hb
}

// recv returns the next event of s, failing after timeout or if s is closed.
func recv(t *testing.T, s sink, timeout time.Duration) sinkEvent {
	t.Helper()
	select {
	case ev, ok := <-s:
		if !ok {
			t.Fatal("sink closed")
		}
		return ev
	case <-time.After(timeout):
		t.Fatalf("no event within %v", timeout)
	}
	return sinkEvent{}
}

func TestHub_lingerReuse(t *testing.T) {
	h := newHarness(t)
	tok := h.token("admin", adminPassword)
	hb := h.newHub(300 * time.Millisecond)

	s1 := make(sink, sinkBuffer)
	detach := hb.subscribeWatch(tok, "default", s1)
	if ev := recv(t, s1, 3*time.Second); ev.Name != "ready" {
		t.Fatalf("first event = %s", ev.Name)
	}
	detach()
	detach() // idempotent
	time.Sleep(100 * time.Millisecond)

	s2 := make(sink, sinkBuffer)
	detach = hb.subscribeWatch(tok, "default", s2)
	if ev := recv(t, s2, 100*time.Millisecond); ev.Name != "ready" { // already ready: sent at once
		t.Fatalf("first event after reuse = %s", ev.Name)
	}
	if n := hb.watchOpens.Load(); n != 1 {
		t.Fatalf("Watch calls = %d, want 1", n)
	}
	if n := hb.upstreamCount(); n != 1 {
		t.Fatalf("upstreamCount = %d, want 1", n)
	}
	detach()

	// Pollers linger too.
	hs := make(sink, sinkBuffer)
	hb.subscribeHealth(hs)()
	time.Sleep(500 * time.Millisecond)
	if n := hb.upstreamCount(); n != 0 {
		t.Fatalf("upstreamCount after idle = %d, want 0", n)
	}
	if n := hb.watchOpens.Load(); n != 1 {
		t.Fatalf("Watch calls = %d, want 1", n)
	}
}

func TestHub_slowSinkDropped(t *testing.T) {
	h := newHarness(t)
	tok := h.token("admin", adminPassword)
	ctx := bearer(context.Background(), tok)
	ref := &pb.StoreRef{Database: "default", Store: "v"}
	if _, err := pb.NewDefinitionServiceClient(h.conn).CreateStore(ctx,
		&pb.CreateStoreRequest{Store: ref, Engine: pb.Engine_ENGINE_HNSW}); err != nil {
		t.Fatal(err)
	}
	hb := h.newHub(time.Second)

	slow := make(sink, sinkBuffer) // never drained
	defer hb.subscribeWatch(tok, "default", slow)()
	fast := make(sink, sinkBuffer)
	defer hb.subscribeWatch(tok, "default", fast)()
	if ev := recv(t, fast, 3*time.Second); ev.Name != "ready" {
		t.Fatalf("first event = %s", ev.Name)
	}

	const n = 1000
	got := make(chan int, 1)
	go func() {
		changes := 0
		for changes < n {
			select {
			case ev, ok := <-fast:
				if !ok {
					got <- changes
					return
				}
				if ev.Name == "change" {
					changes++
				}
			case <-time.After(10 * time.Second):
				got <- changes
				return
			}
		}
		got <- changes
	}()
	data := pb.NewDataServiceClient(h.conn)
	for i := range n {
		if _, err := data.Insert(ctx, &pb.InsertRequest{Store: ref,
			Record: &pb.Record{Id: strconv.Itoa(i + 1), Vector: []float32{float32(i), 1, 2}}}); err != nil {
			t.Fatal(err)
		}
	}
	if c := <-got; c != n {
		t.Fatalf("fast sink got %d changes, want %d", c, n)
	}
	// The slow sink was removed and closed.
	count := 0
	for closed := false; !closed; {
		select {
		case _, ok := <-slow:
			if ok {
				count++
			} else {
				closed = true
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("slow sink not closed (%d events)", count)
		}
	}
	if count > sinkBuffer {
		t.Fatalf("slow sink held %d events", count)
	}
	if n := hb.upstreamCount(); n != 1 {
		t.Fatalf("upstreamCount = %d, want 1 (the shared upstream survives)", n)
	}
}

func TestHub_healthWhileDown(t *testing.T) {
	h := newHarness(t)
	hb := h.newHub(time.Second)
	s := make(sink, sinkBuffer)
	defer hb.subscribeHealth(s)()
	if ev := recv(t, s, 3*time.Second); ev.Name != "health" || !strings.Contains(string(ev.Data), "SERVING_STATUS_SERVING") {
		t.Fatalf("first health = %s %s", ev.Name, ev.Data)
	}
	h.stopCharmeGo()
	ev := recv(t, s, 6*time.Second)
	if ev.Name != "health" || !strings.Contains(string(ev.Data), "SERVING_STATUS_NOT_SERVING") {
		t.Fatalf("health while down = %s %s", ev.Name, ev.Data)
	}
	// A new subscriber gets the current (down) value, not a stale SERVING.
	s2 := make(sink, sinkBuffer)
	defer hb.subscribeHealth(s2)()
	if ev := recv(t, s2, 100*time.Millisecond); !strings.Contains(string(ev.Data), "SERVING_STATUS_NOT_SERVING") {
		t.Fatalf("replayed health = %s", ev.Data)
	}
}

func TestHub_statsClearedOnFailure(t *testing.T) {
	h := newHarness(t)
	hb := h.newHub(time.Second)
	tok := h.token("admin", adminPassword)
	s := make(sink, sinkBuffer)
	defer hb.subscribeStats(tok, s)()
	if ev := recv(t, s, 3*time.Second); ev.Name != "stats" {
		t.Fatalf("first = %s", ev.Name)
	}
	h.stopCharmeGo()
	time.Sleep(statsEvery + 500*time.Millisecond) // at least one failed poll
	s2 := make(sink, sinkBuffer)
	defer hb.subscribeStats(tok, s2)()
	select {
	case ev := <-s2:
		t.Fatalf("stale stats replayed: %s %s", ev.Name, ev.Data)
	case <-time.After(200 * time.Millisecond):
	}
}
