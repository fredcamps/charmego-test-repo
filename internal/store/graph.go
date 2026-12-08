package store

import (
	"errors"
	"fmt"
	"iter"
	"maps"
	"os"
	"path/filepath"
	"sync"

	"github.com/fredcamps/charmego/internal/graph"
)

// graphMetadata is the node metadata type of the graph engine.
type graphMetadata = map[string]string

// graphStore is the [EngineGraph] implementation of [Store].
//
// Concurrency: mu guards closed; operations hold it for reading so Close
// waits for them.
type graphStore struct {
	mu      sync.RWMutex
	graph   *graph.Graph[graphMetadata]
	journal *graph.FileJournal[graphMetadata]
	closed  bool

	onCommit func(Commit)
	// pending names the records the open transaction writes, for the commit
	// hook. It is only touched with the graph's write lock held: set inside
	// the transaction function, consumed and cleared by the hook.
	pending pendingWrite
}

// pendingWrite is what the open transaction of a graphStore asked to write.
type pendingWrite struct {
	kinds map[string]ChangeKind
	batch bool
}

var _ Store = (*graphStore)(nil)

// openGraph returns an in-memory graph store, journaled to path when path is
// not empty and rebuilt from the journal's committed records. The journal's
// directory is created if missing.
//
// Errors:
//   - Any error opening or replaying the journal.
func openGraph(path string, onCommit func(Commit)) (*graphStore, error) {
	if path == "" {
		s := &graphStore{graph: graph.New[graphMetadata](), onCommit: onCommit}
		s.installHook()
		return s, nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, fmt.Errorf("store: create journal directory: %w", err)
	}
	journal, err := graph.OpenFileJournal[graphMetadata](path)
	if err != nil {
		return nil, err
	}
	g := graph.New(graph.WithJournal[graphMetadata](journal))
	if err := journal.Replay(g); err != nil {
		return nil, errors.Join(err, g.Close(), journal.Close())
	}
	s := &graphStore{graph: g, journal: journal, onCommit: onCommit}
	s.installHook() // after replay, so replayed commits are not reported
	return s, nil
}

// installHook makes the graph report its commits to s.onCommit.
func (s *graphStore) installHook() {
	if s.onCommit != nil {
		s.graph.SetCommitHook(s.commitHook)
	}
}

// commitHook converts a graph commit to a [Commit]. It runs inside the
// graph's Commit, with its write lock held.
//
// A removed key comes out as ChangeDelete unless the same commit changed it
// (removed and re-added), in which case the node exists and is reported as
// changed. A changed node gets the kind of the operation that named it, or
// ChangeUpdate for a neighbor.
func (s *graphStore) commitHook(c graph.Committed[graphMetadata]) {
	p := s.pending
	s.pending = pendingWrite{}

	changed := make(map[string]bool, len(c.Changed))
	for _, node := range c.Changed {
		changed[node.Key()] = true
	}
	changes := make([]Change, 0, len(c.Removed)+len(c.Changed))
	for _, key := range c.Removed {
		if !changed[key] {
			changes = append(changes, Change{Kind: ChangeDelete, ID: key})
		}
	}
	for _, node := range c.Changed {
		kind := p.kinds[node.Key()]
		if kind == 0 || kind == ChangeDelete {
			kind = ChangeUpdate
		}
		changes = append(changes, Change{Kind: kind, ID: node.Key(), Record: nodeRecord(node)})
	}
	if len(changes) > 0 {
		s.onCommit(Commit{Changes: changes, Batch: p.batch})
	}
}

func (s *graphStore) Engine() Engine { return EngineGraph }

// Insert adds rec as a node. Every edge target must exist.
func (s *graphStore) Insert(rec Record) error {
	return s.write(rec, ChangeInsert, func(tx *graph.Tx[graphMetadata], exists bool, relations []map[string]any) error {
		if exists {
			return fmt.Errorf("%w: %s", ErrExists, rec.ID)
		}
		_, err := tx.Add(rec.ID, maps.Clone(rec.Metadata), rec.Directed, relations...)
		return err
	})
}

// Upsert adds rec as a node, or replaces the node with its ID.
func (s *graphStore) Upsert(rec Record) error {
	return s.write(rec, ChangeUpsert, func(tx *graph.Tx[graphMetadata], exists bool, relations []map[string]any) error {
		var err error
		if exists {
			_, err = tx.Update(rec.ID, maps.Clone(rec.Metadata), rec.Directed, relations...)
		} else {
			_, err = tx.Add(rec.ID, maps.Clone(rec.Metadata), rec.Directed, relations...)
		}
		return err
	})
}

// Update replaces the metadata, direction and edges of the node with rec's ID.
func (s *graphStore) Update(rec Record) error {
	return s.write(rec, ChangeUpdate, func(tx *graph.Tx[graphMetadata], exists bool, relations []map[string]any) error {
		if !exists {
			return fmt.Errorf("%w: %s", ErrNotFound, rec.ID)
		}
		_, err := tx.Update(rec.ID, maps.Clone(rec.Metadata), rec.Directed, relations...)
		return err
	})
}

// write validates rec and runs op in one transaction with rec's edges
// resolved to graph relations.
func (s *graphStore) write(rec Record, kind ChangeKind, op func(tx *graph.Tx[graphMetadata], exists bool, relations []map[string]any) error) error {
	if rec.ID == "" {
		return fmt.Errorf("%w: empty record ID", ErrInvalid)
	}
	if len(rec.Vector) > 0 {
		return fmt.Errorf("%w: graph engine does not store vectors", ErrUnsupported)
	}

	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed {
		return ErrClosed
	}
	err := s.graph.Transaction(func(tx *graph.Tx[graphMetadata]) error {
		s.pending = pendingWrite{kinds: map[string]ChangeKind{rec.ID: kind}}
		relations, err := resolveEdges(tx, rec.Edges)
		if err != nil {
			return err
		}
		_, findErr := tx.FindByKey(rec.ID)
		return op(tx, findErr == nil, relations)
	})
	return graphError(err)
}

// resolveEdges converts edges to the relation maps of package graph.
//
// Errors:
//   - [ErrInvalid] if an edge target does not exist.
func resolveEdges(tx *graph.Tx[graphMetadata], edges []Edge) ([]map[string]any, error) {
	relations := make([]map[string]any, 0, len(edges))
	for _, e := range edges {
		target, err := tx.FindByKey(e.To)
		if err != nil {
			return nil, fmt.Errorf("%w: edge target %q does not exist", ErrInvalid, e.To)
		}
		relations = append(relations, map[string]any{"Node": target, "Weight": e.Weight})
	}
	return relations, nil
}

// Delete removes the node with id and every relation to or from it.
func (s *graphStore) Delete(id string) error {
	return s.transact(func(tx *graph.Tx[graphMetadata]) error {
		s.pending = pendingWrite{kinds: map[string]ChangeKind{id: ChangeDelete}}
		return tx.Remove(id)
	})
}

// Get returns the node with id as a record.
func (s *graphStore) Get(id string) (Record, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed {
		return Record{}, ErrClosed
	}
	node, err := s.graph.FindByKey(id)
	if err != nil {
		return Record{}, graphError(err)
	}
	return nodeRecord(node), nil
}

// List returns up to limit records with ID greater than after, in string
// order.
func (s *graphStore) List(after string, limit int) ([]Record, error) {
	if err := checkListLimit(limit); err != nil {
		return nil, err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed {
		return nil, ErrClosed
	}
	keys := func() (iter.Seq[string], error) {
		return func(yield func(string) bool) {
			for _, node := range s.graph.Nodes() {
				if !yield(node.Key()) {
					return
				}
			}
		}, nil
	}
	return listRecords(keys, after, after != "", limit, func(id string) (Record, error) {
		node, err := s.graph.FindByKey(id)
		if err != nil {
			return Record{}, graphError(err)
		}
		return nodeRecord(node), nil
	})
}

// Search returns, in insertion order, up to q.K nodes whose metadata contains
// q.Text, ignoring case.
func (s *graphStore) Search(q Query) ([]Hit, error) {
	if len(q.Vector) > 0 {
		return nil, fmt.Errorf("%w: graph engine does not search vectors", ErrUnsupported)
	}

	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed {
		return nil, ErrClosed
	}
	nodes, err := s.graph.FindByMetaData(q.Text)
	var notFound *graph.NotFoundError
	if errors.As(err, &notFound) {
		return []Hit{}, nil
	}
	if q.K > 0 && len(nodes) > q.K {
		nodes = nodes[:q.K]
	}
	hits := make([]Hit, len(nodes))
	for i, node := range nodes {
		hits[i] = Hit{Record: nodeRecord(node)}
	}
	return hits, nil
}

func (s *graphStore) Len() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.graph.Len()
}

// Close discards the in-memory graph and closes its journal. Closing twice is
// a no-op.
func (s *graphStore) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	err := s.graph.Close()
	if s.journal != nil {
		err = errors.Join(err, s.journal.Close())
	}
	return err
}

// scanRecords calls fn with every node as a record, in insertion order.
func (s *graphStore) scanRecords(fn func(Record) error) error {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed {
		return ErrClosed
	}
	for _, node := range s.graph.Nodes() {
		if err := fn(nodeRecord(node)); err != nil {
			return err
		}
	}
	return nil
}

// nodeRecord returns a copy of node as a record.
func nodeRecord(node *graph.GraphNode[graphMetadata]) Record {
	rec := Record{
		ID:       node.Key(),
		Metadata: maps.Clone(node.Metadata()),
		Directed: node.Directed(),
	}
	for _, e := range node.Relations() {
		rec.Edges = append(rec.Edges, Edge{To: e.Target.Key(), Weight: e.Weight})
	}
	return rec
}

// graphError maps the errors of package graph to store sentinels.
func graphError(err error) error {
	var notFound *graph.NotFoundError
	switch {
	case errors.As(err, &notFound):
		return wrap(ErrNotFound, err)
	case errors.Is(err, graph.ErrIntegrity):
		return wrap(ErrInvalid, err)
	default:
		return err
	}
}
