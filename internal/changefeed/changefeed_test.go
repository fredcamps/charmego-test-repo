package changefeed

import (
	"sync"
	"testing"
	"time"

	"github.com/fredcamps/charmego/internal/store"
)

func commit(ids ...string) store.Commit {
	c := store.Commit{}
	for _, id := range ids {
		c.Changes = append(c.Changes, store.Change{Kind: store.ChangeInsert, ID: id})
	}
	return c
}

func recv(t *testing.T, s *Subscription) Event {
	t.Helper()
	select {
	case e, ok := <-s.Events():
		if !ok {
			t.Fatal("channel closed")
		}
		return e
	case <-time.After(2 * time.Second):
		t.Fatal("timeout waiting for event")
	}
	return Event{}
}

func none(t *testing.T, s *Subscription) {
	t.Helper()
	select {
	case e, ok := <-s.Events():
		if ok {
			t.Fatalf("unexpected event %+v", e)
		}
	case <-time.After(50 * time.Millisecond):
	}
}

func TestBroker_routesByDatabaseAndStore(t *testing.T) {
	b := NewBroker()
	all := b.Subscribe(Filter{Database: "d1"})
	onlyA := b.Subscribe(Filter{Database: "d1", Stores: []string{"a"}})
	other := b.Subscribe(Filter{Database: "d2"})

	b.PublishCommit("d1", "a", commit("x"))
	b.PublishCommit("d1", "b", commit("y"))
	b.PublishCatalog("d1", "c", StoreCreated)

	if e := recv(t, all); e.Store != "a" || e.Change == nil || e.Change.ID != "x" || e.BatchID != 0 || e.Time.IsZero() {
		t.Fatalf("bad event %+v", e)
	}
	if e := recv(t, all); e.Store != "b" {
		t.Fatalf("bad event %+v", e)
	}
	if e := recv(t, all); e.Catalog == nil || *e.Catalog != StoreCreated || e.Store != "c" || e.Database != "d1" {
		t.Fatalf("bad event %+v", e)
	}
	if e := recv(t, onlyA); e.Store != "a" {
		t.Fatalf("bad event %+v", e)
	}
	none(t, onlyA)
	none(t, other)
}

func TestBroker_batchSharesID(t *testing.T) {
	b := NewBroker()
	s := b.Subscribe(Filter{Database: "d"})
	c := commit("1", "2", "3")
	c.Batch = true
	b.PublishCommit("d", "s", c)
	b.PublishCommit("d", "s", c)
	var ids []uint64
	for i := 0; i < 6; i++ {
		ids = append(ids, recv(t, s).BatchID)
	}
	if ids[0] == 0 || ids[0] != ids[1] || ids[1] != ids[2] {
		t.Fatalf("first batch ids %v", ids)
	}
	if ids[3] == 0 || ids[3] != ids[4] || ids[4] != ids[5] || ids[3] == ids[0] {
		t.Fatalf("second batch ids %v", ids)
	}
}

func TestBroker_overflowEndsOnlySlowSubscriber(t *testing.T) {
	b := NewBroker()
	slow := b.Subscribe(Filter{Database: "d"})
	fast := b.Subscribe(Filter{Database: "d"})
	var got int
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for range fast.Events() {
			got++
			if got == 2000 {
				return
			}
		}
	}()
	start := time.Now()
	for i := 0; i < 2000; i++ {
		b.PublishCommit("d", "s", commit("k"))
		if i%100 == 0 {
			time.Sleep(time.Millisecond) // let the fast reader keep up
		}
	}
	if d := time.Since(start); d > time.Second {
		t.Fatalf("publishing took %v", d)
	}
	wg.Wait()
	if got != 2000 {
		t.Fatalf("fast got %d", got)
	}
	n := 0
	for range slow.Events() {
		n++
	}
	if n != QueueSize || !slow.Lagged() {
		t.Fatalf("slow n=%d lagged=%v", n, slow.Lagged())
	}
	if fast.Lagged() {
		t.Fatal("fast lagged")
	}
	if b.Subscribers() != 1 {
		t.Fatalf("subscribers %d", b.Subscribers())
	}
}

func TestBroker_databaseDroppedEndsSubscriptions(t *testing.T) {
	b := NewBroker()
	s := b.Subscribe(Filter{Database: "d"})
	o := b.Subscribe(Filter{Database: "e"})
	b.PublishCatalog("d", "", DatabaseDropped)
	b.PublishCommit("d", "s", commit("late"))
	if e := recv(t, s); e.Catalog == nil || *e.Catalog != DatabaseDropped {
		t.Fatalf("bad event %+v", e)
	}
	if _, ok := <-s.Events(); ok {
		t.Fatal("expected closed channel")
	}
	if s.Lagged() {
		t.Fatal("drop is not lag")
	}
	none(t, o)
	if b.Subscribers() != 1 {
		t.Fatalf("subscribers %d", b.Subscribers())
	}
}

func TestBroker_catalogFeed(t *testing.T) {
	b := NewBroker()
	f := b.Subscribe(Filter{})
	d := b.Subscribe(Filter{Database: "d"})
	b.PublishCommit("d", "s", commit("x"))
	b.PublishCatalog("d", "s", StoreCreated)
	b.PublishCatalog("d", "", DatabaseCreated)
	b.PublishAccess("alice")
	if e := recv(t, f); *e.Catalog != DatabaseCreated || e.Database != "d" {
		t.Fatalf("bad event %+v", e)
	}
	if e := recv(t, f); *e.Catalog != AccessChanged || e.User != "alice" {
		t.Fatalf("bad event %+v", e)
	}
	none(t, f)
	recv(t, d)
	recv(t, d)
	none(t, d) // no DatabaseCreated or AccessChanged
}

func TestBroker_closeIsIdempotent(t *testing.T) {
	b := NewBroker()
	s := b.Subscribe(Filter{Database: "d"})
	s.Close()
	s.Close()
	if _, ok := <-s.Events(); ok {
		t.Fatal("expected closed")
	}
	if s.Lagged() || b.Subscribers() != 0 {
		t.Fatal("bad state")
	}
	b.PublishCommit("d", "s", commit("x")) // must not panic
}

func TestPublishCatalog_storeAlteredRouting(t *testing.T) {
	b := NewBroker()
	onStore := b.Subscribe(Filter{Database: "d1", Stores: []string{"a"}})
	otherStore := b.Subscribe(Filter{Database: "d1", Stores: []string{"b"}})
	catalog := b.Subscribe(Filter{})
	otherDB := b.Subscribe(Filter{Database: "d2"})

	b.PublishCatalog("d1", "a", StoreAltered)

	if e := recv(t, onStore); e.Catalog == nil || *e.Catalog != StoreAltered || e.Store != "a" || e.Database != "d1" {
		t.Fatalf("bad event %+v", e)
	}
	none(t, otherStore)
	none(t, catalog)
	none(t, otherDB)
}

func TestBroker_databaseRenamed(t *testing.T) {
	b := NewBroker()
	catalog := b.Subscribe(Filter{})
	shop := b.Subscribe(Filter{Database: "shop"})
	other := b.Subscribe(Filter{Database: "other"})

	b.PublishRename("shop", "store2")

	for _, s := range []*Subscription{catalog, shop} {
		e := recv(t, s)
		if e.Catalog == nil || *e.Catalog != DatabaseRenamed || e.Database != "shop" || e.NewName != "store2" || e.Store != "" {
			t.Fatalf("bad event %+v", e)
		}
	}
	if _, ok := <-shop.Events(); ok {
		t.Fatal("expected shop subscription closed")
	}
	if shop.Lagged() {
		t.Fatal("rename is not lag")
	}
	none(t, other)
	select {
	case _, ok := <-other.Events():
		if !ok {
			t.Fatal("other subscription ended")
		}
	default:
	}
}
