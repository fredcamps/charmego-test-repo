package webui

import (
	"net/http"
	"slices"
	"strconv"
	"time"

	"google.golang.org/grpc/codes"
)

const (
	pingEvery       = 15 * time.Second
	sseWriteTimeout = 10 * time.Second // a client that does not read for this long is cut off

	retryAfterUnavailable = 5 * time.Second // SSE retry sent with reset "upstream unavailable"
)

// handleEvents serves GET /api/v1/events?database=&store=&store=&stats=1 as
// a Server-Sent Events stream. Every stream carries the session's catalog
// feed and health; database adds that database's changes and store events
// (filtered to the store values, if any); stats=1 adds stats for superusers.
// The stream ends after a reset or error event; the client reconnects.
func (h *Handler) handleEvents(w http.ResponseWriter, r *http.Request) {
	sess, ok := h.sessionFrom(r)
	if !ok {
		h.clearCookie(w)
		writeJSONError(w, codes.Unauthenticated, "no valid session")
		return
	}
	q := r.URL.Query()
	db, stores := q.Get("database"), q["store"]
	wantStats := q.Get("stats") == "1" && sess.Superuser // a hint; CharmeGo enforces it

	hd := w.Header()
	hd.Set("Content-Type", "text/event-stream")
	hd.Set("Cache-Control", "no-store")
	hd.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	rc := http.NewResponseController(w)
	write := func(parts ...[]byte) bool {
		_ = rc.SetWriteDeadline(time.Now().Add(sseWriteTimeout))
		for _, p := range parts {
			if _, err := w.Write(p); err != nil {
				return false
			}
		}
		return rc.Flush() == nil
	}
	if rc.Flush() != nil {
		return
	}

	// One sink per subscription: the hub closes a sink when its
	// subscription ends, and any closed sink ends the stream.
	var watch, stats sink // nil channels never deliver
	catalog, health := make(sink, sinkBuffer), make(sink, sinkBuffer)
	defer h.hub.subscribeCatalog(sess.Token, catalog)()
	defer h.hub.subscribeHealth(health)()
	waiting := 1 // ready events still expected
	if db != "" {
		watch = make(sink, sinkBuffer)
		defer h.hub.subscribeWatch(sess.Token, db, watch)()
		waiting++
	}
	if wantStats {
		stats = make(sink, sinkBuffer)
		defer h.hub.subscribeStats(sess.Token, stats)()
	}

	ping := time.NewTicker(pingEvery)
	defer ping.Stop()
	for {
		var ev sinkEvent
		var ok, fromCatalog bool
		select {
		case <-r.Context().Done():
			return
		case <-h.done:
			// Closed: whichever of done and the closed sinks fires first,
			// the client gets the same slow-retry reset.
			write(unavailableReset()...)
			return
		case <-ping.C:
			if !write([]byte(": ping\n\n")) {
				return
			}
			continue
		case ev, ok = <-catalog:
			fromCatalog = true
		case ev, ok = <-watch:
		case ev, ok = <-health:
		case ev, ok = <-stats:
		}
		if !ok {
			// The hub dropped this stream (too slow, or shutting down) without
			// a terminal event: tell the client it missed events. When the
			// handler is closed (a stream opened after Close, before Shutdown),
			// say the upstream is unavailable and slow the retry instead.
			select {
			case <-h.done:
				write(unavailableReset()...)
			default:
				write([]byte("event: reset\ndata: {\"reason\":\"" + resetLagged + "\"}\n\n"))
			}
			return
		}
		switch {
		case ev.Name == "ready":
			// One ready, once every Watch is ready.
			if waiting--; waiting != 0 {
				continue
			}
		case fromCatalog && db != "" && ev.database == db:
			continue // the database's own Watch carries its events
		case ev.store != "" && len(stores) > 0 && !slices.Contains(stores, ev.store):
			continue
		}
		var retry []byte
		if ev.retry {
			retry = []byte("retry: " + strconv.Itoa(int(retryAfterUnavailable/time.Millisecond)) + "\n")
		}
		if !write(retry, []byte("event: "+ev.Name+"\ndata: "), ev.Data, []byte("\n\n")) {
			return
		}
		if ev.Name == "reset" || ev.Name == "error" {
			return
		}
	}
}

// unavailableReset is the reset sent to streams ended by Handler.Close.
func unavailableReset() [][]byte {
	return [][]byte{
		[]byte("retry: " + strconv.Itoa(int(retryAfterUnavailable/time.Millisecond)) + "\n"),
		[]byte("event: reset\ndata: {\"reason\":\"" + resetUnavailable + "\"}\n\n"),
	}
}
