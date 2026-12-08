package store

import (
	"path/filepath"
	"reflect"
	"strconv"
	"sync"
	"testing"
)

// collector records the commits reported through Config.OnCommit.
type collector struct {
	mu      sync.Mutex
	commits []Commit
}

func (c *collector) add(cm Commit) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.commits = append(c.commits, cm)
}

func (c *collector) all() []Commit {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]Commit(nil), c.commits...)
}

func (c *collector) reset() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.commits = nil
}

// openCollected opens cfg with a collector attached.
func openCollected(t *testing.T, cfg Config) (Store, *collector) {
	t.Helper()
	c := &collector{}
	cfg.OnCommit = c.add
	return openStore(t, cfg), c
}

func changeKinds(cm Commit) []ChangeKind {
	out := make([]ChangeKind, len(cm.Changes))
	for i, ch := range cm.Changes {
		out[i] = ch.Kind
	}
	return out
}

func changeIDs(cm Commit) []string {
	out := make([]string, len(cm.Changes))
	for i, ch := range cm.Changes {
		out[i] = ch.ID
	}
	return out
}

func TestOnCommit_kinds(t *testing.T) {
	for _, cfg := range engines(t) {
		t.Run(cfg.Name, func(t *testing.T) {
			s, c := openCollected(t, cfg)
			e := cfg.Engine
			steps := []struct {
				name string
				do   func() error
				kind ChangeKind
				id   string
			}{
				{"insert", func() error { return s.Insert(record(e, "1", 1, map[string]string{"k": "a"})) }, ChangeInsert, "1"},
				{"upsert new", func() error { return s.Upsert(record(e, "2", 2, nil)) }, ChangeUpsert, "2"},
				{"upsert existing", func() error { return s.Upsert(record(e, "2", 3, map[string]string{"k": "b"})) }, ChangeUpsert, "2"},
				{"update", func() error { return s.Update(record(e, "1", 4, map[string]string{"k": "c"})) }, ChangeUpdate, "1"},
				{"delete", func() error { return s.Delete("1") }, ChangeDelete, "1"},
			}
			for i, st := range steps {
				c.reset()
				mustOK(t, st.do())
				got := c.all()
				if len(got) != 1 || got[0].Batch || len(got[0].Changes) != 1 {
					t.Fatalf("%s: commits = %+v, want one single change", st.name, got)
				}
				ch := got[0].Changes[0]
				if ch.Kind != st.kind || ch.ID != st.id {
					t.Fatalf("%s: change = %+v, want kind %d id %s", st.name, ch, st.kind, st.id)
				}
				if st.kind == ChangeDelete {
					if !reflect.DeepEqual(ch.Record, Record{}) {
						t.Fatalf("%s: delete record = %+v, want zero", st.name, ch.Record)
					}
					continue
				}
				want, err := s.Get(st.id)
				mustOK(t, err)
				if ch.Record.ID != want.ID || !reflect.DeepEqual(ch.Record.Metadata, want.Metadata) {
					t.Fatalf("step %d %s: record = %+v, want %+v", i, st.name, ch.Record, want)
				}
				if !reflect.DeepEqual(ch.Record.Vector, want.Vector) {
					t.Fatalf("%s: vector = %v, want %v", st.name, ch.Record.Vector, want.Vector)
				}
			}
		})
	}
}

func TestOnCommit_graphNeighbors(t *testing.T) {
	for _, cfg := range engines(t) {
		if !isGraph(cfg.Engine) {
			continue
		}
		t.Run(cfg.Name, func(t *testing.T) {
			s, c := openCollected(t, cfg)
			mustOK(t, s.Insert(Record{ID: "a"}))
			c.reset()
			mustOK(t, s.Insert(Record{ID: "b", Edges: []Edge{{To: "a", Weight: 1}}}))
			got := c.all()
			if len(got) != 1 || !reflect.DeepEqual(changeIDs(got[0]), []string{"b", "a"}) ||
				!reflect.DeepEqual(changeKinds(got[0]), []ChangeKind{ChangeInsert, ChangeUpdate}) {
				t.Fatalf("insert b: %+v", got)
			}
			if len(got[0].Changes[1].Record.Edges) != 1 || got[0].Changes[1].Record.Edges[0].To != "b" {
				t.Fatalf("a edges = %+v, want mirror to b", got[0].Changes[1].Record.Edges)
			}

			c.reset()
			mustOK(t, s.Delete("a"))
			got = c.all()
			if len(got) != 1 || !reflect.DeepEqual(changeIDs(got[0]), []string{"a", "b"}) ||
				!reflect.DeepEqual(changeKinds(got[0]), []ChangeKind{ChangeDelete, ChangeUpdate}) {
				t.Fatalf("delete a: %+v", got)
			}
			if n := len(got[0].Changes[1].Record.Edges); n != 0 {
				t.Fatalf("b edges after delete = %d, want 0", n)
			}
		})
	}
}

func TestOnCommit_apply(t *testing.T) {
	for _, cfg := range engines(t) {
		t.Run(cfg.Name, func(t *testing.T) {
			s, c := openCollected(t, cfg)
			e := cfg.Engine
			mustOK(t, s.Insert(record(e, "4", 1, nil)))
			mustOK(t, s.Insert(record(e, "3", 1, nil)))
			c.reset()
			mustOK(t, s.Apply([]Op{
				{Kind: OpInsert, Record: record(e, "1", 1, nil)},
				{Kind: OpUpsert, Record: record(e, "2", 1, nil)},
				{Kind: OpCheck, ID: "3", Exists: true},
				{Kind: OpDelete, ID: "4"},
			}))
			got := c.all()
			if len(got) != 1 || !got[0].Batch {
				t.Fatalf("commits = %+v, want one batch", got)
			}
			byID := map[string]ChangeKind{}
			for _, ch := range got[0].Changes {
				byID[ch.ID] = ch.Kind
			}
			want := map[string]ChangeKind{"1": ChangeInsert, "2": ChangeUpsert, "4": ChangeDelete}
			if !reflect.DeepEqual(byID, want) || len(got[0].Changes) != 3 {
				t.Fatalf("changes = %+v, want %v", got[0].Changes, want)
			}
		})
	}
}

func TestOnCommit_failedWrite(t *testing.T) {
	for _, cfg := range engines(t) {
		t.Run(cfg.Name, func(t *testing.T) {
			dir := t.TempDir()
			cfg.Schema = &Schema{Fields: map[string]Field{"n": {Type: TypeInt}}}
			if cfg.Path != "" {
				cfg.Path = filepath.Join(dir, "p")
			}
			s, c := openCollected(t, cfg)
			e := cfg.Engine
			mustOK(t, s.Insert(record(e, "1", 1, map[string]string{"n": "1"})))
			c.reset()

			mustErr(t, s.Insert(record(e, "1", 1, map[string]string{"n": "1"})), ErrExists)
			if err := s.Insert(record(e, "2", 1, map[string]string{"n": "x"})); err == nil {
				t.Fatal("schema violation accepted")
			}
			err := s.Apply([]Op{
				{Kind: OpInsert, Record: record(e, "3", 1, map[string]string{"n": "1"})},
				{Kind: OpCheck, ID: "9", Exists: true},
			})
			mustErr(t, err, ErrConflict)
			if got := c.all(); len(got) != 0 {
				t.Fatalf("commits after failed writes = %+v, want none", got)
			}
		})
	}
}

func TestOnCommit_orderUnderConcurrency(t *testing.T) {
	for _, cfg := range engines(t) {
		t.Run(cfg.Name, func(t *testing.T) {
			s, c := openCollected(t, cfg)
			e := cfg.Engine
			var wg sync.WaitGroup
			for i := 0; i < 8; i++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for j := 0; j < 20; j++ {
						md := map[string]string{"w": strconv.Itoa(i) + "-" + strconv.Itoa(j)}
						if err := s.Upsert(record(e, "7", float32(i+1), md)); err != nil {
							t.Error(err)
							return
						}
					}
				}()
			}
			wg.Wait()
			got := c.all()
			if len(got) != 160 {
				t.Fatalf("commits = %d, want 160", len(got))
			}
			last := got[len(got)-1].Changes[0].Record
			want, err := s.Get("7")
			mustOK(t, err)
			if !reflect.DeepEqual(last.Metadata, want.Metadata) {
				t.Fatalf("last callback metadata = %v, stored = %v", last.Metadata, want.Metadata)
			}
		})
	}
}

func TestOnCommit_noCallOnReplay(t *testing.T) {
	path := filepath.Join(t.TempDir(), "g.journal")
	s, err := Open(Config{Engine: EngineGraph, Path: path})
	mustOK(t, err)
	mustOK(t, s.Insert(Record{ID: "a"}))
	mustOK(t, s.Insert(Record{ID: "b", Edges: []Edge{{To: "a", Weight: 1}}}))
	mustOK(t, s.Close())

	c := &collector{}
	s, err = Open(Config{Engine: EngineGraph, Path: path, OnCommit: c.add})
	mustOK(t, err)
	t.Cleanup(func() { _ = s.Close() })
	if s.Len() != 2 {
		t.Fatalf("Len = %d, want 2 replayed nodes", s.Len())
	}
	if got := c.all(); len(got) != 0 {
		t.Fatalf("replay called OnCommit %d times", len(got))
	}
	mustOK(t, s.Insert(Record{ID: "c"}))
	if got := c.all(); len(got) != 1 {
		t.Fatalf("commits after replay = %d, want 1", len(got))
	}
}

func TestOnCommit_olapSnapshotStillInvalidated(t *testing.T) {
	s, c := openCollected(t, Config{Engine: EngineGraphOLAP})
	an := s.(Analytical)
	mustOK(t, s.Insert(Record{ID: "a"}))
	first, err := an.Snapshot()
	mustOK(t, err)
	mustOK(t, s.Insert(Record{ID: "b"}))
	second, err := an.Snapshot()
	mustOK(t, err)
	if first == second {
		t.Fatal("snapshot not rebuilt after write")
	}
	if got := c.all(); len(got) != 2 {
		t.Fatalf("commits = %d, want 2", len(got))
	}
}

func TestOnCommit_removedAndReadded(t *testing.T) {
	for _, cfg := range engines(t) {
		t.Run(cfg.Name, func(t *testing.T) {
			s, c := openCollected(t, cfg)
			e := cfg.Engine
			mustOK(t, s.Insert(record(e, "1", 1, nil)))
			c.reset()
			mustOK(t, s.Apply([]Op{
				{Kind: OpDelete, ID: "1"},
				{Kind: OpInsert, Record: record(e, "1", 2, map[string]string{"k": "v"})},
			}))
			got := c.all()
			if len(got) != 1 || len(got[0].Changes) != 1 || got[0].Changes[0].Kind != ChangeInsert ||
				got[0].Changes[0].Record.Metadata["k"] != "v" {
				t.Fatalf("commits = %+v, want one Insert of 1", got)
			}
		})
	}
}
