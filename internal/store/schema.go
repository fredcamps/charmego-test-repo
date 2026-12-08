package store

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/fredcamps/charmego/internal/fsutil"
	"github.com/fredcamps/charmego/internal/olap"
)

// FieldType is the type of a metadata field.
type FieldType string

// The field types. Values are always stored as text; the type decides which
// text is accepted and its canonical form.
const (
	// TypeString accepts any text, stored unchanged.
	TypeString FieldType = "string"
	// TypeInt accepts a base-10 int64; canonical form without sign "+" or
	// leading zeros ("042" -> "42").
	TypeInt FieldType = "int"
	// TypeFloat accepts a finite float64; canonical form is the shortest
	// exact one ("1.50" -> "1.5").
	TypeFloat FieldType = "float"
	// TypeBool accepts the forms of [strconv.ParseBool]; canonical form is
	// "true" or "false".
	TypeBool FieldType = "bool"
	// TypeTime accepts an RFC 3339 time; canonical form is RFC 3339 in UTC.
	TypeTime FieldType = "time"
	// TypeEnum accepts exactly one of the field's Values (case-sensitive).
	TypeEnum FieldType = "enum"
)

// Field describes one metadata field.
type Field struct {
	Type FieldType `json:"type"`
	// Required rejects records without the field.
	Required bool `json:"required,omitempty"`
	// Values lists the allowed values of an enum field; only for TypeEnum.
	Values []string `json:"values,omitempty"`
}

// EdgeRule constrains the edges and direction of graph records. Nil fields
// impose nothing.
type EdgeRule struct {
	MinWeight *float64 `json:"min_weight,omitempty"`
	MaxWeight *float64 `json:"max_weight,omitempty"`
	// Directed forces every record to be directed (true) or undirected
	// (false).
	Directed *bool `json:"directed,omitempty"`
}

// Schema constrains the records of a store.
//
// Specification:
//   - Every write is checked before it reaches the engine; a record that
//     does not satisfy the schema fails with [ErrInvalid] naming the field,
//     and the store is unchanged.
//   - Accepted metadata values are rewritten to the canonical form of their
//     type, so equal values are stored as equal text.
//   - Metadata keys not in Fields are rejected unless AllowUnknown is set.
//   - Edges applies to the graph engines only.
//
// A durable store keeps its schema next to its data and checks it again on
// every open (see [Config.Schema]).
type Schema struct {
	Fields       map[string]Field `json:"fields,omitempty"`
	AllowUnknown bool             `json:"allow_unknown,omitempty"`
	Edges        *EdgeRule        `json:"edges,omitempty"`
}

// LoadSchema reads a schema from a JSON file. Unknown JSON keys are errors.
//
// Errors:
//   - Any error reading path; [ErrInvalid] for malformed JSON or an invalid
//     schema (see [Schema.Validate]).
func LoadSchema(path string) (*Schema, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("store: read schema: %w", err)
	}
	return decodeSchema(data, path)
}

func decodeSchema(data []byte, source string) (*Schema, error) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	var s Schema
	if err := decoder.Decode(&s); err != nil {
		return nil, fmt.Errorf("%w: schema %s: %w", ErrInvalid, source, err)
	}
	if err := s.Validate(); err != nil {
		return nil, fmt.Errorf("schema %s: %w", source, err)
	}
	return &s, nil
}

// Validate checks that the schema itself is well formed.
//
// Errors:
//   - [ErrInvalid] for an empty field name, an unknown type, an enum without
//     values or with empty or repeated values, values on a non-enum field,
//     or a non-finite or inverted weight range.
func (s *Schema) Validate() error {
	var errs []error
	for _, name := range slices.Sorted(maps.Keys(s.Fields)) {
		if err := s.Fields[name].validate(name); err != nil {
			errs = append(errs, err)
		}
	}
	if e := s.Edges; e != nil {
		for name, w := range map[string]*float64{"min_weight": e.MinWeight, "max_weight": e.MaxWeight} {
			if w != nil && (math.IsNaN(*w) || math.IsInf(*w, 0)) {
				errs = append(errs, fmt.Errorf("%w: schema edges %s must be finite", ErrInvalid, name))
			}
		}
		if e.MinWeight != nil && e.MaxWeight != nil && *e.MinWeight > *e.MaxWeight {
			errs = append(errs, fmt.Errorf("%w: schema edges min_weight %v exceeds max_weight %v", ErrInvalid, *e.MinWeight, *e.MaxWeight))
		}
	}
	return errors.Join(errs...)
}

func (f Field) validate(name string) error {
	if name == "" {
		return fmt.Errorf("%w: schema field name is empty", ErrInvalid)
	}
	switch f.Type {
	case TypeString, TypeInt, TypeFloat, TypeBool, TypeTime:
		if len(f.Values) > 0 {
			return fmt.Errorf("%w: schema field %q: values are only allowed on enum fields", ErrInvalid, name)
		}
	case TypeEnum:
		if len(f.Values) == 0 {
			return fmt.Errorf("%w: schema field %q: enum needs values", ErrInvalid, name)
		}
		seen := make(map[string]bool, len(f.Values))
		for _, v := range f.Values {
			if v == "" || seen[v] {
				return fmt.Errorf("%w: schema field %q: enum value %q is empty or repeated", ErrInvalid, name, v)
			}
			seen[v] = true
		}
	default:
		return fmt.Errorf("%w: schema field %q: unknown type %q", ErrInvalid, name, f.Type)
	}
	return nil
}

// canonical checks value against f and returns its canonical form.
func (f Field) canonical(value string) (string, error) {
	var err error
	switch f.Type {
	case TypeString:
		return value, nil
	case TypeInt:
		var n int64
		if n, err = strconv.ParseInt(value, 10, 64); err == nil {
			return strconv.FormatInt(n, 10), nil
		}
	case TypeFloat:
		var x float64
		x, err = strconv.ParseFloat(value, 64)
		if err == nil && !math.IsNaN(x) && !math.IsInf(x, 0) {
			return strconv.FormatFloat(x, 'g', -1, 64), nil
		}
	case TypeBool:
		var b bool
		if b, err = strconv.ParseBool(value); err == nil {
			return strconv.FormatBool(b), nil
		}
	case TypeTime:
		var t time.Time
		if t, err = time.Parse(time.RFC3339Nano, value); err == nil {
			return t.UTC().Format(time.RFC3339Nano), nil
		}
	case TypeEnum:
		if slices.Contains(f.Values, value) {
			return value, nil
		}
		return "", fmt.Errorf("%q is not one of %s", value, strings.Join(f.Values, ", "))
	}
	return "", fmt.Errorf("%q is not a valid %s", value, f.Type)
}

// apply checks rec against the schema and returns it with canonical metadata.
// rec is not modified.
//
// Errors:
//   - [ErrInvalid] naming every problem: a missing required field, an
//     unknown field (unless AllowUnknown), an invalid value, an edge weight
//     outside the range, or the wrong direction.
func (s *Schema) apply(rec Record) (Record, error) {
	var problems []string
	metadata := make(map[string]string, len(rec.Metadata))
	for _, key := range slices.Sorted(maps.Keys(rec.Metadata)) {
		value := rec.Metadata[key]
		field, known := s.Fields[key]
		if !known {
			if !s.AllowUnknown {
				problems = append(problems, fmt.Sprintf("field %q is not in the schema", key))
			}
			metadata[key] = value
			continue
		}
		canonical, err := field.canonical(value)
		if err != nil {
			problems = append(problems, fmt.Sprintf("field %q: %v", key, err))
		}
		metadata[key] = canonical
	}
	for _, name := range slices.Sorted(maps.Keys(s.Fields)) {
		if _, present := rec.Metadata[name]; s.Fields[name].Required && !present {
			problems = append(problems, fmt.Sprintf("required field %q is missing", name))
		}
	}
	if e := s.Edges; e != nil {
		if e.Directed != nil && rec.Directed != *e.Directed {
			problems = append(problems, fmt.Sprintf("record must have directed = %t", *e.Directed))
		}
		for _, edge := range rec.Edges {
			if (e.MinWeight != nil && edge.Weight < *e.MinWeight) || (e.MaxWeight != nil && edge.Weight > *e.MaxWeight) {
				problems = append(problems, fmt.Sprintf("edge to %q: weight %v is outside the schema range", edge.To, edge.Weight))
			}
		}
	}
	if len(problems) > 0 {
		return Record{}, fmt.Errorf("%w: record %q: %s", ErrInvalid, rec.ID, strings.Join(problems, "; "))
	}
	if rec.Metadata != nil {
		rec.Metadata = metadata
	}
	return rec, nil
}

// clone returns a deep copy of s; nil for nil.
func (s *Schema) clone() *Schema {
	if s == nil {
		return nil
	}
	c := &Schema{AllowUnknown: s.AllowUnknown}
	if s.Fields != nil {
		c.Fields = make(map[string]Field, len(s.Fields))
		for name, f := range s.Fields {
			f.Values = slices.Clone(f.Values)
			c.Fields[name] = f
		}
	}
	if e := s.Edges; e != nil {
		c.Edges = &EdgeRule{MinWeight: clonePtr(e.MinWeight), MaxWeight: clonePtr(e.MaxWeight), Directed: clonePtr(e.Directed)}
	}
	return c
}

func clonePtr[T any](p *T) *T {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

// encode returns the canonical JSON form of s, used both to store it and to
// compare schemas.
func (s *Schema) encode() []byte {
	data, _ := json.MarshalIndent(s, "", "  ") // a Schema always marshals
	return append(data, '\n')
}

// --- Store integration ---

// schemaStore checks every write of the wrapped store against its schema.
// [Open] wraps every store in one, even without a schema, so [SetSchema]
// can change the schema later.
//
// Specification:
//   - A nil schema passes writes through unchanged.
//   - Insert, Upsert, Update and Apply hold mu's read lock from the schema
//     check through the inner write; SetSchema holds the write lock, so no
//     write is checked against one schema and stored under another.
//   - schema is read without mu by [SchemaOf], so describing a store never
//     waits for a schema change in progress.
type schemaStore struct {
	Store
	schemaFile string // see schemaPath; "" for an in-memory store
	mu         sync.RWMutex
	schema     atomic.Pointer[Schema] // nil: no schema; stored under mu
	closed     atomic.Bool
}

// analyticalSchemaStore is a schemaStore over an [Analytical] store.
type analyticalSchemaStore struct {
	*schemaStore
	analytical Analytical
}

var (
	_ Store      = (*schemaStore)(nil)
	_ Analytical = (*analyticalSchemaStore)(nil)
)

// withSchema wraps inner, opened from cfg, with schema (nil for none).
func withSchema(inner Store, schema *Schema, cfg Config) Store {
	s := &schemaStore{Store: inner, schemaFile: schemaPath(cfg)}
	s.schema.Store(schema)
	if analytical, ok := inner.(Analytical); ok {
		return &analyticalSchemaStore{schemaStore: s, analytical: analytical}
	}
	return s
}

func (s *schemaStore) Insert(rec Record) error { return s.write(rec, s.Store.Insert) }
func (s *schemaStore) Upsert(rec Record) error { return s.write(rec, s.Store.Upsert) }
func (s *schemaStore) Update(rec Record) error { return s.write(rec, s.Store.Update) }

func (s *schemaStore) write(rec Record, op func(Record) error) error {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if schema := s.schema.Load(); schema != nil {
		checked, err := schema.apply(rec)
		if err != nil {
			return err
		}
		rec = checked
	}
	return op(rec)
}

// Close closes the wrapped store. It does not take mu: a caller may close a
// store while holding a lock that a SetSchema commit callback waits for.
func (s *schemaStore) Close() error {
	s.closed.Store(true)
	return s.Store.Close()
}

func (s *schemaStore) scanRecords(fn func(Record) error) error {
	return s.Store.(recordScanner).scanRecords(fn)
}

func (s *analyticalSchemaStore) Snapshot() (*olap.Snapshot, error) { return s.analytical.Snapshot() }

// schemaStoreOf returns the schema wrapper of s, or nil if s was not
// returned by [Open].
func schemaStoreOf(s Store) *schemaStore {
	switch s := s.(type) {
	case *schemaStore:
		return s
	case *analyticalSchemaStore:
		return s.schemaStore
	default:
		return nil
	}
}

// SchemaOf returns a copy of the schema of s, or nil if s has none.
func SchemaOf(s Store) *Schema {
	if w := schemaStoreOf(s); w != nil {
		return w.schema.Load().clone()
	}
	return nil
}

// SetSchema changes the schema of s, a store returned by [Open], in place;
// a nil schema removes it.
//
// Specification:
//   - Writes to s wait while SetSchema runs; reads and deletes do not.
//   - A schema equal to the current one (or nil for a store without one)
//     changes nothing and does not call commit.
//   - Every stored record must satisfy the new schema; otherwise nothing
//     changes and commit is not called.
//   - Then, in order: commit is called (if not nil), the schema file of a
//     durable store is written, and the new schema takes effect. If commit
//     fails, nothing else runs and the old schema stays in effect. Once
//     commit has succeeded the new schema takes effect even if writing the
//     schema file fails, and that I/O error is returned: the caller's record
//     (catalog.json) already holds the new schema, which overrides the stale
//     file, and the next open rewrites the file.
//   - A nil schema reverses the first two steps: the schema file is removed
//     before commit is called. Opening a store with no schema in the
//     catalog falls back to the file, so a file that outlived the commit
//     would bring the old schema back; if the removal fails, commit is not
//     called. If commit then fails, the file is gone but the old schema
//     stays in effect, and the next open writes it again.
//
// Errors:
//   - [ErrInvalid] if the schema is invalid or has edge rules on a vector
//     engine, stored records violate it (the first few are named), or s was
//     not returned by [Open].
//   - [ErrClosed] if s is closed.
//   - The error of commit, unchanged.
//   - Any I/O error writing or removing the schema file (a write error comes
//     after commit, with the new schema in effect).
func SetSchema(s Store, schema *Schema, commit func() error) error {
	w := schemaStoreOf(s)
	if w == nil {
		return fmt.Errorf("%w: store was not returned by store.Open", ErrInvalid)
	}
	schema = schema.clone()
	if schema != nil {
		if err := checkSchemaForEngine(schema, w.Engine()); err != nil {
			return err
		}
	}

	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed.Load() {
		return ErrClosed
	}
	current := w.schema.Load()
	if current == nil && schema == nil ||
		current != nil && schema != nil && bytes.Equal(current.encode(), schema.encode()) {
		return nil
	}
	if schema != nil {
		if err := checkStoredRecords(w.Store, schema); err != nil {
			return err
		}
	}
	if schema == nil && w.schemaFile != "" {
		if err := os.Remove(w.schemaFile); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("store: remove schema: %w", err)
		}
	}
	if commit != nil {
		if err := commit(); err != nil {
			return err
		}
	}
	var writeErr error
	if schema != nil && w.schemaFile != "" {
		if err := fsutil.WriteFileAtomic(w.schemaFile, schema.encode()); err != nil {
			writeErr = fmt.Errorf("store: write schema: %w", err)
		}
	}
	w.schema.Store(schema)
	return writeErr
}

// recordScanner is implemented by every engine, to check stored records
// against a new schema.
type recordScanner interface {
	scanRecords(fn func(Record) error) error
}

// schemaPath returns the file that keeps the schema of a durable store, or
// "" for an in-memory store.
func schemaPath(cfg Config) string {
	switch {
	case cfg.Path == "":
		return ""
	case cfg.Engine == EngineDiskANN:
		return filepath.Join(cfg.Path, "schema.json")
	default:
		return cfg.Path + ".schema.json"
	}
}

// resolveSchema decides the schema of a just-opened store:
//   - cfg.Schema when given, else the schema stored with the store, if any;
//   - when it differs from the stored one (or none was stored), every stored
//     record must satisfy it, and it is then stored with the store.
//
// Errors:
//   - [ErrInvalid] if the schema is invalid for the engine, the stored
//     schema file is damaged, or stored records violate the schema (the
//     first few are named).
//   - Any I/O error reading or writing the schema file.
func resolveSchema(cfg Config, inner Store) (*Schema, error) {
	path := schemaPath(cfg)
	var stored *Schema
	if path != "" {
		data, err := os.ReadFile(path)
		switch {
		case err == nil:
			if stored, err = decodeSchema(data, path); err != nil {
				return nil, err
			}
		case !errors.Is(err, os.ErrNotExist):
			return nil, fmt.Errorf("store: read schema: %w", err)
		}
	}

	schema := stored
	if cfg.Schema != nil {
		schema = cfg.Schema.clone()
	}
	if schema == nil {
		return nil, nil
	}
	if err := checkSchemaForEngine(schema, cfg.Engine); err != nil {
		return nil, err
	}
	if stored != nil && bytes.Equal(stored.encode(), schema.encode()) {
		return schema, nil
	}

	if err := checkStoredRecords(inner, schema); err != nil {
		return nil, err
	}
	if path != "" {
		if err := fsutil.WriteFileAtomic(path, schema.encode()); err != nil {
			return nil, fmt.Errorf("store: write schema: %w", err)
		}
	}
	return schema, nil
}

func checkSchemaForEngine(schema *Schema, engine Engine) error {
	if err := schema.Validate(); err != nil {
		return err
	}
	if schema.Edges != nil && engine != EngineGraph && engine != EngineGraphOLAP {
		return fmt.Errorf("%w: schema edge rules need a graph engine, not %s", ErrInvalid, engine)
	}
	return nil
}

// maxReportedViolations bounds the records named when stored data violates a
// new schema.
const maxReportedViolations = 5

// checkStoredRecords returns an error naming the first stored records that
// violate schema, if any.
func checkStoredRecords(inner Store, schema *Schema) error {
	var violations []error
	stop := errors.New("enough violations")
	err := inner.(recordScanner).scanRecords(func(rec Record) error {
		if _, err := schema.apply(rec); err != nil {
			violations = append(violations, err)
			if len(violations) == maxReportedViolations {
				return stop
			}
		}
		return nil
	})
	if err != nil && !errors.Is(err, stop) {
		return fmt.Errorf("store: check stored records against schema: %w", err)
	}
	if len(violations) > 0 {
		return fmt.Errorf("%w: stored records do not satisfy the schema (showing up to %d): %w",
			ErrInvalid, maxReportedViolations, errors.Join(violations...))
	}
	return nil
}
