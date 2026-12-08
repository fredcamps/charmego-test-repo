package catalog

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fredcamps/charmego/internal/changefeed"
	"github.com/fredcamps/charmego/internal/config"
	"github.com/fredcamps/charmego/internal/store"
	"github.com/fredcamps/charmego/internal/vector/distance"
)

func testSettings(t *testing.T) config.Settings {
	t.Helper()
	s := config.Default()
	s.DataDirectory = t.TempDir()
	s.VectorDimension = 2
	return s
}

func openCatalog(t *testing.T, settings config.Settings) *Catalog {
	t.Helper()
	c, err := Open(settings)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = c.Close() })
	return c
}

func mustOK(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func mustErr(t *testing.T, err, want error) {
	t.Helper()
	if !errors.Is(err, want) {
		t.Fatalf("err = %v, want %v", err, want)
	}
}

func database(t *testing.T, c *Catalog, name string) *Database {
	t.Helper()
	db, err := c.Database(name)
	mustOK(t, err)
	return db
}

func createStore(t *testing.T, db *Database, name string, opts StoreOptions) store.Store {
	t.Helper()
	s, err := db.CreateStore(name, opts)
	if err != nil {
		t.Fatalf("CreateStore(%s): %v", name, err)
	}
	return s
}

func vectorRecord(id string, md map[string]string) store.Record {
	return store.Record{ID: id, Vector: []float32{1, 2}, Metadata: md}
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

func TestOpen_createsDefaultDatabase(t *testing.T) {
	settings := testSettings(t)
	c := openCatalog(t, settings)
	if got := c.Databases(); !slices.Equal(got, []string{"default"}) {
		t.Fatalf("Databases = %v", got)
	}
	db := database(t, c, "")
	if db.Name() != "default" {
		t.Fatalf("Database(\"\") = %q, want the default", db.Name())
	}
	if !exists(filepath.Join(settings.DataDirectory, "catalog.json")) {
		t.Fatal("catalog.json not written")
	}
}

func TestCatalog_databasesAreIsolated(t *testing.T) {
	c := openCatalog(t, testSettings(t))
	mustOK(t, c.CreateDatabase("sales"))
	mustOK(t, c.CreateDatabase("hr"))
	if got := c.Databases(); !slices.Equal(got, []string{"default", "hr", "sales"}) {
		t.Fatalf("Databases = %v", got)
	}

	// The same store name and record ID live independently in each database.
	for _, name := range []string{"sales", "hr"} {
		s := createStore(t, database(t, c, name), "people", StoreOptions{Engine: store.EngineGraph})
		mustOK(t, s.Insert(store.Record{ID: "1", Metadata: map[string]string{"db": name}}))
	}
	for _, name := range []string{"sales", "hr"} {
		s, err := database(t, c, name).Store("people")
		mustOK(t, err)
		got, err := s.Get("1")
		if err != nil || got.Metadata["db"] != name {
			t.Fatalf("%s/people Get = (%+v, %v)", name, got, err)
		}
	}
}

func TestDatabase_everyEngine(t *testing.T) {
	c := openCatalog(t, testSettings(t))
	db := database(t, c, "")
	schema := &store.Schema{Fields: map[string]store.Field{"n": {Type: store.TypeInt}}}

	for _, engine := range []store.Engine{store.EngineGraph, store.EngineGraphOLAP, store.EngineHNSW, store.EngineDiskANN} {
		s := createStore(t, db, string(engine), StoreOptions{Engine: engine, Schema: schema})
		rec := store.Record{ID: "1", Metadata: map[string]string{"n": "007"}}
		if engine == store.EngineHNSW || engine == store.EngineDiskANN {
			rec.Vector = []float32{1, 2}
		}
		mustOK(t, s.Insert(rec))
		if got, _ := s.Get("1"); got.Metadata["n"] != "7" {
			t.Fatalf("%s: schema not applied: %+v", engine, got)
		}
		_, analytical := s.(store.Analytical)
		if analytical != (engine == store.EngineGraphOLAP) {
			t.Fatalf("%s: Analytical = %v", engine, analytical)
		}
	}

	infos, err := db.Stores()
	mustOK(t, err)
	if len(infos) != 4 || infos[0].Name != "diskann" || infos[0].VectorDimension != 2 || infos[0].VectorMetric != distance.Cosine {
		t.Fatalf("Stores = %+v", infos)
	}
	if graph := infos[1]; graph.Engine != store.EngineGraph || graph.VectorDimension != 0 || graph.VectorMetric != 0 || graph.Schema == nil {
		t.Fatalf("graph info = %+v", graph)
	}
}

func TestDatabase_defaultsAndOverrides(t *testing.T) {
	settings := testSettings(t)
	settings.DefaultEngine = store.EngineHNSW
	c := openCatalog(t, settings)
	db := database(t, c, "")

	s := createStore(t, db, "defaults", StoreOptions{})
	if s.Engine() != store.EngineHNSW {
		t.Fatalf("default engine = %s", s.Engine())
	}
	wide := createStore(t, db, "wide", StoreOptions{VectorDimension: 3, VectorMetric: distance.L2})
	mustOK(t, wide.Insert(store.Record{ID: "1", Vector: []float32{1, 2, 3}}))
	mustErr(t, wide.Insert(store.Record{ID: "2", Vector: []float32{1, 2}}), store.ErrInvalid)

	infos, _ := db.Stores()
	if infos[1].VectorDimension != 3 || infos[1].VectorMetric != distance.L2 {
		t.Fatalf("override info = %+v", infos[1])
	}
}

func TestCatalog_reopen(t *testing.T) {
	settings := testSettings(t)
	c, err := Open(settings)
	mustOK(t, err)
	mustOK(t, c.CreateDatabase("sales"))
	sales := database(t, c, "sales")
	schema := &store.Schema{Fields: map[string]store.Field{"k": {Type: store.TypeString, Required: true}}}
	graph := createStore(t, sales, "orders", StoreOptions{Engine: store.EngineGraph, Schema: schema})
	mustOK(t, graph.Insert(store.Record{ID: "o1", Metadata: map[string]string{"k": "v"}}))
	vectors := createStore(t, sales, "docs", StoreOptions{Engine: store.EngineDiskANN})
	mustOK(t, vectors.Insert(vectorRecord("1", nil)))
	memory := createStore(t, sales, "cache", StoreOptions{Engine: store.EngineHNSW, Schema: schema})
	mustOK(t, memory.Insert(vectorRecord("1", map[string]string{"k": "v"})))
	mustOK(t, c.Close())
	mustOK(t, c.Close())

	// Changing the global vector settings must not affect existing stores.
	settings.VectorDimension = 8
	settings.VectorMetric = distance.InnerProduct
	c = openCatalog(t, settings)
	if got := c.Databases(); !slices.Equal(got, []string{"default", "sales"}) {
		t.Fatalf("Databases after reopen = %v", got)
	}
	sales = database(t, c, "sales")

	orders, err := sales.Store("orders")
	mustOK(t, err)
	if got, err := orders.Get("o1"); err != nil || got.Metadata["k"] != "v" {
		t.Fatalf("durable graph data lost: (%+v, %v)", got, err)
	}
	mustErr(t, orders.Insert(store.Record{ID: "o2"}), store.ErrInvalid) // schema kept

	docs, err := sales.Store("docs")
	mustOK(t, err)
	if _, err := docs.Get("1"); err != nil {
		t.Fatalf("durable vector data lost: %v", err)
	}
	mustOK(t, docs.Insert(vectorRecord("2", nil))) // still dimension 2

	cache, err := sales.Store("cache")
	mustOK(t, err)
	if cache.Len() != 0 {
		t.Fatalf("in-memory store kept %d records across a restart", cache.Len())
	}
	mustErr(t, cache.Insert(vectorRecord("1", nil)), store.ErrInvalid) // schema from the catalog
}

func TestCatalog_graphJournalOff(t *testing.T) {
	settings := testSettings(t)
	settings.GraphJournal = false
	c, err := Open(settings)
	mustOK(t, err)
	s := createStore(t, database(t, c, ""), "g", StoreOptions{Engine: store.EngineGraph})
	mustOK(t, s.Insert(store.Record{ID: "1"}))
	mustOK(t, c.Close())

	c = openCatalog(t, settings)
	s, err = database(t, c, "").Store("g")
	mustOK(t, err)
	if s.Len() != 0 {
		t.Fatal("memory-only graph store kept data")
	}
}

func TestCatalog_dropStore(t *testing.T) {
	settings := testSettings(t)
	c := openCatalog(t, settings)
	db := database(t, c, "")
	s := createStore(t, db, "docs", StoreOptions{Engine: store.EngineDiskANN})
	mustOK(t, s.Insert(vectorRecord("1", nil)))
	dir := filepath.Join(settings.DataDirectory, "databases", "default", "docs")
	if !exists(dir) {
		t.Fatal("store directory missing")
	}

	mustOK(t, db.DropStore("docs"))
	if exists(dir) {
		t.Fatal("store files kept after drop")
	}
	_, err := s.Get("1")
	mustErr(t, err, store.ErrClosed)
	_, err = db.Store("docs")
	mustErr(t, err, store.ErrNotFound)
	mustErr(t, db.DropStore("docs"), store.ErrNotFound)

	// The name can be reused, starting empty.
	again := createStore(t, db, "docs", StoreOptions{Engine: store.EngineDiskANN})
	if again.Len() != 0 {
		t.Fatal("recreated store has old data")
	}
}

func TestCatalog_dropDatabase(t *testing.T) {
	settings := testSettings(t)
	c := openCatalog(t, settings)
	mustOK(t, c.CreateDatabase("tmp"))
	db := database(t, c, "tmp")
	s := createStore(t, db, "g", StoreOptions{Engine: store.EngineGraph})
	mustOK(t, s.Insert(store.Record{ID: "1"}))

	mustOK(t, c.DropDatabase("tmp"))
	if exists(filepath.Join(settings.DataDirectory, "databases", "tmp")) {
		t.Fatal("database files kept after drop")
	}
	mustErr(t, s.Insert(store.Record{ID: "2"}), store.ErrClosed)
	_, err := c.Database("tmp")
	mustErr(t, err, store.ErrNotFound)
	_, err = db.Store("g")
	mustErr(t, err, store.ErrNotFound)
	_, err = db.CreateStore("x", StoreOptions{})
	mustErr(t, err, store.ErrNotFound)
	mustErr(t, db.DropStore("g"), store.ErrNotFound)
	_, err = db.Stores()
	mustErr(t, err, store.ErrNotFound)
	mustErr(t, c.DropDatabase("tmp"), store.ErrNotFound)

	mustOK(t, c.CreateDatabase("tmp"))
	infos, _ := database(t, c, "tmp").Stores()
	if len(infos) != 0 {
		t.Fatal("recreated database has old stores")
	}
}

func TestCatalog_errors(t *testing.T) {
	settings := testSettings(t)
	settings.MaxDatabases = 2
	c := openCatalog(t, settings)
	db := database(t, c, "")

	mustErr(t, c.CreateDatabase("Bad Name"), store.ErrInvalid)
	mustErr(t, c.CreateDatabase("default"), store.ErrExists)
	mustOK(t, c.CreateDatabase("second"))
	mustErr(t, c.CreateDatabase("third"), store.ErrInvalid) // max_databases
	mustErr(t, c.DropDatabase("default"), store.ErrInvalid)
	_, err := c.Database("missing")
	mustErr(t, err, store.ErrNotFound)

	createStore(t, db, "s", StoreOptions{Engine: store.EngineGraph})
	for name, tc := range map[string]struct {
		store string
		opts  StoreOptions
		want  error
	}{
		"bad name":            {"../x", StoreOptions{}, store.ErrInvalid},
		"exists":              {"s", StoreOptions{}, store.ErrExists},
		"unknown engine":      {"x", StoreOptions{Engine: "btree"}, store.ErrInvalid},
		"vector dim on graph": {"x", StoreOptions{Engine: store.EngineGraph, VectorDimension: 3}, store.ErrInvalid},
		"metric on graph":     {"x", StoreOptions{Engine: store.EngineGraphOLAP, VectorMetric: distance.L2}, store.ErrInvalid},
		"bad metric":          {"x", StoreOptions{Engine: store.EngineHNSW, VectorMetric: 9}, store.ErrInvalid},
		"bad schema":          {"x", StoreOptions{Schema: &store.Schema{Fields: map[string]store.Field{"f": {Type: "uuid"}}}}, store.ErrInvalid},
		"edge rule on vector": {"x", StoreOptions{Engine: store.EngineHNSW, Schema: &store.Schema{Edges: &store.EdgeRule{}}}, store.ErrInvalid},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := db.CreateStore(tc.store, tc.opts)
			mustErr(t, err, tc.want)
		})
	}
	infos, _ := db.Stores()
	if len(infos) != 1 {
		t.Fatalf("failed creates left stores behind: %+v", infos)
	}
	if exists(filepath.Join(settings.DataDirectory, "databases", "default", "x")) {
		t.Fatal("failed create left files behind")
	}
}

func TestCatalog_closed(t *testing.T) {
	c, err := Open(testSettings(t))
	mustOK(t, err)
	db := database(t, c, "")
	s := createStore(t, db, "s", StoreOptions{Engine: store.EngineGraph})
	mustOK(t, c.Close())

	mustErr(t, s.Insert(store.Record{ID: "1"}), store.ErrClosed)
	mustErr(t, c.CreateDatabase("x"), store.ErrClosed)
	mustErr(t, c.DropDatabase("x"), store.ErrClosed)
	_, err = c.Database("")
	mustErr(t, err, store.ErrClosed)
	_, err = db.Store("s")
	mustErr(t, err, store.ErrClosed)
	_, err = db.CreateStore("t", StoreOptions{})
	mustErr(t, err, store.ErrClosed)
}

func TestOpen_removesLeftovers(t *testing.T) {
	settings := testSettings(t)
	c, err := Open(settings)
	mustOK(t, err)
	createStore(t, database(t, c, ""), "kept", StoreOptions{Engine: store.EngineGraph})
	mustOK(t, c.Close())

	root := settings.DataDirectory
	for _, dir := range []string{
		filepath.Join(root, "databases", "dropped-db", "s"),
		filepath.Join(root, "databases", "default", "dropped-store"),
	} {
		mustOK(t, os.MkdirAll(dir, 0o700))
	}
	mustOK(t, os.WriteFile(filepath.Join(root, "catalog.json.tmp-123"), nil, 0o600))

	openCatalog(t, settings)
	for _, gone := range []string{"databases/dropped-db", "databases/default/dropped-store", "catalog.json.tmp-123"} {
		if exists(filepath.Join(root, gone)) {
			t.Errorf("leftover %s not removed", gone)
		}
	}
	if !exists(filepath.Join(root, "databases", "default", "kept")) {
		t.Fatal("listed store removed")
	}
}

func TestOpen_refusesDataWithoutCatalog(t *testing.T) {
	settings := testSettings(t)
	mustOK(t, os.MkdirAll(filepath.Join(settings.DataDirectory, "databases", "sales", "orders"), 0o700))
	_, err := Open(settings)
	mustErr(t, err, store.ErrInvalid)
	if !exists(filepath.Join(settings.DataDirectory, "databases", "sales", "orders")) {
		t.Fatal("data deleted although the catalog was missing")
	}
}

func TestOpen_damagedCatalog(t *testing.T) {
	for name, content := range map[string]string{
		"not json":        `{`,
		"unknown key":     `{"version": 1, "databases": {}, "extra": 1}`,
		"wrong version":   `{"version": 2, "databases": {}}`,
		"bad db name":     `{"version": 1, "databases": {"Bad": {"stores": {}}}}`,
		"bad store name":  `{"version": 1, "databases": {"default": {"stores": {"a/b": {"engine": "graph"}}}}}`,
		"null store":      `{"version": 1, "databases": {"default": {"stores": {"s": null}}}}`,
		"unknown engine":  `{"version": 1, "databases": {"default": {"stores": {"s": {"engine": "btree"}}}}}`,
		"unknown metric":  `{"version": 1, "databases": {"default": {"stores": {"s": {"engine": "hnsw", "vector_dimension": 2, "vector_metric": "manhattan"}}}}}`,
		"invalid setting": "",
	} {
		t.Run(name, func(t *testing.T) {
			settings := testSettings(t)
			if name == "invalid setting" {
				settings.MaxDatabases = 0
			} else {
				mustOK(t, os.WriteFile(filepath.Join(settings.DataDirectory, "catalog.json"), []byte(content), 0o600))
			}
			_, err := Open(settings)
			mustErr(t, err, store.ErrInvalid)
		})
	}
}

func TestOpen_minimalCatalogs(t *testing.T) {
	for _, content := range []string{
		`{"version": 1}`,
		`{"version": 1, "databases": {"default": null, "other": {}}}`,
	} {
		settings := testSettings(t)
		mustOK(t, os.WriteFile(filepath.Join(settings.DataDirectory, "catalog.json"), []byte(content), 0o600))
		c := openCatalog(t, settings)
		db := database(t, c, "")
		createStore(t, db, "s", StoreOptions{Engine: store.EngineGraph})
	}
}

func TestOpen_storeFailureClosesOthers(t *testing.T) {
	settings := testSettings(t)
	c, err := Open(settings)
	mustOK(t, err)
	db := database(t, c, "")
	createStore(t, db, "a", StoreOptions{Engine: store.EngineGraph})
	createStore(t, db, "b", StoreOptions{Engine: store.EngineGraph})
	mustOK(t, c.Close())

	// Replace b's journal with a directory so b cannot open.
	journal := filepath.Join(settings.DataDirectory, "databases", "default", "b", "graph.journal")
	mustOK(t, os.Remove(journal))
	mustOK(t, os.Mkdir(journal, 0o700))
	_, err = Open(settings)
	if err == nil || !strings.Contains(err.Error(), "default/b") {
		t.Fatalf("err = %v, want failure naming default/b", err)
	}

	// a was closed by the failed Open, so it can be opened again.
	mustOK(t, os.Remove(journal))
	openCatalog(t, settings)
}

func TestCatalog_saveFailureChangesNothing(t *testing.T) {
	settings := testSettings(t)
	c := openCatalog(t, settings)
	mustOK(t, c.CreateDatabase("existing"))
	db := database(t, c, "")
	createStore(t, db, "kept", StoreOptions{Engine: store.EngineGraph})

	root := settings.DataDirectory
	mustOK(t, os.Chmod(root, 0o500)) // catalog.json can no longer be replaced
	t.Cleanup(func() { _ = os.Chmod(root, 0o700) })

	if err := c.CreateDatabase("new"); err == nil {
		t.Fatal("CreateDatabase succeeded without writing the catalog")
	}
	if err := c.DropDatabase("existing"); err == nil {
		t.Fatal("DropDatabase succeeded without writing the catalog")
	}
	if _, err := db.CreateStore("new", StoreOptions{Engine: store.EngineGraph}); err == nil {
		t.Fatal("CreateStore succeeded without writing the catalog")
	}
	if err := db.DropStore("kept"); err == nil {
		t.Fatal("DropStore succeeded without writing the catalog")
	}
	mustOK(t, os.Chmod(root, 0o700))

	if got := c.Databases(); !slices.Equal(got, []string{"default", "existing"}) {
		t.Fatalf("Databases = %v", got)
	}
	infos, _ := db.Stores()
	if len(infos) != 1 || infos[0].Name != "kept" {
		t.Fatalf("Stores = %+v", infos)
	}
	if _, err := db.Store("kept"); err != nil {
		t.Fatalf("kept store unusable: %v", err)
	}
	if exists(filepath.Join(root, "databases", "default", "new")) {
		t.Fatal("failed CreateStore left files behind")
	}
}

func TestCatalog_concurrentUse(t *testing.T) {
	c := openCatalog(t, testSettings(t))
	var wg sync.WaitGroup
	for w := range 4 {
		wg.Go(func() {
			name := fmt.Sprint("db", w)
			if err := c.CreateDatabase(name); err != nil {
				t.Error(err)
				return
			}
			db, err := c.Database(name)
			if err != nil {
				t.Error(err)
				return
			}
			for i := range 5 {
				s, err := db.CreateStore(fmt.Sprint("s", i), StoreOptions{Engine: store.EngineGraph})
				if err != nil {
					t.Error(err)
					return
				}
				if err := s.Insert(store.Record{ID: "1"}); err != nil {
					t.Error(err)
				}
				if i%2 == 0 {
					if err := db.DropStore(fmt.Sprint("s", i)); err != nil {
						t.Error(err)
					}
				}
			}
			_, _ = db.Stores()
			_ = c.Databases()
		})
	}
	wg.Wait()
	for w := range 4 {
		infos, _ := database(t, c, fmt.Sprint("db", w)).Stores()
		if len(infos) != 2 {
			t.Fatalf("db%d has %d stores, want 2", w, len(infos))
		}
	}
}

func TestCatalog_publishesToBroker(t *testing.T) {
	b := changefeed.NewBroker()
	settings := testSettings(t)
	c, err := Open(settings, WithBroker(b))
	mustOK(t, err)
	t.Cleanup(func() { _ = c.Close() })

	catSub := b.Subscribe(changefeed.Filter{})
	defer catSub.Close()
	db := createDBForFeed(t, c, "feed")
	dbSub := b.Subscribe(changefeed.Filter{Database: "feed"})
	defer dbSub.Close()

	s := createStore(t, db, "vec", StoreOptions{Engine: store.EngineHNSW})
	mustOK(t, s.Insert(vectorRecord("1", nil)))
	mustOK(t, db.DropStore("vec"))
	// A write through the old handle fails and publishes nothing.
	if err := s.Insert(vectorRecord("2", nil)); err == nil {
		t.Fatal("insert into dropped store succeeded")
	}
	mustOK(t, c.DropDatabase("feed"))

	type got struct {
		store  string
		kind   changefeed.CatalogKind
		change bool
	}
	drain := func(sub *changefeed.Subscription, n int) []got {
		var out []got
		for i := 0; i < n; i++ {
			select {
			case e := <-sub.Events():
				g := got{store: e.Store, change: e.Change != nil}
				if e.Catalog != nil {
					g.kind = *e.Catalog
				}
				out = append(out, g)
			case <-time.After(2 * time.Second):
				t.Fatalf("timeout after %v", out)
			}
		}
		return out
	}
	want := []got{
		{store: "", kind: changefeed.DatabaseCreated},
		{store: "vec", kind: changefeed.StoreCreated},
		{store: "vec", change: true},
		{store: "vec", kind: changefeed.StoreDropped},
		{store: "", kind: changefeed.DatabaseDropped},
	}
	// The catalog feed subscribed before "feed" was created sees every event.
	if g := drain(dbSub, 4); !slices.Equal(g, want[1:]) {
		t.Fatalf("db events = %v, want %v", g, want[1:])
	}
	if g := drain(catSub, 1); g[0] != want[0] {
		t.Fatalf("catalog events = %v", g)
	}
	select {
	case e, ok := <-dbSub.Events():
		if ok {
			t.Fatalf("unexpected event %+v", e)
		}
	case <-time.After(50 * time.Millisecond):
	}
}

func createDBForFeed(t *testing.T, c *Catalog, name string) *Database {
	t.Helper()
	mustOK(t, c.CreateDatabase(name))
	return database(t, c, name)
}

func TestCatalog_publishesCommitsOfReopenedStores(t *testing.T) {
	settings := testSettings(t)
	c, err := Open(settings)
	mustOK(t, err)
	createStore(t, database(t, c, ""), "g", StoreOptions{Engine: store.EngineGraph})
	mustOK(t, c.Close())

	b := changefeed.NewBroker()
	c, err = Open(settings, WithBroker(b))
	mustOK(t, err)
	t.Cleanup(func() { _ = c.Close() })
	db := database(t, c, "")
	sub := b.Subscribe(changefeed.Filter{Database: db.Name()})
	defer sub.Close()
	s, err := db.Store("g")
	mustOK(t, err)
	mustOK(t, s.Insert(store.Record{ID: "n1"}))
	select {
	case e := <-sub.Events():
		if e.Store != "g" || e.Change == nil || e.Change.ID != "n1" {
			t.Fatalf("event = %+v", e)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no event")
	}
}

// A change event of a store must never follow its StoreDropped, even when
// writers are mid-commit while the store is dropped.
func TestCatalog_noChangeAfterStoreDropped(t *testing.T) {
	for _, engine := range []store.Engine{store.EngineDiskANN, store.EngineHNSW, store.EngineGraph} {
		t.Run(fmt.Sprint(engine), func(t *testing.T) {
			for round := range 20 {
				b := changefeed.NewBroker()
				c, err := Open(testSettings(t), WithBroker(b))
				mustOK(t, err)
				db := createDBForFeed(t, c, "feed")
				sub := b.Subscribe(changefeed.Filter{Database: "feed", Stores: []string{"s"}})

				var afterDrop atomic.Int32
				collected := make(chan struct{})
				go func() {
					defer close(collected)
					dropped := false
					for e := range sub.Events() {
						switch {
						case e.Catalog != nil && *e.Catalog == changefeed.StoreDropped:
							dropped = true
						case dropped:
							afterDrop.Add(1)
						}
					}
				}()

				s := createStore(t, db, "s", StoreOptions{Engine: engine})
				var wg sync.WaitGroup
				start := make(chan struct{})
				for w := range 4 {
					wg.Add(1)
					go func() {
						defer wg.Done()
						<-start
						for i := range 200 {
							id := fmt.Sprint(w*1000 + i + 1)
							var rec store.Record
							if engine == store.EngineGraph {
								rec = store.Record{ID: id, Metadata: map[string]string{"k": "v"}}
							} else {
								rec = vectorRecord(id, nil)
							}
							if s.Insert(rec) != nil && i > 0 {
								return
							}
						}
					}()
				}
				close(start)
				time.Sleep(time.Duration(round%5) * time.Millisecond)
				mustOK(t, db.DropStore("s"))
				wg.Wait()
				time.Sleep(5 * time.Millisecond)
				sub.Close()
				<-collected
				if n := afterDrop.Load(); n != 0 {
					t.Fatalf("round %d: %d change events after StoreDropped", round, n)
				}
				_ = c.Close()
			}
		})
	}
}

func nameSchema() *store.Schema {
	return &store.Schema{
		Fields:       map[string]store.Field{"name": {Type: store.TypeString, Required: true}},
		AllowUnknown: true,
	}
}

func schemaEqual(a, b *store.Schema) bool {
	return fmt.Sprintf("%+v", a) == fmt.Sprintf("%+v", b)
}

func TestDatabase_alterStoreSchema(t *testing.T) {
	b := changefeed.NewBroker()
	c, err := Open(testSettings(t), WithBroker(b))
	mustOK(t, err)
	t.Cleanup(func() { _ = c.Close() })
	db := database(t, c, "")
	s := createStore(t, db, "g", StoreOptions{Engine: store.EngineGraph})
	mustOK(t, s.Insert(store.Record{ID: "n1", Metadata: map[string]string{"name": "a"}}))
	sub := b.Subscribe(changefeed.Filter{Database: "default"})
	defer sub.Close()

	want := nameSchema()
	info, err := db.AlterStoreSchema("g", want)
	mustOK(t, err)
	if info.Name != "g" || info.Engine != store.EngineGraph || !schemaEqual(info.Schema, want) {
		t.Fatalf("info = %+v", info)
	}
	infos, _ := db.Stores()
	if len(infos) != 1 || !schemaEqual(infos[0].Schema, want) {
		t.Fatalf("Stores = %+v", infos)
	}
	select {
	case e := <-sub.Events():
		if e.Catalog == nil || *e.Catalog != changefeed.StoreAltered || e.Store != "g" {
			t.Fatalf("event = %+v", e)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no StoreAltered event")
	}
	select {
	case e := <-sub.Events():
		t.Fatalf("unexpected event %+v", e)
	case <-time.After(50 * time.Millisecond):
	}
}

func TestDatabase_alterStoreSchemaReopen(t *testing.T) {
	settings := testSettings(t)
	c := openCatalog(t, settings)
	db := database(t, c, "")
	createStore(t, db, "g", StoreOptions{Engine: store.EngineGraph})
	createStore(t, db, "v", StoreOptions{Engine: store.EngineHNSW})
	_, err := db.AlterStoreSchema("g", nameSchema())
	mustOK(t, err)
	_, err = db.AlterStoreSchema("v", nameSchema())
	mustOK(t, err)
	mustOK(t, c.Close())

	schemas := func(c *Catalog) map[string]*store.Schema {
		infos, err := database(t, c, "").Stores()
		mustOK(t, err)
		m := map[string]*store.Schema{}
		for _, i := range infos {
			m[i.Name] = i.Schema
		}
		return m
	}
	c = openCatalog(t, settings)
	got := schemas(c)
	if !schemaEqual(got["g"], nameSchema()) || !schemaEqual(got["v"], nameSchema()) {
		t.Fatalf("after reopen: %+v", got)
	}
	_, err = database(t, c, "").AlterStoreSchema("g", nil)
	mustOK(t, err)
	mustOK(t, c.Close())

	c = openCatalog(t, settings)
	got = schemas(c)
	if got["g"] != nil || !schemaEqual(got["v"], nameSchema()) {
		t.Fatalf("after removal and reopen: %+v", got)
	}
}

func TestDatabase_alterStoreSchemaErrors(t *testing.T) {
	settings := testSettings(t)
	b := changefeed.NewBroker()
	c, err := Open(settings, WithBroker(b))
	mustOK(t, err)
	t.Cleanup(func() { _ = c.Close() })
	db := database(t, c, "")
	s := createStore(t, db, "g", StoreOptions{Engine: store.EngineGraph})
	mustOK(t, s.Insert(store.Record{ID: "n1"}))
	sub := b.Subscribe(changefeed.Filter{Database: "default"})
	defer sub.Close()
	manifestPath := filepath.Join(settings.DataDirectory, catalogFile)
	read := func() ([]byte, time.Time) {
		data, err := os.ReadFile(manifestPath)
		mustOK(t, err)
		fi, err := os.Stat(manifestPath)
		mustOK(t, err)
		return data, fi.ModTime()
	}
	noEvent := func() {
		t.Helper()
		select {
		case e := <-sub.Events():
			t.Fatalf("unexpected event %+v", e)
		case <-time.After(50 * time.Millisecond):
		}
	}

	_, err = db.AlterStoreSchema("missing", nameSchema())
	mustErr(t, err, store.ErrNotFound)

	before, _ := read()
	_, err = db.AlterStoreSchema("g", nameSchema()) // n1 has no name
	mustErr(t, err, store.ErrInvalid)
	if after, _ := read(); !bytes.Equal(before, after) {
		t.Fatal("catalog.json changed after a rejected alter")
	}
	noEvent()

	mustOK(t, s.Insert(store.Record{ID: "n2", Metadata: map[string]string{"name": "x"}}))
	mustOK(t, s.Delete("n1"))
	sub.Close()
	sub = b.Subscribe(changefeed.Filter{Database: "default"})
	defer sub.Close()
	_, err = db.AlterStoreSchema("g", nameSchema())
	mustOK(t, err)
	select {
	case e := <-sub.Events():
		if e.Catalog == nil || *e.Catalog != changefeed.StoreAltered {
			t.Fatalf("event = %+v", e)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no StoreAltered event")
	}
	before, mtime := read()
	_, err = db.AlterStoreSchema("g", nameSchema())
	mustOK(t, err)
	after, mtime2 := read()
	if !bytes.Equal(before, after) || !mtime.Equal(mtime2) {
		t.Fatal("no-op alter rewrote catalog.json")
	}
	noEvent()
}

func TestDatabase_alterStoreSchemaDroppedDuringScan(t *testing.T) {
	settings := testSettings(t)
	c := openCatalog(t, settings)
	db := database(t, c, "")
	createStore(t, db, "g", StoreOptions{Engine: store.EngineGraph})
	// Drop the store after the records were checked, before commit locks.
	c.beforeAlterCommit = func() { mustOK(t, db.DropStore("g")) }

	_, err := db.AlterStoreSchema("g", nameSchema())
	mustErr(t, err, store.ErrNotFound)
	data, err := os.ReadFile(filepath.Join(settings.DataDirectory, catalogFile))
	mustOK(t, err)
	if strings.Contains(string(data), `"g"`) {
		t.Fatalf("catalog.json still lists the dropped store: %s", data)
	}
}

// A crash after catalog.json says "no schema" but before the schema file is
// gone would bring the old schema back on open. SetSchema removes the file
// first, so commit (which writes catalog.json) never sees it.
func TestDatabase_alterStoreSchemaRemovalFileGoneBeforeCatalogWrite(t *testing.T) {
	settings := testSettings(t)
	c := openCatalog(t, settings)
	db := database(t, c, "")
	createStore(t, db, "g", StoreOptions{Engine: store.EngineGraph, Schema: nameSchema()})
	files, err := filepath.Glob(filepath.Join(settings.DataDirectory, "databases", "default", "*", "*schema.json"))
	mustOK(t, err)
	if len(files) != 1 {
		t.Fatalf("schema files = %v", files)
	}
	c.beforeAlterCommit = func() {
		if exists(files[0]) {
			t.Error("schema file still exists when the catalog is written")
		}
	}
	_, err = db.AlterStoreSchema("g", nil)
	mustOK(t, err)
	mustOK(t, c.Close())

	c = openCatalog(t, settings)
	infos, err := database(t, c, "").Stores()
	mustOK(t, err)
	if len(infos) != 1 || infos[0].Schema != nil {
		t.Fatalf("after reopen: %+v", infos)
	}
}

// A subscriber that reads the store as soon as StoreAltered arrives must see
// the new schema: the event is published after the schema took effect.
func TestDatabase_alterStoreSchemaEventAfterSwap(t *testing.T) {
	b := changefeed.NewBroker()
	c, err := Open(testSettings(t), WithBroker(b))
	mustOK(t, err)
	t.Cleanup(func() { _ = c.Close() })
	db := database(t, c, "")
	s := createStore(t, db, "g", StoreOptions{Engine: store.EngineGraph})
	mustOK(t, s.Insert(store.Record{ID: "n1", Metadata: map[string]string{"name": "a"}}))

	for round := range 10 {
		sub := b.Subscribe(changefeed.Filter{Database: "default"})
		want := nameSchema()
		if round%2 == 1 {
			want = nil
		}
		done := make(chan error, 1)
		go func() {
			_, err := db.AlterStoreSchema("g", want)
			done <- err
		}()
		select {
		case e := <-sub.Events():
			if e.Catalog == nil || *e.Catalog != changefeed.StoreAltered {
				t.Fatalf("round %d: event = %+v", round, e)
			}
			infos, err := db.Stores()
			mustOK(t, err)
			if len(infos) != 1 || !schemaEqual(infos[0].Schema, want) {
				t.Fatalf("round %d: on StoreAltered, Stores = %+v, want schema %+v", round, infos, want)
			}
			if got := store.SchemaOf(s); !schemaEqual(got, want) {
				t.Fatalf("round %d: on StoreAltered, SchemaOf = %+v, want %+v", round, got, want)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("round %d: no StoreAltered event", round)
		}
		select {
		case err := <-done:
			mustOK(t, err)
		case <-time.After(2 * time.Second):
			t.Fatalf("round %d: AlterStoreSchema did not return", round)
		}
		sub.Close()
	}
}

// If the schema file cannot be written after catalog.json was saved, the
// change still takes effect and is published, the I/O error is returned, and
// the next open rewrites the file.
func TestDatabase_alterStoreSchemaFileWriteFails(t *testing.T) {
	settings := testSettings(t)
	b := changefeed.NewBroker()
	c, err := Open(settings, WithBroker(b))
	mustOK(t, err)
	t.Cleanup(func() { _ = c.Close() })
	db := database(t, c, "")
	s := createStore(t, db, "g", StoreOptions{Engine: store.EngineGraph})
	mustOK(t, s.Insert(store.Record{ID: "n1", Metadata: map[string]string{"name": "a"}}))
	sub := b.Subscribe(changefeed.Filter{Database: "default"})
	defer sub.Close()

	// A non-empty directory at the schema path makes the rename fail.
	schemaFile := filepath.Join(c.storeDir("default", "g"), "graph.journal.schema.json")
	mustOK(t, os.MkdirAll(filepath.Join(schemaFile, "block"), 0o700))

	_, err = db.AlterStoreSchema("g", nameSchema())
	if err == nil || errors.Is(err, store.ErrInvalid) || errors.Is(err, store.ErrNotFound) {
		t.Fatalf("err = %v, want an I/O error", err)
	}
	if got := store.SchemaOf(s); !schemaEqual(got, nameSchema()) {
		t.Fatalf("SchemaOf = %+v, want the new schema", got)
	}
	infos, err := db.Stores()
	mustOK(t, err)
	if len(infos) != 1 || !schemaEqual(infos[0].Schema, nameSchema()) {
		t.Fatalf("Stores = %+v", infos)
	}
	select {
	case e := <-sub.Events():
		if e.Catalog == nil || *e.Catalog != changefeed.StoreAltered || e.Store != "g" {
			t.Fatalf("event = %+v", e)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no StoreAltered event after the change took effect")
	}
	mustErr(t, s.Insert(store.Record{ID: "n2"}), store.ErrInvalid) // n2 has no name

	mustOK(t, c.Close())
	mustOK(t, os.RemoveAll(schemaFile))
	c = openCatalog(t, settings)
	infos, err = database(t, c, "").Stores()
	mustOK(t, err)
	if len(infos) != 1 || !schemaEqual(infos[0].Schema, nameSchema()) {
		t.Fatalf("after reopen: %+v", infos)
	}
	if !exists(schemaFile) {
		t.Fatal("reopen did not rewrite the schema file")
	}
}

// --- Renaming databases ---

// newShop creates database "shop" in c.
func newShop(t *testing.T, c *Catalog) *Database {
	t.Helper()
	mustOK(t, c.CreateDatabase("shop"))
	return database(t, c, "shop")
}

func mustGet(t *testing.T, db *Database, storeName, id string) {
	t.Helper()
	s, err := db.Store(storeName)
	mustOK(t, err)
	if _, err := s.Get(id); err != nil {
		t.Fatalf("%s/%s Get(%s): %v", db.Name(), storeName, id, err)
	}
}

func TestCatalog_renameEveryEngine(t *testing.T) {
	settings := testSettings(t)
	c := openCatalog(t, settings)
	shop := newShop(t, c)
	engines := []store.Engine{store.EngineGraph, store.EngineGraphOLAP, store.EngineHNSW, store.EngineDiskANN}
	handles := map[store.Engine]store.Store{}
	for _, engine := range engines {
		s := createStore(t, shop, string(engine), StoreOptions{Engine: engine})
		rec := store.Record{ID: "1"}
		if engine == store.EngineHNSW || engine == store.EngineDiskANN {
			rec.Vector = []float32{1, 2}
		}
		mustOK(t, s.Insert(rec))
		handles[engine] = s
	}

	mustOK(t, c.RenameDatabase("shop", "store2"))

	if got := c.Databases(); !slices.Equal(got, []string{"default", "store2"}) {
		t.Fatalf("Databases = %v", got)
	}
	renamed := database(t, c, "store2")
	for _, engine := range engines {
		mustGet(t, renamed, string(engine), "1")
	}
	if exists(filepath.Join(settings.DataDirectory, "databases", "shop")) {
		t.Fatal("databases/shop still exists")
	}
	if !exists(filepath.Join(settings.DataDirectory, "databases", "store2")) {
		t.Fatal("databases/store2 missing")
	}
	_, err := shop.Store("graph")
	mustErr(t, err, store.ErrNotFound)
	_, err = shop.Stores()
	mustErr(t, err, store.ErrNotFound)

	mustErr(t, handles[store.EngineDiskANN].Insert(vectorRecord("2", nil)), store.ErrClosed)
	mustErr(t, handles[store.EngineGraph].Insert(store.Record{ID: "2"}), store.ErrClosed)
	mustOK(t, handles[store.EngineHNSW].Insert(vectorRecord("2", nil)))
	mustGet(t, renamed, "hnsw", "2")
}

func TestCatalog_renameGraphJournalOff(t *testing.T) {
	settings := testSettings(t)
	settings.GraphJournal = false
	c := openCatalog(t, settings)
	g := createStore(t, newShop(t, c), "g", StoreOptions{Engine: store.EngineGraph})
	mustOK(t, g.Insert(store.Record{ID: "1"}))

	mustOK(t, c.RenameDatabase("shop", "store2"))
	mustGet(t, database(t, c, "store2"), "g", "1")
}

func TestCatalog_renameReopen(t *testing.T) {
	settings := testSettings(t)
	c, err := Open(settings)
	mustOK(t, err)
	shop := newShop(t, c)
	mustOK(t, createStore(t, shop, "g", StoreOptions{Engine: store.EngineGraph}).Insert(store.Record{ID: "1"}))
	mustOK(t, createStore(t, shop, "d", StoreOptions{Engine: store.EngineDiskANN}).Insert(vectorRecord("1", nil)))
	mustOK(t, c.RenameDatabase("shop", "store2"))
	mustOK(t, c.FinishRename("store2"))
	mustOK(t, c.Close())

	c = openCatalog(t, settings)
	renamed := database(t, c, "store2")
	mustGet(t, renamed, "g", "1")
	mustGet(t, renamed, "d", "1")
	if got := c.PendingRenames(); len(got) != 0 {
		t.Fatalf("PendingRenames = %v", got)
	}
	data, err := os.ReadFile(filepath.Join(settings.DataDirectory, "catalog.json"))
	mustOK(t, err)
	if bytes.Contains(data, []byte(`"renamed_from"`)) {
		t.Fatalf("catalog.json keeps the marker:\n%s", data)
	}
}

func TestCatalog_renameMarkerUntilFinished(t *testing.T) {
	c := openCatalog(t, testSettings(t))
	newShop(t, c)
	if got := c.PendingRenames(); got == nil || len(got) != 0 {
		t.Fatalf("PendingRenames before = %#v, want an empty map", got)
	}
	mustOK(t, c.RenameDatabase("shop", "store2"))
	if got := c.PendingRenames(); !maps.Equal(got, map[string]string{"store2": "shop"}) {
		t.Fatalf("PendingRenames = %v", got)
	}
	mustOK(t, c.FinishRename("store2"))
	if got := c.PendingRenames(); len(got) != 0 {
		t.Fatalf("PendingRenames after finish = %v", got)
	}
	mustOK(t, c.FinishRename("store2"))
	mustErr(t, c.FinishRename("missing"), store.ErrNotFound)
	mustOK(t, c.Close())
	mustErr(t, c.FinishRename("store2"), store.ErrClosed)
}

func TestCatalog_renameErrors(t *testing.T) {
	c := openCatalog(t, testSettings(t))
	newShop(t, c)
	mustOK(t, c.CreateDatabase("other"))
	for _, tc := range []struct {
		name, newName string
		want          error
	}{
		{"default", "x", store.ErrInvalid},
		{"shop", "shop", store.ErrInvalid},
		{"shop", "bad name", store.ErrInvalid},
		{"missing", "x", store.ErrNotFound},
		{"shop", "other", store.ErrExists},
		{"shop", "default", store.ErrExists},
	} {
		t.Run(tc.name+"->"+tc.newName, func(t *testing.T) {
			mustErr(t, c.RenameDatabase(tc.name, tc.newName), tc.want)
		})
	}
	if got := c.Databases(); !slices.Equal(got, []string{"default", "other", "shop"}) {
		t.Fatalf("Databases = %v", got)
	}
	mustOK(t, c.Close())
	mustErr(t, c.RenameDatabase("shop", "x"), store.ErrClosed)
}

func TestCatalog_pendingRenameReservesOldName(t *testing.T) {
	c := openCatalog(t, testSettings(t))
	createStore(t, newShop(t, c), "g", StoreOptions{Engine: store.EngineGraph})
	mustOK(t, c.CreateDatabase("other"))
	mustOK(t, c.RenameDatabase("shop", "store2"))

	mustErr(t, c.CreateDatabase("shop"), store.ErrExists)
	mustErr(t, c.RenameDatabase("other", "shop"), store.ErrExists)
	mustErr(t, c.RenameDatabase("store2", "x"), store.ErrInvalid)

	mustOK(t, c.FinishRename("store2"))
	mustOK(t, c.CreateDatabase("shop"))
	infos, err := database(t, c, "shop").Stores()
	mustOK(t, err)
	if len(infos) != 0 {
		t.Fatalf("new shop has stores %+v", infos)
	}
}

// crashMidRename leaves a catalog whose catalog.json says shop was renamed to
// store2 while the data is still in databases/shop, as a crash between saving
// the catalog and renaming the directory would.
func crashMidRename(t *testing.T, settings config.Settings) {
	t.Helper()
	c, err := Open(settings)
	mustOK(t, err)
	mustOK(t, createStore(t, newShop(t, c), "g", StoreOptions{Engine: store.EngineGraph}).Insert(store.Record{ID: "1"}))
	mustOK(t, c.Close())

	path := filepath.Join(settings.DataDirectory, "catalog.json")
	data, err := os.ReadFile(path)
	mustOK(t, err)
	var doc map[string]any
	mustOK(t, json.Unmarshal(data, &doc))
	dbs := doc["databases"].(map[string]any)
	entry := dbs["shop"].(map[string]any)
	entry["renamed_from"] = "shop"
	dbs["store2"] = entry
	delete(dbs, "shop")
	data, err = json.Marshal(doc)
	mustOK(t, err)
	mustOK(t, os.WriteFile(path, data, 0o600))
}

func TestCatalog_renameCrashBeforeDirRename(t *testing.T) {
	settings := testSettings(t)
	crashMidRename(t, settings)

	c := openCatalog(t, settings)
	mustGet(t, database(t, c, "store2"), "g", "1")
	if exists(filepath.Join(settings.DataDirectory, "databases", "shop")) {
		t.Fatal("databases/shop still exists")
	}
	if got := c.PendingRenames(); !maps.Equal(got, map[string]string{"store2": "shop"}) {
		t.Fatalf("PendingRenames = %v", got)
	}
}

func TestCatalog_renameCrashBothDirsExist(t *testing.T) {
	settings := testSettings(t)
	crashMidRename(t, settings)
	oldDir := filepath.Join(settings.DataDirectory, "databases", "shop")
	newDir := filepath.Join(settings.DataDirectory, "databases", "store2")
	mustOK(t, os.MkdirAll(newDir, 0o700))

	_, err := Open(settings)
	mustErr(t, err, store.ErrInvalid)
	if !strings.Contains(err.Error(), oldDir) || !strings.Contains(err.Error(), newDir) {
		t.Fatalf("err = %v, want both paths", err)
	}
}

func TestCatalog_renameDirFailureRollsBack(t *testing.T) {
	settings := testSettings(t)
	c, err := Open(settings)
	mustOK(t, err)
	shop := newShop(t, c)
	mustOK(t, createStore(t, shop, "g", StoreOptions{Engine: store.EngineGraph}).Insert(store.Record{ID: "1"}))
	c.renameDir = func(string, string) error { return errors.New("boom") }

	err = c.RenameDatabase("shop", "store2")
	if err == nil || !strings.Contains(err.Error(), "boom") {
		t.Fatalf("err = %v, want boom", err)
	}
	if got := c.Databases(); !slices.Equal(got, []string{"default", "shop"}) {
		t.Fatalf("Databases = %v", got)
	}
	g, err := shop.Store("g")
	mustOK(t, err)
	mustOK(t, g.Insert(store.Record{ID: "2"}))
	mustGet(t, shop, "g", "1")
	if got := c.PendingRenames(); len(got) != 0 {
		t.Fatalf("PendingRenames = %v", got)
	}
	mustOK(t, c.Close())

	c = openCatalog(t, settings)
	shop = database(t, c, "shop")
	mustGet(t, shop, "g", "1")
	mustGet(t, shop, "g", "2")
}

// A store that fails to reopen after the directory rename is left out of the
// renamed database but stays listed, and can still be dropped.
func TestCatalog_renameReopenFailure(t *testing.T) {
	settings := testSettings(t)
	c, err := Open(settings)
	mustOK(t, err)
	shop := newShop(t, c)
	mustOK(t, createStore(t, shop, "g", StoreOptions{Engine: store.EngineGraph}).Insert(store.Record{ID: "1"}))
	mustOK(t, createStore(t, shop, "bad", StoreOptions{Engine: store.EngineGraph}).Insert(store.Record{ID: "1"}))
	c.renameDir = func(oldpath, newpath string) error {
		// A directory in place of the journal makes the store fail to reopen.
		journal := filepath.Join(oldpath, "bad", "graph.journal")
		mustOK(t, os.Remove(journal))
		mustOK(t, os.Mkdir(journal, 0o700))
		return os.Rename(oldpath, newpath)
	}

	err = c.RenameDatabase("shop", "store2")
	if err == nil || !strings.Contains(err.Error(), "store2/bad") {
		t.Fatalf("err = %v, want the reopen error of store2/bad", err)
	}
	if got := c.Databases(); !slices.Equal(got, []string{"default", "store2"}) {
		t.Fatalf("Databases = %v", got)
	}
	renamed := database(t, c, "store2")
	mustGet(t, renamed, "g", "1")
	infos, err := renamed.Stores()
	mustOK(t, err)
	var names []string
	for _, info := range infos {
		names = append(names, info.Name)
	}
	if !slices.Equal(names, []string{"bad", "g"}) {
		t.Fatalf("Stores = %v", names)
	}
	mustOK(t, renamed.DropStore("bad"))
	mustOK(t, c.Close())

	c = openCatalog(t, settings)
	mustGet(t, database(t, c, "store2"), "g", "1")
}

func nextEvent(t *testing.T, sub *changefeed.Subscription) changefeed.Event {
	t.Helper()
	select {
	case e, ok := <-sub.Events():
		if !ok {
			t.Fatal("subscription ended")
		}
		return e
	case <-time.After(2 * time.Second):
		t.Fatal("no event")
	}
	return changefeed.Event{}
}

func TestCatalog_renamePublishesUnderNewName(t *testing.T) {
	b := changefeed.NewBroker()
	c, err := Open(testSettings(t), WithBroker(b))
	mustOK(t, err)
	t.Cleanup(func() { _ = c.Close() })
	shop := newShop(t, c)
	createStore(t, shop, "v", StoreOptions{Engine: store.EngineHNSW})
	createStore(t, shop, "g", StoreOptions{Engine: store.EngineGraph})

	catSub := b.Subscribe(changefeed.Filter{})
	defer catSub.Close()
	oldSub := b.Subscribe(changefeed.Filter{Database: "shop"})
	defer oldSub.Close()
	newSub := b.Subscribe(changefeed.Filter{Database: "store2"})
	defer newSub.Close()

	mustOK(t, c.RenameDatabase("shop", "store2"))

	for _, sub := range []*changefeed.Subscription{oldSub, catSub} {
		e := nextEvent(t, sub)
		if e.Catalog == nil || *e.Catalog != changefeed.DatabaseRenamed || e.Database != "shop" || e.NewName != "store2" {
			t.Fatalf("event = %+v", e)
		}
	}
	select {
	case e, ok := <-oldSub.Events():
		if ok {
			t.Fatalf("shop subscription not ended: %+v", e)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("shop subscription not ended")
	}

	renamed := database(t, c, "store2")
	for _, name := range []string{"v", "g"} {
		s, err := renamed.Store(name)
		mustOK(t, err)
		rec := store.Record{ID: "1"}
		if name == "v" {
			rec = vectorRecord("1", nil)
		}
		mustOK(t, s.Insert(rec))
		e := nextEvent(t, newSub)
		if e.Database != "store2" || e.Store != name || e.Change == nil || e.Change.ID != "1" {
			t.Fatalf("%s event = %+v", name, e)
		}
	}
}

func TestCatalog_renameRacingWrites(t *testing.T) {
	settings := testSettings(t)
	c, err := Open(settings)
	mustOK(t, err)
	shop := newShop(t, c)
	g := createStore(t, shop, "g", StoreOptions{Engine: store.EngineGraph})
	v := createStore(t, shop, "v", StoreOptions{Engine: store.EngineHNSW})

	var stop atomic.Bool
	var wg sync.WaitGroup
	acked := map[string][]string{}
	var mu sync.Mutex
	write := func(name string, s store.Store) {
		defer wg.Done()
		for i := 0; !stop.Load(); i++ {
			rec := store.Record{ID: fmt.Sprint(i)}
			if name == "v" {
				rec.Vector = []float32{1, 2}
			}
			if err := s.Insert(rec); err != nil {
				if !errors.Is(err, store.ErrClosed) && !errors.Is(err, store.ErrNotFound) {
					t.Errorf("%s insert: %v", name, err)
				}
				return
			}
			mu.Lock()
			acked[name] = append(acked[name], rec.ID)
			mu.Unlock()
		}
	}
	wg.Add(2)
	go write("g", g)
	go write("v", v)
	time.Sleep(20 * time.Millisecond)
	mustOK(t, c.RenameDatabase("shop", "store2"))
	stop.Store(true)
	wg.Wait()
	mustOK(t, c.FinishRename("store2"))
	if len(acked["g"]) == 0 || len(acked["v"]) == 0 {
		t.Fatalf("no writes acknowledged: g=%d v=%d", len(acked["g"]), len(acked["v"]))
	}

	for _, id := range acked["v"] {
		mustGet(t, database(t, c, "store2"), "v", id)
	}
	mustOK(t, c.Close())
	c = openCatalog(t, settings)
	renamed := database(t, c, "store2")
	for _, id := range acked["g"] {
		mustGet(t, renamed, "g", id)
	}
}

// When the rollback cannot write the catalog, the database is unavailable
// under either name until the next Open finishes the rename.
func TestCatalog_renameRollbackSaveFails(t *testing.T) {
	settings := testSettings(t)
	root := settings.DataDirectory
	c, err := Open(settings)
	mustOK(t, err)
	mustOK(t, createStore(t, newShop(t, c), "g", StoreOptions{Engine: store.EngineGraph}).Insert(store.Record{ID: "1"}))
	t.Cleanup(func() { _ = os.Chmod(root, 0o700) })
	c.renameDir = func(string, string) error {
		mustOK(t, os.Chmod(root, 0o500)) // catalog.json can no longer be replaced
		return errors.New("boom")
	}

	if err := c.RenameDatabase("shop", "store2"); err == nil || !strings.Contains(err.Error(), "boom") {
		t.Fatalf("err = %v, want boom", err)
	}
	mustErr(t, c.DropDatabase("store2"), store.ErrInvalid)
	mustErr(t, c.RenameDatabase("store2", "x"), store.ErrInvalid)
	mustErr(t, c.FinishRename("store2"), store.ErrInvalid)
	mustErr(t, c.CreateDatabase("shop"), store.ErrExists)
	mustErr(t, c.CreateDatabase("store2"), store.ErrExists)

	mustOK(t, os.Chmod(root, 0o700))
	mustOK(t, c.Close())
	c = openCatalog(t, settings)
	mustGet(t, database(t, c, "store2"), "g", "1")
}
