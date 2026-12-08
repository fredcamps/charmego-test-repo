package server

import (
	"context"
	"fmt"
	"math"
	"runtime"
	"runtime/debug"
	"slices"
	"sync"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/fredcamps/charmego/internal/changefeed"
	pb "github.com/fredcamps/charmego/internal/server/gen/charmego/v1"
	"github.com/fredcamps/charmego/internal/store"
)

// MonitorService: Health, Stats and Watch.
//
// Specification:
//   - Health needs no token: SERVING, or NOT_SERVING once a stop has begun;
//     the main module version ("devel" if unknown) and the uptime.
//   - Stats needs the superuser. Unary calls are recorded by
//     [Server.recordStats]: per method, calls and errors since start, and a
//     ring of 60 one-second buckets, each with a count, a sum of
//     milliseconds and a latency histogram ([latencyBounds]). The p99 is the
//     upper bound of the histogram bucket holding the 99th percentile.
//   - Watch needs READ on the database, or any valid session for the
//     catalog feed (empty database). It subscribes to the broker, sends
//     ready, then forwards events. The catalog feed forwards database events
//     only for databases the caller may read at send time (superusers: all),
//     and AccessChanged only for the caller. The session and the READ grant
//     are re-checked every watchRecheck (UNAUTHENTICATED /
//     PERMISSION_DENIED). A lagged subscription ends with
//     RESOURCE_EXHAUSTED; DatabaseDropped or DatabaseRenamed of the watched
//     database is sent, then the stream ends with NOT_FOUND; a stop of the server ends it with
//     UNAVAILABLE. On the catalog feed DatabaseRenamed is forwarded if the
//     caller may read the old or the new name (the event is published
//     before the grants are copied, and the copy precedes the revoke).

// latencyBounds are the upper bounds, in milliseconds, of the latency
// histogram buckets; the last bucket is unbounded.
var latencyBounds = [...]float64{0.1, 0.25, 0.5, 1, 2.5, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, math.Inf(1)}

// window is the number of one-second buckets of the "last minute" figures.
const window = 60

// secondBucket holds the calls that finished within one second.
type secondBucket struct {
	sec   int64 // Unix second the bucket holds; stale buckets are reset
	count uint64
	sumMs float64
	hist  [len(latencyBounds)]uint64
}

// methodStats counts the calls of one method.
type methodStats struct {
	mu      sync.Mutex
	calls   uint64
	errors  uint64
	buckets [window]secondBucket
}

// record adds a call that finished at now after d with err.
func (m *methodStats) record(now time.Time, d time.Duration, err error) {
	ms := float64(d) / float64(time.Millisecond)
	sec := now.Unix()
	m.mu.Lock()
	defer m.mu.Unlock()
	m.calls++
	if status.Code(err) != codes.OK {
		m.errors++
	}
	b := &m.buckets[sec%window]
	if b.sec != sec {
		*b = secondBucket{sec: sec}
	}
	b.count++
	b.sumMs += ms
	i := 0
	for ms > latencyBounds[i] {
		i++
	}
	b.hist[i]++
}

// snapshot reports the counters of method as of now.
func (m *methodStats) snapshot(method string, now time.Time) *pb.MethodStats {
	sec := now.Unix()
	m.mu.Lock()
	defer m.mu.Unlock()
	out := &pb.MethodStats{Method: method, Calls: m.calls, Errors: m.errors}
	var sumMs float64
	var hist [len(latencyBounds)]uint64
	for i := range m.buckets {
		b := &m.buckets[i]
		if age := sec - b.sec; age < 0 || age >= window {
			continue
		}
		out.CallsLastMinute += b.count
		sumMs += b.sumMs
		for j, n := range b.hist {
			hist[j] += n
		}
	}
	if n := out.CallsLastMinute; n > 0 {
		out.MeanMsLastMinute = sumMs / float64(n)
		rank := uint64(math.Ceil(0.99 * float64(n)))
		var seen uint64
		for j, c := range hist {
			seen += c
			if seen >= rank {
				out.P99MsLastMinute = latencyBounds[j]
				break
			}
		}
	}
	return out
}

// callStats counts the unary calls of a server.
type callStats struct {
	mu       sync.Mutex
	methods  map[string]*methodStats
	inFlight int32 // guarded by mu
}

func (c *callStats) method(name string) *methodStats {
	c.mu.Lock()
	defer c.mu.Unlock()
	m := c.methods[name]
	if m == nil {
		if c.methods == nil {
			c.methods = make(map[string]*methodStats)
		}
		m = &methodStats{}
		c.methods[name] = m
	}
	return m
}

func (c *callStats) addInFlight(n int32) {
	c.mu.Lock()
	c.inFlight += n
	c.mu.Unlock()
}

// snapshot reports every method, sorted by name, and the calls in flight.
func (c *callStats) snapshot(now time.Time) ([]*pb.MethodStats, uint32) {
	c.mu.Lock()
	names := make([]string, 0, len(c.methods))
	for name := range c.methods {
		names = append(names, name)
	}
	methods := make([]*methodStats, len(names))
	slices.Sort(names)
	for i, name := range names {
		methods[i] = c.methods[name]
	}
	inFlight := c.inFlight
	c.mu.Unlock()
	out := make([]*pb.MethodStats, len(names))
	for i, m := range methods {
		out[i] = m.snapshot(names[i], now)
	}
	return out, uint32(max(inFlight, 0))
}

// recordStats counts unary calls for Stats.
func (s *Server) recordStats(ctx context.Context, req any, info *grpc.UnaryServerInfo, handler grpc.UnaryHandler) (any, error) {
	m := s.stats.method(info.FullMethod)
	s.stats.addInFlight(1)
	start := time.Now()
	resp, err := handler(ctx, req)
	now := time.Now()
	s.stats.addInFlight(-1)
	m.record(now, now.Sub(start), err)
	return resp, err
}

// buildVersion returns the main module version, "devel" if unknown.
func buildVersion() string {
	if info, ok := debug.ReadBuildInfo(); ok && info.Main.Version != "" {
		return info.Main.Version
	}
	return "devel"
}

type monitorService struct {
	*Server
	pb.UnimplementedMonitorServiceServer
}

func (m monitorService) Health(context.Context, *pb.HealthRequest) (*pb.HealthResponse, error) {
	st := pb.ServingStatus_SERVING_STATUS_SERVING
	if m.draining() {
		st = pb.ServingStatus_SERVING_STATUS_NOT_SERVING
	}
	return &pb.HealthResponse{Status: st, Version: m.version, UptimeSeconds: int64(time.Since(m.started).Seconds())}, nil
}

func (m monitorService) Stats(ctx context.Context, _ *pb.StatsRequest) (*pb.StatsResponse, error) {
	if err := m.requireSuperuser(ctx); err != nil {
		return nil, err
	}
	now := time.Now()
	methods, inFlight := m.stats.snapshot(now)
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)
	return &pb.StatsResponse{
		UptimeSeconds:   int64(now.Sub(m.started).Seconds()),
		OpenConnections: uint32(m.openConnections()),
		MaxConnections:  uint32(m.settings.MaxConnections),
		RpcsInFlight:    inFlight,
		Methods:         methods,
		Runtime: &pb.RuntimeStats{
			Goroutines:     uint32(runtime.NumGoroutine()),
			HeapInUseBytes: mem.HeapInuse,
			SysBytes:       mem.Sys,
			GcCount:        mem.NumGC,
		},
		Databases:    m.databaseStats(),
		WatchStreams: uint32(m.watchStreams.Load()),
	}, nil
}

// databaseStats describes every database, sorted by name. Databases or
// stores dropped meanwhile are left out.
func (s *Server) databaseStats() []*pb.DatabaseStats {
	names := s.catalog.Databases()
	slices.Sort(names)
	out := make([]*pb.DatabaseStats, 0, len(names))
	for _, name := range names {
		db, err := s.catalog.Database(name)
		if err != nil {
			continue
		}
		infos, err := db.Stores()
		if err != nil {
			continue
		}
		stats := &pb.DatabaseStats{Name: name}
		for _, info := range infos {
			st, err := db.Store(info.Name)
			if err != nil {
				continue
			}
			stats.Stores++
			stats.Records += uint64(st.Len())
		}
		out = append(out, stats)
	}
	return out
}

func (m monitorService) Watch(req *pb.WatchRequest, stream pb.MonitorService_WatchServer) error {
	if m.broker == nil {
		return status.Error(codes.Unimplemented, "this server has no change feed")
	}
	db := req.GetDatabase()
	var stores []string // nil: every store
	if db != "" {
		if err := validateName("database", "database", db); err != nil {
			return err
		}
	} else if len(req.GetStores()) > 0 {
		return invalid("stores: must be empty for the catalog feed (empty database)")
	}
	for i, name := range req.GetStores() {
		if err := validateName(fmt.Sprintf("stores[%d]", i), "store", name); err != nil {
			return err
		}
		stores = append(stores, name)
	}
	ctx := stream.Context()
	p := principal(ctx)
	if db != "" && !m.auth.Allowed(p, db, PrivilegeRead) {
		return m.status(ErrPermissionDenied)
	}

	// Subscribe before the existence check, so a drop in between still
	// ends the stream.
	sub := m.broker.Subscribe(changefeed.Filter{Database: db, Stores: stores})
	defer sub.Close()
	if db != "" {
		if _, err := m.catalog.Database(db); err != nil {
			return m.status(err)
		}
	}
	m.watchStreams.Add(1)
	defer m.watchStreams.Add(-1)
	if err := stream.Send(&pb.WatchEvent{Event: &pb.WatchEvent_Ready{Ready: &pb.Ready{}}}); err != nil {
		return err
	}

	recheck := time.NewTicker(m.watchRecheck)
	defer recheck.Stop()
	lastCheck := time.Now()
	check := func() error {
		lastCheck = time.Now()
		if _, err := m.auth.Authenticate(p.token); err != nil {
			return m.status(err)
		}
		if db != "" && !m.auth.Allowed(p, db, PrivilegeRead) {
			return m.status(ErrPermissionDenied)
		}
		return nil
	}
	for {
		select {
		case <-ctx.Done():
			return status.FromContextError(ctx.Err()).Err()
		case <-m.stopping:
			return status.Error(codes.Unavailable, "server shutting down")
		case <-recheck.C:
			if err := check(); err != nil {
				return err
			}
		case e, ok := <-sub.Events():
			if !ok {
				if sub.Lagged() {
					return status.Error(codes.ResourceExhausted, "watch fell more than 1024 events behind; reload and watch again")
				}
				return status.Errorf(codes.NotFound, "database %s was dropped", db)
			}
			// A stalled Send can outlast the ticker, so re-check here too.
			if time.Since(lastCheck) >= m.watchRecheck {
				if err := check(); err != nil {
					return err
				}
			}
			out := m.watchEvent(p, db, e)
			if out == nil {
				continue
			}
			if err := stream.Send(out); err != nil {
				return err
			}
			if db != "" && e.Catalog != nil && *e.Catalog == changefeed.DatabaseDropped {
				return status.Errorf(codes.NotFound, "database %s was dropped", db)
			}
			if db != "" && e.Catalog != nil && *e.Catalog == changefeed.DatabaseRenamed {
				return status.Errorf(codes.NotFound, "database %s was renamed to %s", db, e.NewName)
			}
		}
	}
}

// watchEvent converts e for a watcher p of db, or returns nil if p must not
// see it.
func (m monitorService) watchEvent(p Principal, db string, e changefeed.Event) *pb.WatchEvent {
	ms := e.Time.UnixMilli()
	if e.Change != nil {
		ch := &pb.Change{Store: e.Store, Kind: fromChangeKind(e.Change.Kind), Id: e.Change.ID, BatchId: e.BatchID, TimeUnixMs: ms}
		if e.Change.Kind != store.ChangeDelete {
			ch.Record = fromRecord(e.Change.Record)
		}
		return &pb.WatchEvent{Event: &pb.WatchEvent_Change{Change: ch}}
	}
	if e.Catalog == nil {
		return nil
	}
	kind := *e.Catalog
	if db == "" { // catalog feed
		switch kind {
		case changefeed.DatabaseCreated, changefeed.DatabaseDropped:
			if !m.auth.Allowed(p, e.Database, PrivilegeRead) { // superusers: all
				return nil
			}
		case changefeed.DatabaseRenamed:
			// Published before the grants are copied to the new name, and
			// the copy precedes the revoke, so one of the two names holds
			// the reader's grant.
			if !m.auth.Allowed(p, e.Database, PrivilegeRead) && !m.auth.Allowed(p, e.NewName, PrivilegeRead) {
				return nil
			}
		case changefeed.AccessChanged:
			if e.User != p.Name {
				return nil
			}
		default:
			return nil
		}
	}
	return &pb.WatchEvent{Event: &pb.WatchEvent_Catalog{Catalog: &pb.CatalogChange{
		Kind: fromCatalogKind(kind), Database: e.Database, Store: e.Store, NewName: e.NewName, TimeUnixMs: ms,
	}}}
}

func fromChangeKind(k store.ChangeKind) pb.ChangeKind {
	switch k {
	case store.ChangeInsert:
		return pb.ChangeKind_CHANGE_KIND_INSERT
	case store.ChangeUpsert:
		return pb.ChangeKind_CHANGE_KIND_UPSERT
	case store.ChangeUpdate:
		return pb.ChangeKind_CHANGE_KIND_UPDATE
	case store.ChangeDelete:
		return pb.ChangeKind_CHANGE_KIND_DELETE
	}
	return pb.ChangeKind_CHANGE_KIND_UNSPECIFIED
}

func fromCatalogKind(k changefeed.CatalogKind) pb.CatalogKind {
	switch k {
	case changefeed.StoreCreated:
		return pb.CatalogKind_CATALOG_KIND_STORE_CREATED
	case changefeed.StoreDropped:
		return pb.CatalogKind_CATALOG_KIND_STORE_DROPPED
	case changefeed.DatabaseCreated:
		return pb.CatalogKind_CATALOG_KIND_DATABASE_CREATED
	case changefeed.DatabaseDropped:
		return pb.CatalogKind_CATALOG_KIND_DATABASE_DROPPED
	case changefeed.AccessChanged:
		return pb.CatalogKind_CATALOG_KIND_ACCESS_CHANGED
	case changefeed.StoreAltered:
		return pb.CatalogKind_CATALOG_KIND_STORE_ALTERED
	case changefeed.DatabaseRenamed:
		return pb.CatalogKind_CATALOG_KIND_DATABASE_RENAMED
	}
	return pb.CatalogKind_CATALOG_KIND_UNSPECIFIED
}
