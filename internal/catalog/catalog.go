// Package catalog manages multiple named databases, each a namespace of
// stores with their own engine, schema and vector shape.
//
// Specification:
//   - A [Catalog] owns a data directory. catalog.json lists every database
//     and store; it is the source of truth and is replaced atomically on
//     every change, so a crash leaves either the old or the new catalog.
//   - Each store keeps all its files in databases/<database>/<store>/, so
//     dropping a store or a database removes one directory.
//   - Files under databases/ that catalog.json does not list are leftovers of
//     a drop interrupted by a crash; [Open] deletes them.
//   - Renaming a database saves catalog.json with the entry under the new
//     name and a marker naming the old one, then renames its directory. A
//     crash between the two leaves the marker and the old directory; [Open]
//     finishes the rename by renaming the directory.
//   - The marker stays until [Catalog.FinishRename] clears it, so the server
//     can finish moving grants after a crash. While it stays, the old name
//     cannot be reused and the renamed database cannot be renamed again.
//   - Names of databases and stores follow [config.ValidateName]. Store
//     names are unique within a database; the same store name may exist in
//     any number of databases, fully isolated from each other.
//   - The default database (config default_database) always exists: Open
//     creates it, and it cannot be dropped. At most config max_databases
//     databases exist.
//   - A store's engine, schema, vector dimension and metric are fixed when it
//     is created and recorded in the catalog, so later changes to the global
//     settings never break existing stores.
//
// Errors match the sentinels of package store through [errors.Is]:
// [store.ErrNotFound], [store.ErrExists], [store.ErrInvalid] and
// [store.ErrClosed].
//
// Concurrency: a Catalog and its Databases are safe for concurrent use.
// Creating and dropping are serialized; reads and store operations run in
// parallel.
package catalog

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"

	"github.com/fredcamps/charmego/internal/changefeed"
	"github.com/fredcamps/charmego/internal/config"
	"github.com/fredcamps/charmego/internal/fsutil"
	"github.com/fredcamps/charmego/internal/store"
	"github.com/fredcamps/charmego/internal/vector/distance"
)

const (
	catalogFile    = "catalog.json"
	databasesDir   = "databases"
	catalogVersion = 1
)

// manifest is the content of catalog.json.
type manifest struct {
	Version   int                       `json:"version"`
	Databases map[string]*databaseEntry `json:"databases"`
}

type databaseEntry struct {
	Stores map[string]*storeEntry `json:"stores"`
	// RenamedFrom is the marker of an unfinished rename: the database's
	// previous name, set until [Catalog.FinishRename].
	RenamedFrom string `json:"renamed_from,omitempty"`
}

type storeEntry struct {
	Engine          store.Engine  `json:"engine"`
	VectorDimension int           `json:"vector_dimension,omitempty"`
	VectorMetric    string        `json:"vector_metric,omitempty"`
	Schema          *store.Schema `json:"schema,omitempty"`
}

// StoreOptions configures a new store. Zero values take the settings'
// defaults.
type StoreOptions struct {
	// Engine defaults to default_engine.
	Engine store.Engine
	// Schema constrains the store's records; nil means none.
	Schema *store.Schema
	// VectorDimension and VectorMetric override vector_dimension and
	// vector_metric for a vector store. Must be zero for graph stores.
	VectorDimension int
	VectorMetric    distance.Metric
}

// StoreInfo describes a store.
type StoreInfo struct {
	Name            string
	Engine          store.Engine
	VectorDimension int             // zero for graph stores
	VectorMetric    distance.Metric // zero for graph stores
	Schema          *store.Schema   // nil if none
}

// Option configures [Open].
type Option func(*Catalog)

// WithBroker makes the catalog publish every committed store change and
// every successful create or drop of a store or database to b.
func WithBroker(b *changefeed.Broker) Option { return func(c *Catalog) { c.broker = b } }

// Catalog is an open set of databases.
type Catalog struct {
	mu        sync.RWMutex
	settings  config.Settings
	manifest  manifest
	databases map[string]*Database
	closed    bool
	broker    *changefeed.Broker // nil publishes nothing

	renameDir func(oldpath, newpath string) error // os.Rename; tests replace it

	beforeAlterCommit func() // test hook: runs in AlterStoreSchema's commit, before it locks
}

// nameRef holds the current name of a database. Store commit callbacks read
// it when they publish, so a store kept open across a rename publishes under
// the new name.
type nameRef struct{ p atomic.Pointer[string] }

func newNameRef(name string) *nameRef {
	r := &nameRef{}
	r.set(name)
	return r
}

func (r *nameRef) load() string    { return *r.p.Load() }
func (r *nameRef) set(name string) { r.p.Store(&name) }

// Database is a named namespace of stores.
//
// A Database obtained before [Catalog.DropDatabase] reports
// [store.ErrNotFound] afterwards, and its stores report [store.ErrClosed].
// A Database obtained before [Catalog.RenameDatabase] reports
// [store.ErrNotFound] afterwards; its stores with files report
// [store.ErrClosed], and its memory-only stores keep working, now as stores
// of the renamed database.
type Database struct {
	name      string
	ref       *nameRef // current name, shared with the Database after a rename
	catalog   *Catalog
	stores    map[string]store.Store // guarded by catalog.mu
	dropped   bool                   // guarded by catalog.mu
	renamedTo string                 // guarded by catalog.mu
}

func (c *Catalog) newDatabase(name string, ref *nameRef) *Database {
	return &Database{name: name, ref: ref, catalog: c, stores: make(map[string]store.Store)}
}

// Open opens the catalog in settings.DataDirectory, creating it on first use,
// and opens every store it lists.
//
// Postconditions:
//   - The default database exists.
//   - Leftover files of interrupted drops and catalog writes are removed.
//   - The directory of every database with a rename marker has its new name;
//     the markers stay (see [Catalog.PendingRenames]).
//
// Errors:
//   - [store.ErrInvalid] for invalid settings, a damaged catalog.json, a
//     databases/ directory with data but no catalog.json (refusing to treat
//     that data as leftovers), or an unfinished rename whose old and new
//     directories both exist.
//   - The error of any store that fails to open, naming it; stores opened
//     before it are closed.
//   - Any I/O error.
func Open(settings config.Settings, opts ...Option) (*Catalog, error) {
	if err := settings.Validate(); err != nil {
		return nil, wrapInvalid(err)
	}
	c := &Catalog{settings: settings, databases: make(map[string]*Database), renameDir: os.Rename}
	for _, opt := range opts {
		opt(c)
	}
	if err := os.MkdirAll(c.path(databasesDir), 0o700); err != nil {
		return nil, fmt.Errorf("catalog: create data directory: %w", err)
	}
	fsutil.RemoveTemp(c.path(catalogFile))
	if err := c.load(); err != nil {
		return nil, err
	}
	if err := c.finishRenameDirs(); err != nil {
		return nil, err
	}
	if err := c.removeLeftovers(); err != nil {
		return nil, err
	}

	if _, ok := c.manifest.Databases[settings.DefaultDatabase]; !ok {
		c.manifest.Databases[settings.DefaultDatabase] = &databaseEntry{Stores: map[string]*storeEntry{}}
		if err := c.save(); err != nil {
			return nil, err
		}
	}
	for _, dbName := range slices.Sorted(maps.Keys(c.manifest.Databases)) {
		db := c.newDatabase(dbName, newNameRef(dbName))
		c.databases[dbName] = db
		for _, storeName := range slices.Sorted(maps.Keys(c.manifest.Databases[dbName].Stores)) {
			s, err := c.openStore(db.ref, storeName, c.manifest.Databases[dbName].Stores[storeName])
			if err != nil {
				return nil, errors.Join(fmt.Errorf("catalog: open store %s/%s: %w", dbName, storeName, err), c.closeAll())
			}
			db.stores[storeName] = s
		}
	}
	return c, nil
}

// publish reports a saved catalog change; the caller holds c.mu (a read lock
// is enough).
func (c *Catalog) publish(db, storeName string, kind changefeed.CatalogKind) {
	if c.broker != nil {
		c.broker.PublishCatalog(db, storeName, kind)
	}
}

func (c *Catalog) path(elem ...string) string {
	return filepath.Join(append([]string{c.settings.DataDirectory}, elem...)...)
}

func (c *Catalog) storeDir(db, name string) string { return c.path(databasesDir, db, name) }

// load reads catalog.json into c.manifest; a missing file yields an empty
// manifest when databases/ is empty too.
func (c *Catalog) load() error {
	data, err := os.ReadFile(c.path(catalogFile))
	if errors.Is(err, os.ErrNotExist) {
		entries, err := os.ReadDir(c.path(databasesDir))
		if err != nil {
			return fmt.Errorf("catalog: read data directory: %w", err)
		}
		if len(entries) > 0 {
			return fmt.Errorf("%w: %s holds data but %s is missing; restore the catalog file instead of starting empty",
				store.ErrInvalid, c.path(databasesDir), c.path(catalogFile))
		}
		c.manifest = manifest{Version: catalogVersion, Databases: map[string]*databaseEntry{}}
		return nil
	}
	if err != nil {
		return fmt.Errorf("catalog: read catalog: %w", err)
	}

	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&c.manifest); err != nil {
		return fmt.Errorf("%w: catalog %s: %w", store.ErrInvalid, c.path(catalogFile), err)
	}
	if c.manifest.Version != catalogVersion {
		return fmt.Errorf("%w: catalog version %d is not supported (want %d)", store.ErrInvalid, c.manifest.Version, catalogVersion)
	}
	if c.manifest.Databases == nil {
		c.manifest.Databases = map[string]*databaseEntry{}
	}
	for dbName, db := range c.manifest.Databases {
		if err := config.ValidateName("database", dbName); err != nil {
			return wrapInvalid(err)
		}
		if db == nil {
			c.manifest.Databases[dbName] = &databaseEntry{Stores: map[string]*storeEntry{}}
			continue
		}
		if db.RenamedFrom != "" {
			if err := config.ValidateName("database", db.RenamedFrom); err != nil {
				return wrapInvalid(err)
			}
			if _, listed := c.manifest.Databases[db.RenamedFrom]; listed {
				return fmt.Errorf("%w: catalog database %q is renamed from %q, which is also listed",
					store.ErrInvalid, dbName, db.RenamedFrom)
			}
		}
		if db.Stores == nil {
			db.Stores = map[string]*storeEntry{}
			continue
		}
		for storeName, entry := range db.Stores {
			if err := config.ValidateName("store", storeName); err != nil {
				return wrapInvalid(err)
			}
			if entry == nil {
				return fmt.Errorf("%w: catalog store %s/%s has no entry", store.ErrInvalid, dbName, storeName)
			}
		}
	}
	return nil
}

// save writes c.manifest to catalog.json atomically.
func (c *Catalog) save() error {
	data, err := json.MarshalIndent(c.manifest, "", "  ")
	if err != nil {
		return fmt.Errorf("catalog: encode catalog: %w", err)
	}
	if err := fsutil.WriteFileAtomic(c.path(catalogFile), append(data, '\n')); err != nil {
		return fmt.Errorf("catalog: write catalog: %w", err)
	}
	return nil
}

// finishRenameDirs renames the directory of every database whose rename was
// interrupted after catalog.json was saved.
func (c *Catalog) finishRenameDirs() error {
	for _, newName := range slices.Sorted(maps.Keys(c.manifest.Databases)) {
		oldName := c.manifest.Databases[newName].RenamedFrom
		if oldName == "" {
			continue
		}
		oldDir, newDir := c.path(databasesDir, oldName), c.path(databasesDir, newName)
		oldExists, err := dirExists(oldDir)
		if err != nil {
			return err
		}
		newExists, err := dirExists(newDir)
		if err != nil {
			return err
		}
		switch {
		case oldExists && newExists:
			return fmt.Errorf("%w: both %s and %s exist for the rename of %q to %q",
				store.ErrInvalid, oldDir, newDir, oldName, newName)
		case oldExists:
			if err := c.renameDir(oldDir, newDir); err != nil {
				return fmt.Errorf("catalog: finish rename of %q to %q: %w", oldName, newName, err)
			}
		}
	}
	return nil
}

// dirExists reports whether path exists.
func dirExists(path string) (bool, error) {
	_, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("catalog: %w", err)
	}
	return true, nil
}

// removeLeftovers deletes database and store directories the manifest does
// not list.
func (c *Catalog) removeLeftovers() error {
	dbEntries, err := os.ReadDir(c.path(databasesDir))
	if err != nil {
		return fmt.Errorf("catalog: read data directory: %w", err)
	}
	for _, dbEntry := range dbEntries {
		db, listed := c.manifest.Databases[dbEntry.Name()]
		if !listed {
			if err := os.RemoveAll(c.path(databasesDir, dbEntry.Name())); err != nil {
				return fmt.Errorf("catalog: remove leftover database: %w", err)
			}
			continue
		}
		storeEntries, err := os.ReadDir(c.path(databasesDir, dbEntry.Name()))
		if err != nil {
			return fmt.Errorf("catalog: read database directory: %w", err)
		}
		for _, storeEntry := range storeEntries {
			if _, listed := db.Stores[storeEntry.Name()]; !listed {
				if err := os.RemoveAll(c.storeDir(dbEntry.Name(), storeEntry.Name())); err != nil {
					return fmt.Errorf("catalog: remove leftover store: %w", err)
				}
			}
		}
	}
	return nil
}

// storeConfig returns the store.Config of a catalog entry of the database
// currently named by ref. A store whose config has no Path keeps no files.
func (c *Catalog) storeConfig(ref *nameRef, name string, entry *storeEntry) (store.Config, error) {
	dir := c.storeDir(ref.load(), name)
	cfg := store.Config{Name: name, Engine: entry.Engine, Schema: entry.Schema}
	if b := c.broker; b != nil {
		cfg.OnCommit = func(commit store.Commit) { b.PublishCommit(ref.load(), name, commit) }
	}
	switch entry.Engine {
	case store.EngineGraph, store.EngineGraphOLAP:
		if c.settings.GraphJournal {
			cfg.Path = filepath.Join(dir, "graph.journal")
		}
		return cfg, nil
	case store.EngineHNSW, store.EngineDiskANN:
		metric, err := parseMetric(entry.VectorMetric)
		if err != nil {
			return store.Config{}, err
		}
		opts := c.settings.VectorOptions()
		opts.Dim, opts.Metric = entry.VectorDimension, metric
		if entry.Engine == store.EngineHNSW {
			opts.R, opts.BuildL, opts.SearchL, opts.Alpha = 0, 0, 0, 0
		} else {
			cfg.Path = filepath.Join(dir, "vector")
		}
		cfg.Vector = opts
		return cfg, nil
	default:
		return store.Config{}, fmt.Errorf("%w: unknown engine %q", store.ErrInvalid, entry.Engine)
	}
}

// openStore opens the store of a catalog entry.
func (c *Catalog) openStore(ref *nameRef, name string, entry *storeEntry) (store.Store, error) {
	cfg, err := c.storeConfig(ref, name, entry)
	if err != nil {
		return nil, err
	}
	return store.Open(cfg)
}

func parseMetric(name string) (distance.Metric, error) {
	for m := distance.L2; m.Valid(); m++ {
		if m.String() == name {
			return m, nil
		}
	}
	return 0, fmt.Errorf("%w: unknown vector metric %q", store.ErrInvalid, name)
}

// wrapInvalid makes err match store.ErrInvalid too.
func wrapInvalid(err error) error { return fmt.Errorf("%w: %w", store.ErrInvalid, err) }

// --- Databases ---

// CreateDatabase creates an empty database.
//
// Errors:
//   - [store.ErrInvalid] for an invalid name or when max_databases are
//     reached; [store.ErrExists] if it exists or a database is being renamed
//     from it (see [Catalog.FinishRename]); [store.ErrClosed]; any I/O error
//     writing the catalog, which then stays unchanged.
func (c *Catalog) CreateDatabase(name string) error {
	if err := config.ValidateName("database", name); err != nil {
		return wrapInvalid(err)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return store.ErrClosed
	}
	if _, exists := c.manifest.Databases[name]; exists {
		return fmt.Errorf("%w: database %q", store.ErrExists, name)
	}
	if renamed, ok := c.renamedFrom(name); ok {
		return fmt.Errorf("%w: database %q is being renamed to %q", store.ErrExists, name, renamed)
	}
	if len(c.manifest.Databases) >= c.settings.MaxDatabases {
		return fmt.Errorf("%w: max_databases (%d) reached", store.ErrInvalid, c.settings.MaxDatabases)
	}

	c.manifest.Databases[name] = &databaseEntry{Stores: map[string]*storeEntry{}}
	if err := c.save(); err != nil {
		delete(c.manifest.Databases, name)
		return err
	}
	c.databases[name] = c.newDatabase(name, newNameRef(name))
	c.publish(name, "", changefeed.DatabaseCreated)
	return nil
}

// DropDatabase closes every store of a database and deletes it with its data.
//
// Postconditions:
//   - Once the catalog is written the drop is final: an error closing stores
//     or deleting files is reported, and any leftover files are removed by
//     the next Open.
//
// Errors:
//   - [store.ErrInvalid] for the default database or one whose failed
//     rename awaits the next [Open]; [store.ErrNotFound] if it does not
//     exist; [store.ErrClosed]; any I/O error.
func (c *Catalog) DropDatabase(name string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return store.ErrClosed
	}
	if name == c.settings.DefaultDatabase {
		return fmt.Errorf("%w: the default database %q cannot be dropped", store.ErrInvalid, name)
	}
	entry, exists := c.manifest.Databases[name]
	if !exists {
		return fmt.Errorf("%w: database %q", store.ErrNotFound, name)
	}
	if err := c.unavailable(name); err != nil {
		return err
	}

	delete(c.manifest.Databases, name)
	if err := c.save(); err != nil {
		c.manifest.Databases[name] = entry
		return err
	}
	db := c.databases[name]
	delete(c.databases, name)
	db.dropped = true
	err := db.closeStores()
	// Published after the stores are closed so no store event follows it.
	c.publish(name, "", changefeed.DatabaseDropped)
	if rmErr := os.RemoveAll(c.path(databasesDir, name)); rmErr != nil {
		err = errors.Join(err, fmt.Errorf("catalog: remove database files: %w", rmErr))
	}
	return err
}

// RenameDatabase renames a database with its stores and data.
//
// Stores that keep files are closed and reopened from the renamed directory,
// so their handles obtained before report [store.ErrClosed]; memory-only
// stores stay open and keep their data. The old *Database reports
// [store.ErrNotFound]. Subscribers of the old name receive
// [changefeed.DatabaseRenamed] and are ended; later commits are published
// under the new name.
//
// Postconditions:
//   - On success the catalog entry keeps a marker naming the old name until
//     [Catalog.FinishRename]; until then the old name cannot be reused and
//     the database cannot be renamed again.
//   - If renaming the directory fails, the rename is undone and the database
//     keeps working under its old name. If undoing cannot write the catalog,
//     the database is unavailable until the next [Open] finishes the rename.
//   - Once the directory is renamed the rename is final: a store that fails
//     to reopen is left out (the next Open reopens it; it stays listed and
//     can be dropped) and its error is returned, naming it. Errors closing
//     stores are also returned when the rename took effect, so an error
//     does not by itself mean the rename was undone: check
//     [Catalog.PendingRenames].
//
// Errors:
//   - [store.ErrInvalid] for an invalid name, equal names, the default
//     database, or a database with an unfinished rename; [store.ErrNotFound]
//     if name does not exist; [store.ErrExists] if newName exists or a
//     database is being renamed from it; [store.ErrClosed]; any I/O error.
//     An error writing the catalog first changes nothing.
func (c *Catalog) RenameDatabase(name, newName string) error {
	if err := config.ValidateName("database", name); err != nil {
		return wrapInvalid(err)
	}
	if err := config.ValidateName("database", newName); err != nil {
		return wrapInvalid(err)
	}
	if name == newName {
		return fmt.Errorf("%w: database %q cannot be renamed to itself", store.ErrInvalid, name)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return store.ErrClosed
	}
	if name == c.settings.DefaultDatabase {
		return fmt.Errorf("%w: the default database %q cannot be renamed", store.ErrInvalid, name)
	}
	entry, exists := c.manifest.Databases[name]
	if !exists {
		return fmt.Errorf("%w: database %q", store.ErrNotFound, name)
	}
	if err := c.unavailable(name); err != nil {
		return err
	}
	if _, taken := c.manifest.Databases[newName]; taken {
		return fmt.Errorf("%w: database %q", store.ErrExists, newName)
	}
	if renamed, ok := c.renamedFrom(newName); ok {
		return fmt.Errorf("%w: database %q is being renamed to %q", store.ErrExists, newName, renamed)
	}
	if entry.RenamedFrom != "" {
		return fmt.Errorf("%w: database %q has an unfinished rename", store.ErrInvalid, name)
	}

	oldDir, newDir := c.path(databasesDir, name), c.path(databasesDir, newName)
	// newName is not listed, so its directory can only be a leftover; it would
	// make the rename fail or, after a crash, make Open refuse to finish it.
	if err := os.RemoveAll(newDir); err != nil {
		return fmt.Errorf("catalog: clear database directory: %w", err)
	}
	c.moveEntry(name, newName, name)
	if err := c.save(); err != nil {
		c.moveEntry(newName, name, "")
		return err
	}

	old := c.databases[name]
	closed, err := c.closeFileStores(old, entry)
	if renameErr := c.renameDatabaseDir(oldDir, newDir); renameErr != nil {
		return errors.Join(err, renameErr, c.undoRename(old, newName, closed))
	}

	old.ref.set(newName)
	db := c.newDatabase(newName, old.ref)
	for storeName, s := range old.stores {
		if !slices.Contains(closed, storeName) {
			db.stores[storeName] = s
		}
	}
	for _, storeName := range closed {
		s, openErr := c.openStore(db.ref, storeName, entry.Stores[storeName])
		if openErr != nil {
			err = errors.Join(err, fmt.Errorf("catalog: reopen store %s/%s: %w", newName, storeName, openErr))
			continue
		}
		db.stores[storeName] = s
	}
	old.renamedTo = newName
	delete(c.databases, name)
	c.databases[newName] = db
	if c.broker != nil {
		c.broker.PublishRename(name, newName)
	}
	return err
}

// moveEntry lists the manifest entry of from under to, with the rename
// marker set to marker.
//
// Preconditions: the caller holds c.mu for writing; from is listed.
func (c *Catalog) moveEntry(from, to, marker string) {
	entry := c.manifest.Databases[from]
	delete(c.manifest.Databases, from)
	entry.RenamedFrom = marker
	c.manifest.Databases[to] = entry
}

// closeFileStores closes the stores of d that keep files, and returns their
// names, sorted.
//
// Preconditions: the caller holds c.mu for writing; entry is d's entry.
func (c *Catalog) closeFileStores(d *Database, entry *databaseEntry) ([]string, error) {
	var closed []string
	var errs []error
	for _, storeName := range slices.Sorted(maps.Keys(d.stores)) {
		cfg, err := c.storeConfig(d.ref, storeName, entry.Stores[storeName])
		if err != nil || cfg.Path == "" { // a store opened from an invalid entry cannot exist
			continue
		}
		closed = append(closed, storeName)
		if err := d.stores[storeName].Close(); err != nil {
			errs = append(errs, fmt.Errorf("catalog: close store %s/%s: %w", d.name, storeName, err))
		}
	}
	return closed, errors.Join(errs...)
}

// renameDatabaseDir renames the directory of a database; a database without
// a directory (no store ever kept files) needs nothing.
func (c *Catalog) renameDatabaseDir(oldDir, newDir string) error {
	ok, err := dirExists(oldDir)
	if err != nil || !ok {
		return err
	}
	if err := c.renameDir(oldDir, newDir); err != nil {
		return fmt.Errorf("catalog: rename database directory: %w", err)
	}
	return nil
}

// undoRename restores the catalog after the directory of old could not be
// renamed to newName, reopening the closed stores into old. If the catalog
// cannot be written back, old becomes unusable and the marker stays, so the
// next Open finishes the rename.
//
// Preconditions: the caller holds c.mu for writing; the manifest lists the
// database as newName with the marker.
func (c *Catalog) undoRename(old *Database, newName string, closed []string) error {
	c.moveEntry(newName, old.name, "")
	if err := c.save(); err != nil {
		c.moveEntry(old.name, newName, old.name)
		old.renamedTo = newName
		delete(c.databases, old.name)
		// Nothing can reach the stores left open any more.
		var errs []error
		for _, storeName := range slices.Sorted(maps.Keys(old.stores)) {
			if !slices.Contains(closed, storeName) {
				errs = append(errs, old.stores[storeName].Close())
			}
		}
		return errors.Join(fmt.Errorf("catalog: undo rename of %q: %w", old.name, err), errors.Join(errs...))
	}
	entry := c.manifest.Databases[old.name]
	var errs []error
	for _, storeName := range closed {
		s, err := c.openStore(old.ref, storeName, entry.Stores[storeName])
		if err != nil {
			delete(old.stores, storeName)
			errs = append(errs, fmt.Errorf("catalog: reopen store %s/%s: %w", old.name, storeName, err))
			continue
		}
		old.stores[storeName] = s
	}
	return errors.Join(errs...)
}

// unavailable reports a listed database that has no open *Database: one
// whose rename could neither finish nor be undone (see [Catalog.undoRename]).
// Only the next Open can finish it; clearing its marker before then would
// make Open delete its data as a leftover.
//
// Preconditions: the caller holds c.mu; name is listed.
func (c *Catalog) unavailable(name string) error {
	if _, open := c.databases[name]; !open {
		return fmt.Errorf("%w: database %q has an unfinished rename; restart the server to finish it", store.ErrInvalid, name)
	}
	return nil
}

// renamedFrom reports the database being renamed from name, if any.
//
// Preconditions: the caller holds c.mu.
func (c *Catalog) renamedFrom(name string) (string, bool) {
	for newName, entry := range c.manifest.Databases {
		if entry.RenamedFrom == name {
			return newName, true
		}
	}
	return "", false
}

// PendingRenames returns, for every database whose rename is not finished
// (see [Catalog.FinishRename]), its new name mapped to its old name. The map
// is empty, not nil, when there are none.
func (c *Catalog) PendingRenames() map[string]string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	pending := map[string]string{}
	for newName, entry := range c.manifest.Databases {
		if entry.RenamedFrom != "" {
			pending[newName] = entry.RenamedFrom
		}
	}
	return pending
}

// FinishRename clears the rename marker of the database newName and saves
// the catalog, releasing its old name. A database without a marker is left
// as is.
//
// Errors:
//   - [store.ErrNotFound] if newName does not exist; [store.ErrInvalid] if
//     its rename failed and awaits the next [Open]; [store.ErrClosed]; any
//     I/O error writing the catalog, which then keeps the marker.
func (c *Catalog) FinishRename(newName string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return store.ErrClosed
	}
	entry, exists := c.manifest.Databases[newName]
	if !exists {
		return fmt.Errorf("%w: database %q", store.ErrNotFound, newName)
	}
	if err := c.unavailable(newName); err != nil {
		return err
	}
	if entry.RenamedFrom == "" {
		return nil
	}
	marker := entry.RenamedFrom
	entry.RenamedFrom = ""
	if err := c.save(); err != nil {
		entry.RenamedFrom = marker
		return err
	}
	return nil
}

// Databases returns the database names, sorted.
func (c *Catalog) Databases() []string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return slices.Sorted(maps.Keys(c.databases))
}

// Database returns the database with name; "" means the default database.
//
// Errors:
//   - [store.ErrNotFound] if it does not exist; [store.ErrClosed].
func (c *Catalog) Database(name string) (*Database, error) {
	name = cmp.Or(name, c.settings.DefaultDatabase)
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.closed {
		return nil, store.ErrClosed
	}
	db, ok := c.databases[name]
	if !ok {
		return nil, fmt.Errorf("%w: database %q", store.ErrNotFound, name)
	}
	return db, nil
}

// Close closes every store. Closing twice is a no-op.
func (c *Catalog) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil
	}
	c.closed = true
	return c.closeAll()
}

func (c *Catalog) closeAll() error {
	var errs []error
	for _, name := range slices.Sorted(maps.Keys(c.databases)) {
		errs = append(errs, c.databases[name].closeStores())
	}
	return errors.Join(errs...)
}

// --- Stores ---

// Name returns the database name.
func (d *Database) Name() string { return d.name }

// usable reports why d cannot be used, if it cannot.
//
// Preconditions: the caller holds d.catalog.mu.
func (d *Database) usable() error {
	switch {
	case d.catalog.closed:
		return store.ErrClosed
	case d.dropped:
		return fmt.Errorf("%w: database %q was dropped", store.ErrNotFound, d.name)
	case d.renamedTo != "":
		return fmt.Errorf("%w: database %q was renamed to %q", store.ErrNotFound, d.name, d.renamedTo)
	default:
		return nil
	}
}

// CreateStore creates and opens a store.
//
// Errors:
//   - [store.ErrInvalid] for an invalid name, engine, schema or vector
//     override (vector overrides on a graph store); [store.ErrExists] if a
//     store has the name; [store.ErrNotFound] if the database was dropped;
//     [store.ErrClosed]; any error opening the store or writing the catalog.
//     On error nothing is created.
func (d *Database) CreateStore(name string, opts StoreOptions) (store.Store, error) {
	if err := config.ValidateName("store", name); err != nil {
		return nil, wrapInvalid(err)
	}
	c := d.catalog
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := d.usable(); err != nil {
		return nil, err
	}
	entries := c.manifest.Databases[d.name].Stores
	if _, exists := entries[name]; exists {
		return nil, fmt.Errorf("%w: store %s/%s", store.ErrExists, d.name, name)
	}
	entry, err := c.newEntry(opts)
	if err != nil {
		return nil, err
	}
	cfg, err := c.storeConfig(d.ref, name, entry)
	if err != nil {
		return nil, err
	}

	dir := c.storeDir(d.name, name)
	if err := os.RemoveAll(dir); err != nil { // never reuse leftovers
		return nil, fmt.Errorf("catalog: clear store directory: %w", err)
	}
	s, err := store.Open(cfg)
	if err != nil {
		return nil, errors.Join(err, os.RemoveAll(dir))
	}
	entries[name] = entry
	if err := c.save(); err != nil {
		delete(entries, name)
		return nil, errors.Join(err, s.Close(), os.RemoveAll(dir))
	}
	d.stores[name] = s
	c.publish(d.name, name, changefeed.StoreCreated)
	return s, nil
}

// newEntry resolves opts against the settings.
func (c *Catalog) newEntry(opts StoreOptions) (*storeEntry, error) {
	entry := &storeEntry{Engine: cmp.Or(opts.Engine, c.settings.DefaultEngine), Schema: opts.Schema}
	switch entry.Engine {
	case store.EngineGraph, store.EngineGraphOLAP:
		if opts.VectorDimension != 0 || opts.VectorMetric != 0 {
			return nil, fmt.Errorf("%w: %s stores take no vector dimension or metric", store.ErrInvalid, entry.Engine)
		}
	case store.EngineHNSW, store.EngineDiskANN:
		entry.VectorDimension = cmp.Or(opts.VectorDimension, c.settings.VectorDimension)
		metric := cmp.Or(opts.VectorMetric, c.settings.VectorMetric)
		if !metric.Valid() {
			return nil, fmt.Errorf("%w: invalid vector metric %d", store.ErrInvalid, metric)
		}
		entry.VectorMetric = metric.String()
	default:
		return nil, fmt.Errorf("%w: unknown engine %q", store.ErrInvalid, entry.Engine)
	}
	return entry, nil
}

// DropStore closes a store and deletes it with its data.
//
// Postconditions:
//   - Once the catalog is written the drop is final; see
//     [Catalog.DropDatabase].
//
// Errors:
//   - [store.ErrNotFound] if the store or database does not exist;
//     [store.ErrClosed]; any I/O error.
func (d *Database) DropStore(name string) error {
	c := d.catalog
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := d.usable(); err != nil {
		return err
	}
	entries := c.manifest.Databases[d.name].Stores
	entry, exists := entries[name]
	if !exists {
		return fmt.Errorf("%w: store %s/%s", store.ErrNotFound, d.name, name)
	}

	delete(entries, name)
	if err := c.save(); err != nil {
		entries[name] = entry
		return err
	}
	var err error
	// A store that failed to reopen after a rename is listed but not open.
	if s := d.stores[name]; s != nil {
		err = s.Close()
	}
	delete(d.stores, name)
	// Published after Close so no change event of this store follows it.
	c.publish(d.name, name, changefeed.StoreDropped)
	if rmErr := os.RemoveAll(c.storeDir(d.name, name)); rmErr != nil {
		err = errors.Join(err, fmt.Errorf("catalog: remove store files: %w", rmErr))
	}
	return err
}

// Store returns the store with name.
//
// Errors:
//   - [store.ErrNotFound] if the store or database does not exist;
//     [store.ErrClosed].
func (d *Database) Store(name string) (store.Store, error) {
	d.catalog.mu.RLock()
	defer d.catalog.mu.RUnlock()
	if err := d.usable(); err != nil {
		return nil, err
	}
	s, ok := d.stores[name]
	if !ok {
		return nil, fmt.Errorf("%w: store %s/%s", store.ErrNotFound, d.name, name)
	}
	return s, nil
}

// Stores describes every store of the database, sorted by name.
//
// Errors:
//   - [store.ErrNotFound] if the database was dropped; [store.ErrClosed].
func (d *Database) Stores() ([]StoreInfo, error) {
	c := d.catalog
	c.mu.RLock()
	defer c.mu.RUnlock()
	if err := d.usable(); err != nil {
		return nil, err
	}
	entries := c.manifest.Databases[d.name].Stores
	infos := make([]StoreInfo, 0, len(entries))
	for _, name := range slices.Sorted(maps.Keys(entries)) {
		infos = append(infos, d.storeInfo(name, entries[name]))
	}
	return infos, nil
}

// storeInfo describes the store name with the given entry.
//
// Preconditions: the caller holds d.catalog.mu.
func (d *Database) storeInfo(name string, entry *storeEntry) StoreInfo {
	metric, _ := parseMetric(entry.VectorMetric) // zero for graph stores
	return StoreInfo{
		Name: name, Engine: entry.Engine,
		VectorDimension: entry.VectorDimension, VectorMetric: metric,
		Schema: store.SchemaOf(d.stores[name]),
	}
}

// AlterStoreSchema replaces the schema of a store; nil removes it. The new
// schema is checked against the stored records. Setting the schema a store
// already has changes and publishes nothing.
//
// Postconditions:
//   - catalog.json is written before the schema takes effect, and
//     [changefeed.StoreAltered] is published after it took effect, so a
//     subscriber that reads the store on the event sees the new schema.
//
// Errors:
//   - [store.ErrNotFound] if the store or database does not exist (also if
//     it is dropped while the records are checked); [store.ErrInvalid] if the
//     schema is invalid for the engine or stored records violate it;
//     [store.ErrClosed]; any I/O error.
//   - On error nothing changes, with one exception: if catalog.json was saved
//     but the store's schema file could not be written, the change has taken
//     effect (catalog.json is authoritative and the next open rewrites the
//     file), StoreAltered is published, and the I/O error is returned.
func (d *Database) AlterStoreSchema(name string, schema *store.Schema) (StoreInfo, error) {
	c := d.catalog
	c.mu.RLock()
	err := d.usable()
	s, ok := d.stores[name]
	c.mu.RUnlock()
	if err != nil {
		return StoreInfo{}, err
	}
	if !ok {
		return StoreInfo{}, fmt.Errorf("%w: store %s/%s", store.ErrNotFound, d.name, name)
	}

	// The store is closed or dropped without waiting for SetSchema, so the
	// commit rechecks everything under the catalog's lock. Once commit
	// succeeds, SetSchema swaps the schema in even if it then fails to write
	// the schema file, so committed means the change took effect.
	committed := false
	commit := func() error {
		if c.beforeAlterCommit != nil {
			c.beforeAlterCommit()
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		if err := d.usable(); err != nil {
			return err
		}
		entry, exists := c.manifest.Databases[d.name].Stores[name]
		if !exists || d.stores[name] != s {
			return fmt.Errorf("%w: store %s/%s", store.ErrNotFound, d.name, name)
		}
		previous := entry.Schema
		entry.Schema = schema
		if err := c.save(); err != nil {
			entry.Schema = previous
			return err
		}
		committed = true
		return nil
	}
	setErr := store.SetSchema(s, schema, commit)
	if setErr != nil && !committed {
		return StoreInfo{}, setErr
	}

	// Publishing under the read lock keeps the event ordered before a
	// StoreDropped, which needs the write lock.
	c.mu.RLock()
	defer c.mu.RUnlock()
	if err := d.usable(); err != nil {
		return StoreInfo{}, errors.Join(setErr, err)
	}
	entry, exists := c.manifest.Databases[d.name].Stores[name]
	if !exists || d.stores[name] != s {
		return StoreInfo{}, errors.Join(setErr, fmt.Errorf("%w: store %s/%s", store.ErrNotFound, d.name, name))
	}
	if committed {
		c.publish(d.name, name, changefeed.StoreAltered)
	}
	if setErr != nil {
		return StoreInfo{}, setErr
	}
	return d.storeInfo(name, entry), nil
}

// closeStores closes every store of d.
//
// Preconditions: the caller holds d.catalog.mu for writing.
func (d *Database) closeStores() error {
	var errs []error
	for _, name := range slices.Sorted(maps.Keys(d.stores)) {
		if err := d.stores[name].Close(); err != nil {
			errs = append(errs, fmt.Errorf("catalog: close store %s/%s: %w", d.name, name, err))
		}
	}
	return errors.Join(errs...)
}
