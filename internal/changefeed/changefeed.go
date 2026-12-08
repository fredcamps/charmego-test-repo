// Package changefeed is an in-process publish/subscribe broker that carries
// committed record changes and catalog changes to watchers.
//
// Specification:
//   - Publishers report committed writes ([Broker.PublishCommit]), catalog
//     changes ([Broker.PublishCatalog]) and access changes
//     ([Broker.PublishAccess]). Each [Subscription] has a [Filter] and its own
//     queue of [QueueSize] events.
//   - Change events and StoreCreated/StoreDropped/StoreAltered go to subscribers of that
//     database whose Stores is nil or contains the store. DatabaseCreated goes
//     to catalog-feed subscribers (Filter.Database empty); DatabaseDropped and
//     DatabaseRenamed go to them and to subscribers of that database, whose
//     subscriptions then end. AccessChanged goes to catalog-feed subscribers only.
//   - Events of one database are delivered in publish order. The events of
//     one batch commit share a non-zero BatchID.
//   - Publishing never blocks. A subscriber whose queue is full is ended
//     with [Subscription.Lagged] true; other subscribers are unaffected.
//
// Concurrency: a Broker and its Subscriptions are safe for concurrent use.
// Publishers may be called while holding other locks: they only take the
// broker's short internal lock and never wait for a subscriber.
package changefeed

import (
	"sync"
	"time"

	"github.com/fredcamps/charmego/internal/store"
)

// QueueSize is the capacity of each subscription's event queue.
const QueueSize = 1024

// CatalogKind is the kind of a catalog event.
type CatalogKind int

// The kinds of catalog event.
const (
	StoreCreated CatalogKind = iota + 1
	StoreDropped
	DatabaseCreated
	DatabaseDropped
	AccessChanged
	StoreAltered
	DatabaseRenamed
)

// Event is one message to subscribers. Exactly one of Change or Catalog is set.
type Event struct {
	Database string
	Store    string // empty for database-level catalog events
	Change   *store.Change
	BatchID  uint64 // shared by the events of one Commit; 0 if not a batch
	Catalog  *CatalogKind
	User     string // AccessChanged only: the user whose access changed
	NewName  string // DatabaseRenamed only: the database's new name
	Time     time.Time
}

// Filter selects the events of a subscription.
type Filter struct {
	Database string   // "" = catalog feed: database-level catalog events and AccessChanged
	Stores   []string // nil = every store of Database
}

func (f Filter) wantsStore(name string) bool {
	if f.Stores == nil {
		return true
	}
	for _, s := range f.Stores {
		if s == name {
			return true
		}
	}
	return false
}

// Broker routes events to subscriptions.
type Broker struct {
	mu      sync.Mutex
	subs    map[*Subscription]struct{}
	batchID uint64
}

// NewBroker returns an empty broker.
func NewBroker() *Broker {
	return &Broker{subs: make(map[*Subscription]struct{})}
}

// Subscription is one subscriber's view of the broker.
type Subscription struct {
	b      *Broker
	filter Filter
	ch     chan Event
	closed bool // guarded by b.mu
	lagged bool // guarded by b.mu
}

// Subscribe registers a subscription for f.
func (b *Broker) Subscribe(f Filter) *Subscription {
	s := &Subscription{b: b, filter: f, ch: make(chan Event, QueueSize)}
	b.mu.Lock()
	b.subs[s] = struct{}{}
	b.mu.Unlock()
	return s
}

// Events returns the event channel. It is closed when the subscription ends.
func (s *Subscription) Events() <-chan Event { return s.ch }

// Lagged reports whether the subscription ended because its queue was full.
func (s *Subscription) Lagged() bool {
	s.b.mu.Lock()
	defer s.b.mu.Unlock()
	return s.lagged
}

// Close ends the subscription. It is safe to call more than once.
func (s *Subscription) Close() {
	s.b.mu.Lock()
	s.b.endLocked(s, false)
	s.b.mu.Unlock()
}

// Subscribers returns the number of live subscriptions.
func (b *Broker) Subscribers() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.subs)
}

// endLocked removes s and closes its channel. b.mu must be held.
func (b *Broker) endLocked(s *Subscription, lagged bool) {
	if s.closed {
		return
	}
	s.closed = true
	s.lagged = lagged
	delete(b.subs, s)
	close(s.ch)
}

// sendLocked enqueues e without blocking; a full queue ends s with lag.
func (b *Broker) sendLocked(s *Subscription, e Event) {
	select {
	case s.ch <- e:
	default:
		b.endLocked(s, true)
	}
}

// PublishCommit publishes one event per change of c. The events of a batch
// commit share a BatchID.
func (b *Broker) PublishCommit(database, storeName string, c store.Commit) {
	if len(c.Changes) == 0 {
		return
	}
	now := time.Now()
	b.mu.Lock()
	defer b.mu.Unlock()
	var batch uint64
	if c.Batch {
		b.batchID++
		batch = b.batchID
	}
	for sub := range b.subs {
		if sub.filter.Database != database || !sub.filter.wantsStore(storeName) {
			continue
		}
		for i := range c.Changes {
			ch := c.Changes[i]
			b.sendLocked(sub, Event{Database: database, Store: storeName, Change: &ch, BatchID: batch, Time: now})
			if sub.closed {
				break
			}
		}
	}
}

// PublishCatalog publishes a catalog event. DatabaseDropped also ends the
// subscriptions of that database after delivering the event.
func (b *Broker) PublishCatalog(database, storeName string, kind CatalogKind) {
	e := Event{Database: database, Store: storeName, Catalog: &kind, Time: time.Now()}
	b.mu.Lock()
	defer b.mu.Unlock()
	for sub := range b.subs {
		switch kind {
		case StoreCreated, StoreDropped, StoreAltered:
			if sub.filter.Database == database && sub.filter.wantsStore(storeName) {
				b.sendLocked(sub, e)
			}
		case DatabaseCreated:
			if sub.filter.Database == "" {
				b.sendLocked(sub, e)
			}
		case DatabaseDropped:
			if sub.filter.Database == "" {
				b.sendLocked(sub, e)
			} else if sub.filter.Database == database {
				b.sendLocked(sub, e)
				b.endLocked(sub, false)
			}
		}
	}
}

// PublishRename publishes that database was renamed to newName. Like
// DatabaseDropped, it ends the subscriptions of database after delivery.
func (b *Broker) PublishRename(database, newName string) {
	kind := DatabaseRenamed
	e := Event{Database: database, Catalog: &kind, NewName: newName, Time: time.Now()}
	b.mu.Lock()
	defer b.mu.Unlock()
	for sub := range b.subs {
		if sub.filter.Database == "" {
			b.sendLocked(sub, e)
		} else if sub.filter.Database == database {
			b.sendLocked(sub, e)
			b.endLocked(sub, false)
		}
	}
}

// PublishAccess tells catalog-feed subscribers that user's access changed.
func (b *Broker) PublishAccess(user string) {
	kind := AccessChanged
	e := Event{Catalog: &kind, User: user, Time: time.Now()}
	b.mu.Lock()
	defer b.mu.Unlock()
	for sub := range b.subs {
		if sub.filter.Database == "" {
			b.sendLocked(sub, e)
		}
	}
}
