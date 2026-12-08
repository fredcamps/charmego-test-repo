package graph

import (
	"bytes"
	"errors"
	"os"
	"slices"
	"testing"
)

// hookRecorder collects the reports of a commit hook.
type hookRecorder struct {
	calls []Committed[city]
	// seen holds, per call, the keys and relation targets read inside the hook.
	changedKeys [][]string
}

func installHook(g *Graph[city]) *hookRecorder {
	r := &hookRecorder{}
	g.SetCommitHook(func(c Committed[city]) {
		var keys []string
		for _, n := range c.Changed {
			// Read accessors must not deadlock under the graph write lock.
			keys = append(keys, n.Key())
			_ = n.Directed()
			_ = n.Metadata()
			_ = n.Relations()
		}
		r.calls = append(r.calls, c)
		r.changedKeys = append(r.changedKeys, keys)
	})
	return r
}

func hasRelationTo(n *GraphNode[city], key string) bool {
	for _, e := range n.Relations() {
		if e.Target.Key() == key {
			return true
		}
	}
	return false
}

func TestCommitHook_addReportsMirroredNeighbor(t *testing.T) {
	g := New[city]()
	a, _ := g.Add("a", city{"A", 1}, false)
	h := installHook(g)

	if _, err := g.Add("b", city{"B", 2}, false, rel(a, 1)); err != nil {
		t.Fatal(err)
	}
	if len(h.calls) != 1 {
		t.Fatalf("calls = %d, want 1", len(h.calls))
	}
	if want := []string{"b", "a"}; !slices.Equal(h.changedKeys[0], want) {
		t.Errorf("Changed = %v, want %v", h.changedKeys[0], want)
	}
	if len(h.calls[0].Removed) != 0 {
		t.Errorf("Removed = %v, want none", h.calls[0].Removed)
	}
}

func TestCommitHook_directedAddReportsOnlySource(t *testing.T) {
	g := New[city]()
	a, _ := g.Add("a", city{"A", 1}, false)
	h := installHook(g)

	if _, err := g.Add("b", city{"B", 2}, true, rel(a, 1)); err != nil {
		t.Fatal(err)
	}
	if want := []string{"b"}; !slices.Equal(h.changedKeys[0], want) {
		t.Errorf("Changed = %v, want %v", h.changedKeys[0], want)
	}
}

func TestCommitHook_removeReportsReferrers(t *testing.T) {
	g := New[city]()
	x, _ := g.Add("x", city{"X", 0}, false)
	if _, err := g.Add("c", city{}, true, rel(x, 1)); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Add("d", city{}, true, rel(x, 2)); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Add("e", city{}, false, rel(x, 3)); err != nil {
		t.Fatal(err)
	}
	h := installHook(g)

	if err := g.Remove("x"); err != nil {
		t.Fatal(err)
	}
	c := h.calls[0]
	if want := []string{"x"}; !slices.Equal(c.Removed, want) {
		t.Errorf("Removed = %v, want %v", c.Removed, want)
	}
	got := slices.Clone(h.changedKeys[0])
	slices.Sort(got)
	if want := []string{"c", "d", "e"}; !slices.Equal(got, want) {
		t.Fatalf("Changed = %v, want %v", got, want)
	}
	for _, n := range c.Changed {
		if hasRelationTo(n, "x") {
			t.Errorf("%s still has a relation to x", n.Key())
		}
	}
}

func TestCommitHook_removeKeepsUnrelatedDirectedTargetOut(t *testing.T) {
	g := New[city]()
	t1, _ := g.Add("t", city{}, true)
	if _, err := g.Add("s", city{}, true, rel(t1, 1)); err != nil {
		t.Fatal(err)
	}
	h := installHook(g)
	if err := g.Remove("s"); err != nil {
		t.Fatal(err)
	}
	if len(h.changedKeys[0]) != 0 || !slices.Equal(h.calls[0].Removed, []string{"s"}) {
		t.Errorf("got Changed %v Removed %v", h.changedKeys[0], h.calls[0].Removed)
	}
}

func TestCommitHook_updateReportsNodeAndNeighbors(t *testing.T) {
	g := New[city]()
	a, _ := g.Add("a", city{}, false)
	b, _ := g.Add("b", city{}, false, rel(a, 1))
	h := installHook(g)

	if _, err := g.Update("b", city{"B2", 9}, false); err != nil {
		t.Fatal(err)
	}
	_ = b
	if want := []string{"b", "a"}; !slices.Equal(h.changedKeys[0], want) {
		t.Errorf("Changed = %v, want %v", h.changedKeys[0], want)
	}
}

func TestCommitHook_rollbackAndFailure(t *testing.T) {
	j := &memJournal[city]{}
	g := New(WithJournal[city](j))
	h := installHook(g)

	boom := errors.New("boom")
	err := g.Transaction(func(tx *Tx[city]) error {
		if _, err := tx.Add("a", city{}, false); err != nil {
			return err
		}
		return boom
	})
	if !errors.Is(err, boom) {
		t.Fatalf("err = %v", err)
	}
	j.setFail(errors.New("disk full"))
	if _, err := g.Add("b", city{}, false); err == nil {
		t.Fatal("expected journal failure")
	}
	if len(h.calls) != 0 {
		t.Errorf("hook called %d times, want 0", len(h.calls))
	}
	// A transaction without operations does not call the hook either.
	j.setFail(nil)
	if err := g.Transaction(func(tx *Tx[city]) error { return nil }); err != nil {
		t.Fatal(err)
	}
	if len(h.calls) != 0 {
		t.Errorf("empty transaction called hook")
	}
}

func TestCommitHook_createThenRemove(t *testing.T) {
	g := New[city]()
	h := installHook(g)
	err := g.Transaction(func(tx *Tx[city]) error {
		if _, err := tx.Add("a", city{}, false); err != nil {
			return err
		}
		return tx.Remove("a")
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(h.calls) != 1 {
		t.Fatalf("calls = %d, want 1", len(h.calls))
	}
	if len(h.calls[0].Changed) != 0 || len(h.calls[0].Removed) != 0 {
		t.Errorf("got %+v, want empty", h.calls[0])
	}
}

func TestCommitHook_notDuringReplay(t *testing.T) {
	var buf bytes.Buffer

	jr := &memJournal[city]{}
	src := New(WithJournal[city](jr))
	a, _ := src.Add("a", city{"A", 1}, false)
	if _, err := src.Add("b", city{"B", 2}, false, rel(a, 1)); err != nil {
		t.Fatal(err)
	}
	if err := src.Remove("a"); err != nil {
		t.Fatal(err)
	}
	// Encode the records through a real file journal for Replay.
	path := t.TempDir() + "/j"
	fj, err := OpenFileJournal[city](path)
	if err != nil {
		t.Fatal(err)
	}
	for _, rec := range jr.records {
		if err := fj.Append(rec); err != nil {
			t.Fatal(err)
		}
	}
	_ = fj.Close()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	buf.Write(data)

	dst := New[city]()
	h := installHook(dst) // set before replay: replay must stay silent
	if err := Replay(&buf, dst); err != nil {
		t.Fatal(err)
	}
	if len(h.calls) != 0 {
		t.Errorf("hook called %d times during replay, want 0", len(h.calls))
	}
	if _, err := dst.Add("z", city{}, false); err != nil {
		t.Fatal(err)
	}
	if len(h.calls) != 1 {
		t.Errorf("hook calls after replay = %d, want 1", len(h.calls))
	}
}
