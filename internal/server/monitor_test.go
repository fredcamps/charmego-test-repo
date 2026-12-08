package server

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/status"

	"github.com/fredcamps/charmego/internal/config"
	pb "github.com/fredcamps/charmego/internal/server/gen/charmego/v1"
)

// watcher pumps the messages of a Watch stream into a channel.
type watcher struct {
	events chan *pb.WatchEvent
	err    chan error // the stream's final error
	cancel context.CancelFunc
}

func (c *client) watch(t *testing.T, ctx context.Context, req *pb.WatchRequest) *watcher {
	t.Helper()
	ctx, cancel := context.WithCancel(ctx)
	t.Cleanup(cancel)
	stream, err := c.mon.Watch(ctx, req)
	if err != nil {
		t.Fatalf("Watch: %v", err)
	}
	w := &watcher{events: make(chan *pb.WatchEvent, 100000), err: make(chan error, 1), cancel: cancel}
	go func() {
		for {
			e, err := stream.Recv()
			if err != nil {
				w.err <- err
				return
			}
			w.events <- e
		}
	}()
	return w
}

// next returns the next event, failing if the stream ends or none arrives.
func (w *watcher) next(t *testing.T) *pb.WatchEvent {
	t.Helper()
	select {
	case e := <-w.events:
		if e.GetSequence() != 0 {
			t.Fatalf("sequence = %d, want 0", e.GetSequence())
		}
		return e
	case err := <-w.err:
		select { // every event comes before the error
		case e := <-w.events:
			w.err <- err
			return e
		default:
		}
		t.Fatalf("stream ended: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("timeout waiting for a watch event")
	}
	return nil
}

// ready waits for the ready message.
func (w *watcher) ready(t *testing.T) {
	t.Helper()
	if e := w.next(t); e.GetReady() == nil {
		t.Fatalf("first event = %v, want ready", e)
	}
}

// end waits for the stream to end (after any remaining events) and checks
// its code.
func (w *watcher) end(t *testing.T, within time.Duration, want codes.Code) {
	t.Helper()
	deadline := time.After(within)
	for {
		select {
		case e := <-w.events:
			_ = e
		case err := <-w.err:
			if got := status.Code(err); got != want {
				t.Fatalf("stream ended with %v (%v), want %v", got, err, want)
			}
			return
		case <-deadline:
			t.Fatalf("stream still open after %v, want %v", within, want)
		}
	}
}

// quiet fails if an event arrives within d.
func (w *watcher) quiet(t *testing.T, d time.Duration) {
	t.Helper()
	select {
	case e := <-w.events:
		t.Fatalf("unexpected event %v", e)
	case err := <-w.err:
		t.Fatalf("stream ended: %v", err)
	case <-time.After(d):
	}
}

func (c *client) createGraphStore(t *testing.T, db, name string) {
	t.Helper()
	must(c.ddl.CreateStore(c.session, &pb.CreateStoreRequest{Store: ref(db, name), Engine: pb.Engine_ENGINE_GRAPH}))
}

func (c *client) addReader(t *testing.T, user, db string) context.Context {
	t.Helper()
	must(c.dcl.CreateUser(c.session, &pb.CreateUserRequest{Username: user, Password: user + "-password"}))
	if db != "" {
		must(c.dcl.Grant(c.session, &pb.GrantRequest{Username: user, Grant: &pb.Grant{Database: db, Privilege: pb.Privilege_PRIVILEGE_READ}}))
	}
	return c.login(t, user, user+"-password")
}

func wantChange(t *testing.T, e *pb.WatchEvent, st string, kind pb.ChangeKind, id string) *pb.Change {
	t.Helper()
	ch := e.GetChange()
	if ch == nil || ch.GetStore() != st || ch.GetKind() != kind || ch.GetId() != id || ch.GetTimeUnixMs() == 0 {
		t.Fatalf("event = %v, want %v %s/%s", e, kind, st, id)
	}
	if kind == pb.ChangeKind_CHANGE_KIND_DELETE {
		if ch.Record != nil {
			t.Fatalf("delete carries a record: %v", ch)
		}
	} else if ch.GetRecord().GetId() != id {
		t.Fatalf("record = %v, want id %s", ch.GetRecord(), id)
	}
	return ch
}

func wantCatalog(t *testing.T, e *pb.WatchEvent, kind pb.CatalogKind, db, st string) {
	t.Helper()
	cc := e.GetCatalog()
	if cc == nil || cc.GetKind() != kind || cc.GetDatabase() != db || cc.GetStore() != st || cc.GetTimeUnixMs() == 0 {
		t.Fatalf("event = %v, want %v %s/%s", e, kind, db, st)
	}
}

// --- Health and Stats ---

func TestHealth_noToken(t *testing.T) {
	c := newTestServer(t)
	resp, err := c.mon.Health(t.Context(), &pb.HealthRequest{})
	if err != nil {
		t.Fatal(err)
	}
	if resp.GetStatus() != pb.ServingStatus_SERVING_STATUS_SERVING || resp.GetVersion() == "" || resp.GetUptimeSeconds() < 0 {
		t.Fatalf("Health = %v", resp)
	}
}

func TestStats_superuserOnly(t *testing.T) {
	c := newTestServer(t)
	reader := c.addReader(t, "rita", "default")
	_, err := c.mon.Stats(reader, &pb.StatsRequest{})
	wantCode(t, err, codes.PermissionDenied)

	c.createGraphStore(t, "default", "g")
	must(c.dml.Insert(c.session, &pb.InsertRequest{Store: ref("default", "g"), Record: &pb.Record{Id: "a"}}))
	for range 3 {
		must(c.ddl.ListDatabases(c.session, &pb.ListDatabasesRequest{}))
	}
	resp := must(c.mon.Stats(c.session, &pb.StatsRequest{}))
	if resp.GetOpenConnections() < 1 || resp.GetMaxConnections() == 0 || resp.GetRpcsInFlight() < 1 {
		t.Fatalf("connections/in flight: %v", resp)
	}
	if rt := resp.GetRuntime(); rt.GetGoroutines() == 0 || rt.GetHeapInUseBytes() == 0 || rt.GetSysBytes() == 0 {
		t.Fatalf("runtime = %v", rt)
	}
	methods := resp.GetMethods()
	if !slices.IsSortedFunc(methods, func(a, b *pb.MethodStats) int { return strings.Compare(a.GetMethod(), b.GetMethod()) }) {
		t.Fatal("methods not sorted")
	}
	i := slices.IndexFunc(methods, func(m *pb.MethodStats) bool { return m.GetMethod() == "/charmego.v1.DefinitionService/ListDatabases" })
	if i < 0 {
		t.Fatalf("no ListDatabases entry in %v", methods)
	}
	if m := methods[i]; m.GetCalls() < 3 || m.GetCallsLastMinute() < 3 || m.GetErrors() != 0 || m.GetP99MsLastMinute() <= 0 || m.GetMeanMsLastMinute() < 0 {
		t.Fatalf("ListDatabases stats = %v", m)
	}
	i = slices.IndexFunc(methods, func(m *pb.MethodStats) bool { return m.GetMethod() == "/charmego.v1.MonitorService/Stats" })
	if i < 0 || methods[i].GetErrors() < 1 {
		t.Fatalf("Stats entry should count the denied call: %v", methods)
	}
	dbs := resp.GetDatabases()
	j := slices.IndexFunc(dbs, func(d *pb.DatabaseStats) bool { return d.GetName() == "default" })
	if j < 0 || dbs[j].GetStores() != 1 || dbs[j].GetRecords() != 1 {
		t.Fatalf("databases = %v", dbs)
	}
}

func TestMethodStats_p99(t *testing.T) {
	var m methodStats
	now := time.Unix(1000, 0)
	for range 98 {
		m.record(now, time.Millisecond/2, nil)
	}
	m.record(now, 3*time.Millisecond, nil)
	m.record(now, 30*time.Second, status.Error(codes.Internal, "x"))
	got := m.snapshot("/x", now.Add(30*time.Second))
	if got.GetCalls() != 100 || got.GetErrors() != 1 || got.GetCallsLastMinute() != 100 || got.GetP99MsLastMinute() != 5 {
		t.Fatalf("stats = %v", got)
	}
	if old := m.snapshot("/x", now.Add(61*time.Second)); old.GetCallsLastMinute() != 0 || old.GetCalls() != 100 || old.GetP99MsLastMinute() != 0 {
		t.Fatalf("after a minute: %v", old)
	}
}

// --- Watch ---

func TestWatch_readyThenChanges(t *testing.T) {
	c := newTestServer(t)
	c.createGraphStore(t, "default", "g")
	w := c.watch(t, c.session, &pb.WatchRequest{Database: "default"})
	w.ready(t)
	g := ref("default", "g")
	must(c.dml.Insert(c.session, &pb.InsertRequest{Store: g, Record: &pb.Record{Id: "a", Metadata: map[string]string{"k": "1"}}}))
	must(c.dml.Update(c.session, &pb.UpdateRequest{Store: g, Record: &pb.Record{Id: "a", Metadata: map[string]string{"k": "2"}}}))
	must(c.dml.Delete(c.session, &pb.DeleteRequest{Store: g, Id: "a"}))
	if ch := wantChange(t, w.next(t), "g", pb.ChangeKind_CHANGE_KIND_INSERT, "a"); ch.GetRecord().GetMetadata()["k"] != "1" || ch.GetBatchId() != 0 {
		t.Fatalf("insert = %v", ch)
	}
	if ch := wantChange(t, w.next(t), "g", pb.ChangeKind_CHANGE_KIND_UPDATE, "a"); ch.GetRecord().GetMetadata()["k"] != "2" {
		t.Fatalf("update = %v", ch)
	}
	wantChange(t, w.next(t), "g", pb.ChangeKind_CHANGE_KIND_DELETE, "a")

	// A missing database is NOT_FOUND; a bad name INVALID_ARGUMENT.
	c.watch(t, c.session, &pb.WatchRequest{Database: "missing"}).end(t, 2*time.Second, codes.NotFound)
	c.watch(t, c.session, &pb.WatchRequest{Database: "Bad!"}).end(t, 2*time.Second, codes.InvalidArgument)
	c.watch(t, c.session, &pb.WatchRequest{Database: "default", Stores: []string{"Bad!"}}).end(t, 2*time.Second, codes.InvalidArgument)
}

func TestWatch_storeFilter(t *testing.T) {
	c := newTestServer(t)
	c.createGraphStore(t, "default", "a")
	c.createGraphStore(t, "default", "b")
	w := c.watch(t, c.session, &pb.WatchRequest{Database: "default", Stores: []string{"a"}})
	w.ready(t)
	must(c.dml.Insert(c.session, &pb.InsertRequest{Store: ref("default", "b"), Record: &pb.Record{Id: "x"}}))
	must(c.dml.Insert(c.session, &pb.InsertRequest{Store: ref("default", "a"), Record: &pb.Record{Id: "y"}}))
	wantChange(t, w.next(t), "a", pb.ChangeKind_CHANGE_KIND_INSERT, "y")
	w.quiet(t, 100*time.Millisecond)
}

func TestWatch_graphNeighborUpdate(t *testing.T) {
	c := newTestServer(t)
	c.createGraphStore(t, "default", "g")
	g := ref("default", "g")
	must(c.dml.Insert(c.session, &pb.InsertRequest{Store: g, Record: &pb.Record{Id: "a"}}))
	w := c.watch(t, c.session, &pb.WatchRequest{Database: "default"})
	w.ready(t)
	must(c.dml.Insert(c.session, &pb.InsertRequest{Store: g, Record: &pb.Record{Id: "b", Edges: []*pb.Edge{{To: "a", Weight: 1}}}}))
	wantChange(t, w.next(t), "g", pb.ChangeKind_CHANGE_KIND_INSERT, "b")
	ch := wantChange(t, w.next(t), "g", pb.ChangeKind_CHANGE_KIND_UPDATE, "a")
	if edges := ch.GetRecord().GetEdges(); len(edges) != 1 || edges[0].GetTo() != "b" {
		t.Fatalf("neighbor edges = %v", edges)
	}
}

func TestWatch_permission(t *testing.T) {
	c := newTestServer(t)
	c.server.watchRecheck = 100 * time.Millisecond
	must(c.ddl.CreateDatabase(c.session, &pb.CreateDatabaseRequest{Name: "shop"}))
	nobody := c.addReader(t, "nora", "")
	c.watch(t, nobody, &pb.WatchRequest{Database: "shop"}).end(t, 2*time.Second, codes.PermissionDenied)
	// Without a grant, a missing database is PERMISSION_DENIED too.
	c.watch(t, nobody, &pb.WatchRequest{Database: "missing"}).end(t, 2*time.Second, codes.PermissionDenied)

	reader := c.addReader(t, "rita", "shop")
	w := c.watch(t, reader, &pb.WatchRequest{Database: "shop"})
	w.ready(t)
	must(c.dcl.Revoke(c.session, &pb.RevokeRequest{Username: "rita", Database: "shop"}))
	w.end(t, 6*time.Second, codes.PermissionDenied)
}

func TestWatch_logoutEndsStream(t *testing.T) {
	c := newTestServer(t)
	c.server.watchRecheck = 100 * time.Millisecond
	reader := c.addReader(t, "rita", "default")
	w := c.watch(t, reader, &pb.WatchRequest{Database: "default"})
	w.ready(t)
	feed := c.watch(t, reader, &pb.WatchRequest{})
	feed.ready(t)
	must(c.auth.Logout(reader, &pb.LogoutRequest{}))
	w.end(t, 6*time.Second, codes.Unauthenticated)
	feed.end(t, 6*time.Second, codes.Unauthenticated)

	c.watch(t, reader, &pb.WatchRequest{}).end(t, 2*time.Second, codes.Unauthenticated)
	c.watch(t, t.Context(), &pb.WatchRequest{}).end(t, 2*time.Second, codes.Unauthenticated) // no token
}

func TestWatch_databaseDropped(t *testing.T) {
	c := newTestServer(t)
	must(c.ddl.CreateDatabase(c.session, &pb.CreateDatabaseRequest{Name: "shop"}))
	c.createGraphStore(t, "shop", "g")
	w := c.watch(t, c.session, &pb.WatchRequest{Database: "shop"})
	w.ready(t)

	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			_, err := c.dml.Insert(c.session, &pb.InsertRequest{Store: ref("shop", "g"), Record: &pb.Record{Id: strconv.Itoa(i)}})
			if err != nil {
				return // the database is gone
			}
		}
	}()
	time.Sleep(50 * time.Millisecond)
	must(c.ddl.DropDatabase(c.session, &pb.DropDatabaseRequest{Name: "shop"}))

	for {
		e := w.next(t)
		if e.GetChange() != nil {
			continue
		}
		wantCatalog(t, e, pb.CatalogKind_CATALOG_KIND_DATABASE_DROPPED, "shop", "")
		break
	}
	select { // nothing after the drop event
	case e := <-w.events:
		t.Fatalf("event after drop: %v", e)
	case err := <-w.err:
		wantCode(t, err, codes.NotFound)
	case <-time.After(2 * time.Second):
		t.Fatal("stream not ended after drop")
	}
	close(stop)
	wg.Wait()
}

func TestWatch_databaseRenamed(t *testing.T) {
	c := newTestServer(t)
	must(c.ddl.CreateDatabase(c.session, &pb.CreateDatabaseRequest{Name: "shop"}))
	c.createGraphStore(t, "shop", "g")
	w := c.watch(t, c.session, &pb.WatchRequest{Database: "shop"})
	w.ready(t)

	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			_, err := c.dml.Insert(c.session, &pb.InsertRequest{Store: ref("shop", "g"), Record: &pb.Record{Id: strconv.Itoa(i)}})
			if err != nil {
				if code := status.Code(err); code != codes.NotFound && code != codes.Unavailable {
					t.Errorf("insert after rename: %v", err)
				}
				return
			}
		}
	}()
	time.Sleep(50 * time.Millisecond)
	must(c.ddl.RenameDatabase(c.session, &pb.RenameDatabaseRequest{Name: "shop", NewName: "store2"}))

	for {
		e := w.next(t)
		if e.GetChange() != nil {
			continue
		}
		wantCatalog(t, e, pb.CatalogKind_CATALOG_KIND_DATABASE_RENAMED, "shop", "")
		if got := e.GetCatalog().GetNewName(); got != "store2" {
			t.Fatalf("new_name = %q", got)
		}
		break
	}
	select { // nothing after the rename event
	case e := <-w.events:
		t.Fatalf("event after rename: %v", e)
	case err := <-w.err:
		wantCode(t, err, codes.NotFound)
	case <-time.After(2 * time.Second):
		t.Fatal("stream not ended after rename")
	}
	close(stop)
	wg.Wait()
}

func TestWatch_catalogFeedRenamed(t *testing.T) {
	c := newTestServer(t)
	must(c.ddl.CreateDatabase(c.session, &pb.CreateDatabaseRequest{Name: "shop"}))
	must(c.ddl.CreateDatabase(c.session, &pb.CreateDatabaseRequest{Name: "other"}))
	ann := c.watch(t, c.addReader(t, "ann", "shop"), &pb.WatchRequest{})
	bob := c.watch(t, c.addReader(t, "bob", "other"), &pb.WatchRequest{})
	ann.ready(t)
	bob.ready(t)

	must(c.ddl.RenameDatabase(c.session, &pb.RenameDatabaseRequest{Name: "shop", NewName: "store2"}))
	for {
		e := ann.next(t)
		if e.GetCatalog().GetKind() == pb.CatalogKind_CATALOG_KIND_ACCESS_CHANGED {
			continue // grants copied and revoked around the rename
		}
		wantCatalog(t, e, pb.CatalogKind_CATALOG_KIND_DATABASE_RENAMED, "shop", "")
		if got := e.GetCatalog().GetNewName(); got != "store2" {
			t.Fatalf("new_name = %q", got)
		}
		break
	}
	bob.quiet(t, 300*time.Millisecond)
}

// The rename event is published before the grants move, so it reaches users
// who hold a grant on the old name only, here because the copy fails.
func TestWatch_catalogFeedRenamedBeforeGrantsMove(t *testing.T) {
	c := newTestServer(t)
	must(c.ddl.CreateDatabase(c.session, &pb.CreateDatabaseRequest{Name: "shop"}))
	ann := c.watch(t, c.addReader(t, "ann", "shop"), &pb.WatchRequest{})
	ann.ready(t)

	path := filepath.Join(c.server.settings.DataDirectory, "users.json")
	os.Remove(path)
	os.Mkdir(path, 0o700) // copying the grants fails

	must(c.ddl.RenameDatabase(c.session, &pb.RenameDatabaseRequest{Name: "shop", NewName: "store2"}))
	e := ann.next(t)
	wantCatalog(t, e, pb.CatalogKind_CATALOG_KIND_DATABASE_RENAMED, "shop", "")
	if got := e.GetCatalog().GetNewName(); got != "store2" {
		t.Fatalf("new_name = %q", got)
	}
}

func TestWatch_storeDroppedMidStream(t *testing.T) {
	c := newTestServer(t)
	c.createGraphStore(t, "default", "s")
	c.createGraphStore(t, "default", "t")
	w := c.watch(t, c.session, &pb.WatchRequest{Database: "default"})
	w.ready(t)
	must(c.ddl.DropStore(c.session, &pb.DropStoreRequest{Store: ref("default", "s")}))
	wantCatalog(t, w.next(t), pb.CatalogKind_CATALOG_KIND_STORE_DROPPED, "default", "s")
	c.createGraphStore(t, "default", "u")
	wantCatalog(t, w.next(t), pb.CatalogKind_CATALOG_KIND_STORE_CREATED, "default", "u")
	must(c.dml.Insert(c.session, &pb.InsertRequest{Store: ref("default", "t"), Record: &pb.Record{Id: "x"}}))
	wantChange(t, w.next(t), "t", pb.ChangeKind_CHANGE_KIND_INSERT, "x")
}

func TestWatch_catalogFeedFiltered(t *testing.T) {
	c := newTestServer(t)
	reader := c.addReader(t, "rita", "")
	must(c.dcl.CreateUser(c.session, &pb.CreateUserRequest{Username: "otto", Password: "otto-password"}))
	w := c.watch(t, reader, &pb.WatchRequest{})
	w.ready(t)
	admin := c.watch(t, c.session, &pb.WatchRequest{})
	admin.ready(t)

	must(c.ddl.CreateDatabase(c.session, &pb.CreateDatabaseRequest{Name: "b"})) // no grant: hidden
	must(c.dcl.Grant(c.session, &pb.GrantRequest{Username: "otto", Grant: &pb.Grant{Database: "a", Privilege: pb.Privilege_PRIVILEGE_READ}}))
	must(c.dcl.Grant(c.session, &pb.GrantRequest{Username: "rita", Grant: &pb.Grant{Database: "a", Privilege: pb.Privilege_PRIVILEGE_READ}}))
	wantCatalog(t, w.next(t), pb.CatalogKind_CATALOG_KIND_ACCESS_CHANGED, "", "")
	must(c.ddl.CreateDatabase(c.session, &pb.CreateDatabaseRequest{Name: "a"}))
	wantCatalog(t, w.next(t), pb.CatalogKind_CATALOG_KIND_DATABASE_CREATED, "a", "")
	w.quiet(t, 100*time.Millisecond)

	// The superuser sees every database event, and only its own access changes.
	wantCatalog(t, admin.next(t), pb.CatalogKind_CATALOG_KIND_DATABASE_CREATED, "b", "")
	wantCatalog(t, admin.next(t), pb.CatalogKind_CATALOG_KIND_DATABASE_CREATED, "a", "")
	admin.quiet(t, 100*time.Millisecond)
}

func TestWatch_slowClientLagged(t *testing.T) {
	c := newTestServer(t)
	// An in-memory store, so the inserts measure the server, not fsync.
	must(c.ddl.CreateStore(c.session, &pb.CreateStoreRequest{Store: ref("default", "v"), Engine: pb.Engine_ENGINE_HNSW}))
	// A fixed window turns off the client's dynamic window growth, so a
	// client that stops reading stalls the server's sends.
	conn, err := grpc.NewClient("passthrough:///bufnet",
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) { return c.lis.DialContext(ctx) }),
		grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithInitialWindowSize(64<<10), grpc.WithInitialConnWindowSize(64<<10))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	stream, err := pb.NewMonitorServiceClient(conn).Watch(c.session, &pb.WatchRequest{Database: "default"})
	if err != nil {
		t.Fatal(err)
	}
	if e, err := stream.Recv(); err != nil || e.GetReady() == nil {
		t.Fatalf("first = %v, %v", e, err)
	}
	fast := c.watch(t, c.session, &pb.WatchRequest{Database: "default"})
	fast.ready(t)

	// The slow client stops reading; writers must not wait for it.
	pad := strings.Repeat("x", 200)
	start := time.Now()
	const n, workers = 5000, 8
	var wg sync.WaitGroup
	for w := range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := w; i < n; i += workers {
				must(c.dml.Insert(c.session, &pb.InsertRequest{Store: ref("default", "v"),
					Record: &pb.Record{Id: strconv.Itoa(i + 1), Vector: []float32{float32(i), 1, 2}, Metadata: map[string]string{"pad": pad}}}))
			}
		}()
	}
	wg.Wait()
	if d := time.Since(start); d > 5*time.Second {
		t.Fatalf("5000 inserts took %v", d)
	}
	for range n { // the reading subscriber gets everything
		if fast.next(t).GetChange() == nil {
			t.Fatal("not a change")
		}
	}

	deadline := time.Now().Add(10 * time.Second)
	for {
		_, err := stream.Recv()
		if err != nil {
			wantCode(t, err, codes.ResourceExhausted)
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("slow stream did not end")
		}
	}
}

func TestWatch_gracefulStop(t *testing.T) {
	c := newTestServer(t)
	w := c.watch(t, c.session, &pb.WatchRequest{Database: "default"})
	w.ready(t)
	feed := c.watch(t, c.session, &pb.WatchRequest{})
	feed.ready(t)
	done := make(chan struct{})
	go func() { c.server.GracefulStop(); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("GracefulStop did not return with an open watch")
	}
	w.end(t, 2*time.Second, codes.Unavailable)
	feed.end(t, 2*time.Second, codes.Unavailable)
	resp, err := monitorService{Server: c.server}.Health(t.Context(), &pb.HealthRequest{})
	if err != nil || resp.GetStatus() != pb.ServingStatus_SERVING_STATUS_NOT_SERVING {
		t.Fatalf("Health during drain = %v, %v", resp, err)
	}
}

func TestWatch_withoutBroker(t *testing.T) {
	srv := New(config.Default(), nil, nil, nil)
	err := monitorService{Server: srv}.Watch(&pb.WatchRequest{}, nil)
	wantCode(t, err, codes.Unimplemented)
}

func TestWatch_storeAltered(t *testing.T) {
	c := newTestServer(t)
	c.createGraphStore(t, "default", "g")
	c.createGraphStore(t, "default", "h")
	w := c.watch(t, c.session, &pb.WatchRequest{Database: "default", Stores: []string{"g"}})
	w.ready(t)
	schema := &pb.Schema{Fields: map[string]*pb.Field{"name": {Type: pb.FieldType_FIELD_TYPE_STRING}}}
	must(c.ddl.AlterStoreSchema(c.session, &pb.AlterStoreSchemaRequest{Store: ref("default", "h"), Schema: schema}))
	must(c.ddl.AlterStoreSchema(c.session, &pb.AlterStoreSchemaRequest{Store: ref("default", "g"), Schema: schema}))
	wantCatalog(t, w.next(t), pb.CatalogKind_CATALOG_KIND_STORE_ALTERED, "default", "g")
	w.quiet(t, 100*time.Millisecond)
}
