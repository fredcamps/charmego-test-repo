package webui

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"

	pb "github.com/fredcamps/charmego/internal/server/gen/charmego/v1"
)

const (
	sinkBuffer  = 256              // events buffered per sink
	idleLinger  = 10 * time.Second // an upstream without sinks stays open this long
	statsEvery  = 2 * time.Second
	healthEvery = 5 * time.Second
)

// Reasons of reset events.
const (
	resetDropped     = "database dropped"
	resetRenamed     = "database renamed"
	resetLagged      = "lagged"
	resetUnavailable = "upstream unavailable"
)

// sinkEvent is one SSE event.
type sinkEvent struct {
	Name string
	Data []byte

	// Routing metadata for the SSE handler's local filters; not sent.
	store, database string
	retry           bool // send "retry: 5000" with the event
}

// sink receives the events of one subscription. The hub closes it when the
// subscription ends: after a reset or error event, when the sink is too slow
// (its buffer is full), or when the hub closes. A sink belongs to exactly
// one subscription.
type sink chan sinkEvent

type feedKind int

const (
	feedWatch  feedKind = iota // Watch of (token, database); "" is the catalog feed
	feedStats                  // Stats poller of token
	feedHealth                 // the one Health poller
)

type feedKey struct {
	kind            feedKind
	token, database string
}

// feed is one upstream (a Watch stream or a poller) shared by its sinks.
type feed struct {
	key     feedKey
	cancel  context.CancelFunc
	sinks   map[sink]struct{}
	ready   bool        // Watch: the upstream sent ready
	renamed bool        // Watch: the watched database was renamed (guarded by hub.mu)
	last    *sinkEvent  // pollers: the latest value, replayed to new sinks
	linger  *time.Timer // set while the feed has no sinks
}

// hub multiplexes upstream Watch streams and pollers onto SSE sinks. Sends
// to sinks never block: a sink whose buffer is full is removed and closed,
// so one stalled browser cannot hold up the shared upstream.
type hub struct {
	mon    pb.MonitorServiceClient
	linger time.Duration
	log    *slog.Logger

	mu     sync.Mutex // guards the fields below and every send to a sink
	feeds  map[feedKey]*feed
	closed bool

	wg         sync.WaitGroup // feed goroutines
	watchOpens atomic.Int64   // Watch calls made, for tests
}

func newHub(conn *grpc.ClientConn, linger time.Duration, log *slog.Logger) *hub {
	return &hub{mon: pb.NewMonitorServiceClient(conn), linger: linger, log: log, feeds: map[feedKey]*feed{}}
}

// subscribeWatch attaches s to the shared upstream for (token, database); the
// upstream is opened on first use. If the upstream is already ready, a
// "ready" event is sent to s immediately. Returns a detach func.
func (h *hub) subscribeWatch(token, database string, s sink) (detach func()) {
	return h.subscribe(feedKey{feedWatch, token, database}, s)
}

// subscribeCatalog attaches s to the catalog feed (Watch of no database) of token.
func (h *hub) subscribeCatalog(token string, s sink) (detach func()) {
	return h.subscribe(feedKey{feedWatch, token, ""}, s)
}

// subscribeStats attaches s to the Stats poller of token (every 2 s).
func (h *hub) subscribeStats(token string, s sink) (detach func()) {
	return h.subscribe(feedKey{kind: feedStats, token: token}, s)
}

// subscribeHealth attaches s to the Health poller (every 5 s).
func (h *hub) subscribeHealth(s sink) (detach func()) {
	return h.subscribe(feedKey{kind: feedHealth}, s)
}

// upstreamCount returns the number of open Watch streams and pollers.
func (h *hub) upstreamCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.feeds)
}

// close ends every upstream, closes every sink and waits for the feed
// goroutines.
func (h *hub) close() {
	h.mu.Lock()
	if !h.closed {
		h.closed = true
		for _, f := range h.feeds {
			h.drop(f)
			for s := range f.sinks {
				delete(f.sinks, s)
				close(s)
			}
		}
	}
	h.mu.Unlock()
	h.wg.Wait()
}

func (h *hub) subscribe(key feedKey, s sink) func() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		close(s)
		return func() {}
	}
	f := h.feeds[key]
	if f == nil {
		ctx, cancel := context.WithCancel(context.Background())
		f = &feed{key: key, cancel: cancel, sinks: map[sink]struct{}{}}
		h.feeds[key] = f
		h.wg.Add(1)
		go func() {
			defer h.wg.Done()
			h.run(ctx, f)
		}()
	} else if f.linger != nil {
		f.linger.Stop()
		f.linger = nil
	}
	f.sinks[s] = struct{}{}
	if f.ready {
		h.send(f, s, sinkEvent{Name: "ready", Data: []byte("{}")})
	}
	if f.last != nil {
		h.send(f, s, *f.last)
	}
	var once sync.Once
	return func() { once.Do(func() { h.detach(f, s) }) }
}

func (h *hub) detach(f *feed, s sink) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, ok := f.sinks[s]; ok {
		delete(f.sinks, s)
		h.idle(f)
	}
}

// idle starts the linger timer of f once it has no sinks. h.mu is held.
func (h *hub) idle(f *feed) {
	if len(f.sinks) > 0 || f.linger != nil || h.feeds[f.key] != f {
		return
	}
	var t *time.Timer
	t = time.AfterFunc(h.linger, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		if f.linger == t && len(f.sinks) == 0 {
			h.drop(f)
		}
	})
	f.linger = t
}

// drop removes f from the hub and cancels its upstream. h.mu is held.
func (h *hub) drop(f *feed) {
	if h.feeds[f.key] == f {
		delete(h.feeds, f.key)
	}
	if f.linger != nil {
		f.linger.Stop()
		f.linger = nil
	}
	f.cancel()
}

// send delivers ev to s without blocking; a full sink is removed and
// closed. h.mu is held.
func (h *hub) send(f *feed, s sink, ev sinkEvent) {
	select {
	case s <- ev:
	default:
		delete(f.sinks, s)
		close(s)
		h.log.Warn("SSE client too slow, disconnected", "database", f.key.database)
		h.idle(f)
	}
}

// broadcast sends ev to every sink of f, unless f was dropped.
func (h *hub) broadcast(ctx context.Context, f *feed, ev sinkEvent, keep bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if ctx.Err() != nil {
		return
	}
	if keep {
		f.last = &ev
	}
	for s := range f.sinks {
		h.send(f, s, ev)
	}
}

// end sends a final event to every sink of f, closes them and drops f,
// unless f was already dropped.
func (h *hub) end(ctx context.Context, f *feed, ev sinkEvent) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if ctx.Err() != nil { // closed by linger or hub.close
		return
	}
	h.drop(f)
	for s := range f.sinks {
		select {
		case s <- ev:
		default: // the close alone ends the stream
		}
		delete(f.sinks, s)
		close(s)
	}
}

func (h *hub) run(ctx context.Context, f *feed) {
	switch f.key.kind {
	case feedWatch:
		h.runWatch(ctx, f)
	case feedStats:
		h.runPoll(ctx, f, "stats", statsEvery, func(ctx context.Context) (proto.Message, error) {
			return h.mon.Stats(bearer(ctx, f.key.token), &pb.StatsRequest{})
		})
	case feedHealth:
		h.runPoll(ctx, f, "health", healthEvery, func(pctx context.Context) (proto.Message, error) {
			resp, err := h.mon.Health(pctx, &pb.HealthRequest{})
			if err != nil && ctx.Err() == nil {
				// CharmeGo cannot be reached: report it rather than go silent.
				return &pb.HealthResponse{Status: pb.ServingStatus_SERVING_STATUS_NOT_SERVING}, nil
			}
			return resp, err
		})
	}
}

func (h *hub) runWatch(ctx context.Context, f *feed) {
	h.watchOpens.Add(1)
	stream, err := h.mon.Watch(bearer(ctx, f.key.token), &pb.WatchRequest{Database: f.key.database})
	for err == nil {
		var ev *pb.WatchEvent
		if ev, err = stream.Recv(); err != nil {
			break
		}
		switch e := ev.GetEvent().(type) {
		case *pb.WatchEvent_Ready:
			h.mu.Lock()
			if ctx.Err() == nil {
				f.ready = true
				for s := range f.sinks {
					h.send(f, s, sinkEvent{Name: "ready", Data: []byte("{}")})
				}
			}
			h.mu.Unlock()
		case *pb.WatchEvent_Change:
			h.broadcast(ctx, f, sinkEvent{Name: "change", Data: marshal(e.Change), store: e.Change.GetStore()}, false)
		case *pb.WatchEvent_Catalog:
			c := e.Catalog
			if c.GetKind() == pb.CatalogKind_CATALOG_KIND_DATABASE_RENAMED && c.GetDatabase() == f.key.database {
				h.mu.Lock()
				f.renamed = true
				h.mu.Unlock()
			}
			h.broadcast(ctx, f, sinkEvent{Name: "catalog", Data: marshal(c), store: c.GetStore(), database: c.GetDatabase()}, false)
		}
	}
	if ctx.Err() != nil {
		return
	}
	h.mu.Lock()
	ready, renamed := f.ready, f.renamed
	h.mu.Unlock()
	code := status.Code(err)
	if errors.Is(err, io.EOF) {
		code = codes.Unavailable
	}
	h.log.Info("upstream watch ended", "database", f.key.database, "code", codeName(code))
	switch {
	case code == codes.Unauthenticated, code == codes.PermissionDenied, code == codes.InvalidArgument,
		code == codes.NotFound && !ready: // a missing database: reconnecting would not help
		h.end(ctx, f, errorEvent(err))
	case code == codes.NotFound && renamed:
		h.end(ctx, f, resetEvent(resetRenamed))
	case code == codes.NotFound:
		h.end(ctx, f, resetEvent(resetDropped))
	case code == codes.ResourceExhausted:
		h.end(ctx, f, resetEvent(resetLagged))
	default:
		h.end(ctx, f, resetEvent(resetUnavailable))
	}
}

// runPoll calls poll at once and then every interval, while f is open.
// UNAUTHENTICATED and PERMISSION_DENIED end the feed with an error event;
// other failures skip the tick and forget the cached value.
func (h *hub) runPoll(ctx context.Context, f *feed, name string, every time.Duration, poll func(context.Context) (proto.Message, error)) {
	tick := time.NewTicker(every)
	defer tick.Stop()
	for {
		pctx, cancel := context.WithTimeout(ctx, every)
		msg, err := poll(pctx)
		cancel()
		switch code := status.Code(err); {
		case ctx.Err() != nil:
			return
		case code == codes.Unauthenticated || code == codes.PermissionDenied:
			h.end(ctx, f, errorEvent(err))
			return
		case err != nil:
			h.log.Debug("upstream poll failed", "poll", name, "code", codeName(code))
			h.mu.Lock()
			f.last = nil // never replay a stale value to new sinks
			h.mu.Unlock()
		default:
			h.broadcast(ctx, f, sinkEvent{Name: name, Data: marshal(msg)}, true)
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func marshal(m proto.Message) []byte {
	b, err := protojson.MarshalOptions{EmitUnpopulated: true}.Marshal(m)
	if err != nil {
		return []byte("{}")
	}
	return b
}

func errorEvent(err error) sinkEvent {
	st, _ := status.FromError(err)
	b, _ := json.Marshal(apiError{Code: codeName(st.Code()), Message: st.Message()})
	return sinkEvent{Name: "error", Data: b}
}

func resetEvent(reason string) sinkEvent {
	b, _ := json.Marshal(map[string]string{"reason": reason})
	// Slow the browser's reconnects down while CharmeGo is unreachable.
	return sinkEvent{Name: "reset", Data: b, retry: reason == resetUnavailable}
}
