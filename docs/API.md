# CharmeGo gRPC API

This is the reference for clients of the CharmeGo server: how to connect,
log in, and call every RPC. The contract itself is
[`internal/server/proto/charmego/v1/charmego.proto`](../internal/server/proto/charmego/v1/charmego.proto);
this document explains it with examples.

- [Connecting](#connecting)
- [Rules shared by every call](#rules-shared-by-every-call)
- [Concepts](#concepts)
- [AuthService](#authservice): login and logout
- [DefinitionService (DDL)](#definitionservice-ddl): databases and stores
- [DataService (DML)](#dataservice-dml): writing records, atomic batches
- [QueryService (DQL)](#queryservice-dql): reading, searching, graph analytics
- [ControlService (DCL)](#controlservice-dcl): users and grants
- [MonitorService](#monitorservice): health, statistics and live changes
- [Error codes](#error-codes)
- [Using the API from Go](#using-the-api-from-go)

---

## Connecting

Start the server. The first start creates the `admin` superuser, whose password
comes from `CHARMEGO_ADMIN_PASSWORD` (8 to 1024 bytes); later starts ignore the
variable.

```sh
CHARMEGO_ADMIN_PASSWORD=rootadmin go run ./cmd/server -config config/charmego.conf
```

The server listens on `host:port` from `config/charmego.conf` (default
`127.0.0.1:9090`). It speaks gRPC over plain TCP: **there is no TLS yet**, so
clients must connect in plaintext.

The examples use [grpcurl](https://github.com/fullstorydev/grpcurl)
(`brew install grpcurl`) and `jq`, run from the repository root in zsh. The
server does not offer reflection, so grpcurl reads the proto file:

```zsh
cd ~/Projects/charmego
P=(-plaintext -import-path internal/server/proto -proto charmego/v1/charmego.proto)
ADDR=127.0.0.1:9090

TOKEN=$(grpcurl $P -d '{"username":"admin","password":"rootadmin"}' \
  $ADDR charmego.v1.AuthService/Login | jq -r .token)
H=(-H "authorization: Bearer $TOKEN")
```

Every later example assumes `P`, `ADDR` and `H` are set. In bash, use
`P="-plaintext ..."` and `-H "authorization: Bearer $TOKEN"` directly.

## Rules shared by every call

- **Authentication.** Every call except `AuthService/Login` and
  `MonitorService/Health` must carry the
  metadata header `authorization: Bearer <token>`. A missing, unknown or
  expired token fails with `UNAUTHENTICATED`.
- **Authorization.** Each call needs a privilege (listed with each RPC). A
  call without it fails with `PERMISSION_DENIED`. Permission is checked
  before existence, so a user without a grant cannot learn whether a database
  exists.
- **Strict validation.** Requests are checked before anything runs. A missing
  required field, an `..._UNSPECIFIED` enum where a value is required, a
  number out of range, a NaN or infinite float, or a malformed name fails
  with `INVALID_ARGUMENT` and changes nothing. The message names the field.
- **Names** of databases, stores and users: 1 to 63 characters, lowercase
  `a-z`, digits, `_` and `-`, starting with a letter. Examples: `shop`,
  `order_items`, `bob`. Not allowed: `Shop`, `1st`, `my store`.
- **Atomic writes.** A write that fails leaves the store unchanged. To change
  several records at once, or to change a record only if nobody else did
  since you read it, use [`Batch`](#batch).
- **Concurrency.** The server handles any number of calls in parallel. Writes
  to one store are serialized; reads never wait for writes.
- **Message size.** Requests larger than `max_receive_message_length`
  (default 4 MiB) fail with `RESOURCE_EXHAUSTED`.
- **JSON field names.** grpcurl accepts the proto names (`vector_dimension`)
  and their camelCase forms (`vectorDimension`). Enums are written by name
  (`"ENGINE_GRAPH"`). 64-bit integers appear as strings in JSON output
  (`"count": "4"`).

## Concepts

**Database.** A namespace of stores, isolated from other databases. The
`default` database always exists and cannot be dropped. At most
`max_databases` (default 100) exist.

**Store.** A named collection of records inside a database, with one engine.
The engine, vector dimension and metric are fixed when the store is created;
the schema can be changed later with `AlterStoreSchema`.

| Engine | Kind | Durable | Search | Analytics |
|---|---|---|---|---|
| `ENGINE_GRAPH` | Graph | Yes (journal) | Metadata text | No |
| `ENGINE_GRAPH_OLAP` | Graph | Yes (journal) | Metadata text | Yes |
| `ENGINE_HNSW` | Vector | **No**: empty after a restart | Nearest vectors | No |
| `ENGINE_DISKANN` | Vector | Yes | Nearest vectors | No |

**Record.** One item of a store:

| Field | Type | Graph stores | Vector stores |
|---|---|---|---|
| `id` | string, required | Any text | A base-10 unsigned 64-bit integer, e.g. `"42"` |
| `vector` | float list | Not allowed | Required, exactly the store's dimension |
| `metadata` | map of string to string | Allowed | Allowed |
| `directed` | bool | Whether this node's relations are one-way | Not allowed |
| `edges` | list of `{to, weight}` | Outgoing relations; each target must already exist | Not allowed |

A field the engine cannot store fails with `FAILED_PRECONDITION`.

Metadata values are always text. With a schema they are checked and
normalized (for example `"042"` becomes `"42"` for an int field) but still
returned as text.

In graph stores, a relation between two undirected records is stored on both
ends, so it can be followed either way. When either end is directed, the
relation exists only on its source.

**Schema.** Optional rules for a store's records, set at creation:

```json
{
  "fields": {
    "name":  {"type": "FIELD_TYPE_STRING", "required": true},
    "price": {"type": "FIELD_TYPE_FLOAT"},
    "size":  {"type": "FIELD_TYPE_ENUM", "values": ["s", "m", "l"]}
  },
  "allow_unknown": false,
  "edges": {"min_weight": 0, "max_weight": 100, "directed": true}
}
```

- Field types: `FIELD_TYPE_STRING`, `FIELD_TYPE_INT` (int64),
  `FIELD_TYPE_FLOAT` (finite float64), `FIELD_TYPE_BOOL`, `FIELD_TYPE_TIME`
  (RFC 3339, stored in UTC), `FIELD_TYPE_ENUM` (one of `values`, which is
  required and only allowed for enums).
- `required` rejects records without the field.
- `allow_unknown: false` (the default) rejects metadata keys not listed in
  `fields`.
- `edges` applies to graph stores. Every field is optional: `min_weight` and
  `max_weight` bound edge weights, and `directed` forces every record to be
  directed (`true`) or undirected (`false`).

A write that breaks the schema fails with `INVALID_ARGUMENT` naming the field.

**Privileges.** A grant gives a user one privilege on one database, or on
`"*"` (every database, including ones created later). Each level includes the
ones below it:

| Privilege | Allows |
|---|---|
| `PRIVILEGE_READ` | QueryService, `ListStores`, `DescribeStore`, seeing the database in `ListDatabases` |
| `PRIVILEGE_WRITE` | READ plus DataService |
| `PRIVILEGE_ADMIN` | WRITE plus `CreateStore`, `DropStore` and `AlterStoreSchema` |

**Superusers** hold every privilege on every database and are the only users
who can create or drop databases and manage users and grants.

---

## AuthService

### Login

Checks a user's password and returns a session token.

| Request field | Type | |
|---|---|---|
| `username` | string | Required |
| `password` | string | Required |

Response: `token` (string), `expires_at` (Unix seconds). Tokens last 12 hours.
Sessions are kept in memory, so a server restart logs everyone out.

Needs: no token. Errors: `UNAUTHENTICATED` for a wrong user or password.

```zsh
grpcurl $P -d '{"username":"admin","password":"rootadmin"}' \
  $ADDR charmego.v1.AuthService/Login
```

```json
{ "token": "d3e85096fc6f...", "expiresAt": "1796380000" }
```

### Logout

Ends the session of the calling token. Request and response are empty.

```zsh
grpcurl $P $H $ADDR charmego.v1.AuthService/Logout
```

---

## DefinitionService (DDL)

### CreateDatabase

| Request field | Type | |
|---|---|---|
| `name` | string | Required, a valid name |

Needs: superuser. Errors: `ALREADY_EXISTS`; `INVALID_ARGUMENT` for a bad
name or when `max_databases` is reached.

```zsh
grpcurl $P $H -d '{"name":"shop"}' $ADDR charmego.v1.DefinitionService/CreateDatabase
```

### DropDatabase

Drops a database with all its stores and data, and removes every grant on it
(a database created later with the same name starts with no grants). If the
drop fails, the database and its grants are left as they were. Calls running
on the database's stores at that moment fail with `NOT_FOUND`.

| Request field | Type | |
|---|---|---|
| `name` | string | Required |

Needs: superuser. Errors: `NOT_FOUND`; `FAILED_PRECONDITION` for the default
database.

```zsh
grpcurl $P $H -d '{"name":"shop"}' $ADDR charmego.v1.DefinitionService/DropDatabase
```

### RenameDatabase

Renames a database. Its stores, data and schemas move with it, and so do the
grants: users who could use `name` can use `new_name`, and lose `name`. Grants
on `"*"` are not touched. The server first records the rename in the catalog,
then renames the database, then copies the grants to `new_name` and revokes
them from `name`. A rename that fails midway can only lose access, never grant
it: a rename that did not take effect touches no grants, and a grant move that
fails is finished by the next rename or drop, or when the server next starts.
Once the database is renamed the call succeeds, even if a store failed to
reopen (it is logged, and reopened when the server next starts).

Stores that keep files on disk (journaled `graph` and `graph-olap`, `diskann`)
are closed and reopened under the new name: calls running on them at that
moment may fail with `NOT_FOUND` or `UNAVAILABLE`. Calls on in-memory stores
(`hnsw`, `graph` without journal) succeed and their writes are kept. Any later
call that uses the old name fails with `NOT_FOUND`. Watchers of the old name
get `DATABASE_RENAMED`, then the stream ends.

| Request field | Type | |
|---|---|---|
| `name` | string | Required |
| `new_name` | string | Required |

Needs: superuser. Errors: `INVALID_ARGUMENT` (invalid name, or `new_name`
equal to `name`); `NOT_FOUND` (`name` is missing); `ALREADY_EXISTS`
(`new_name` is taken); `FAILED_PRECONDITION` for the default database;
`UNAVAILABLE` while the server stops.

```zsh
grpcurl $P $H -d '{"name":"shop","new_name":"store2"}' $ADDR charmego.v1.DefinitionService/RenameDatabase
```

### ListDatabases

Lists, sorted, the databases the caller has any grant on (superusers see all).
The request is empty; the response is `names`.

```zsh
grpcurl $P $H $ADDR charmego.v1.DefinitionService/ListDatabases
```

```json
{ "names": ["default", "shop"] }
```

### CreateStore

| Request field | Type | |
|---|---|---|
| `store` | `{database, store}` | Required |
| `engine` | Engine | Optional; unset means the `default_engine` setting (`graph`) |
| `vector_dimension` | uint32 | Vector engines only; 0 means the `vector_dimension` setting (768) |
| `vector_metric` | `METRIC_L2`, `METRIC_COSINE`, `METRIC_INNER_PRODUCT` | Vector engines only; unset means the `vector_metric` setting (cosine) |
| `schema` | Schema | Optional; change it later with `AlterStoreSchema` |

Response: `store` (StoreInfo: `name`, `engine`, `vector_dimension`,
`vector_metric`, `schema`).

Needs: ADMIN on the database. Errors: `ALREADY_EXISTS`; `NOT_FOUND` for a
missing database; `INVALID_ARGUMENT` for a bad schema, or for a vector
dimension or metric on a graph store.

```zsh
# graph store with analytics and a schema
grpcurl $P $H -d '{
  "store": {"database":"shop","store":"products"},
  "engine": "ENGINE_GRAPH_OLAP",
  "schema": {
    "fields": {
      "name":     {"type":"FIELD_TYPE_STRING","required":true},
      "price":    {"type":"FIELD_TYPE_FLOAT"},
      "category": {"type":"FIELD_TYPE_ENUM","values":["drinks","food","kitchen"]}
    },
    "edges": {"min_weight": 0}
  }
}' $ADDR charmego.v1.DefinitionService/CreateStore

# durable vector store with 3-dimensional vectors
grpcurl $P $H -d '{
  "store": {"database":"shop","store":"embeddings"},
  "engine": "ENGINE_DISKANN",
  "vector_dimension": 3,
  "vector_metric": "METRIC_COSINE"
}' $ADDR charmego.v1.DefinitionService/CreateStore
```

### AlterStoreSchema

Replaces a store's schema, or removes it. Every record already in the store
must satisfy the new schema; if any do not, nothing changes and the call
fails with `INVALID_ARGUMENT`, naming up to 5 of the violating records.
Writes to the store during the call either commit before the check (and are
checked) or are rejected by the new schema. Sending the store's current
schema, or no schema to a store that has none, changes nothing and publishes
no event.

| Request field | Type | |
|---|---|---|
| `store` | `{database, store}` | Required |
| `schema` | Schema | Optional; unset removes the schema |

Response: `store` (StoreInfo, as in `CreateStore`).

Needs: ADMIN on the database. Errors: `NOT_FOUND` for a missing database or
store (including one dropped during the call); `INVALID_ARGUMENT` for a bad
schema, an edge rule on a vector store, or records that violate the new
schema. Watchers of the store receive `CATALOG_KIND_STORE_ALTERED` once the
new schema is in effect, so a `DescribeStore` made on the event returns it.
In the rare case where the catalog is saved but the store's schema file
cannot be written, the change still takes effect and is published, and the
call fails with `INTERNAL`; the next server start rewrites the file.

```zsh
grpcurl $P $H -d '{
  "store": {"database":"shop","store":"products"},
  "schema": {"fields": {"name": {"type":"FIELD_TYPE_STRING","required":true}}}
}' $ADDR charmego.v1.DefinitionService/AlterStoreSchema

# remove the schema
grpcurl $P $H -d '{"store":{"database":"shop","store":"products"}}' \
  $ADDR charmego.v1.DefinitionService/AlterStoreSchema
```

### DropStore

Drops a store and deletes its data. Calls running on the store at that moment
fail with `NOT_FOUND`.

| Request field | Type | |
|---|---|---|
| `store` | `{database, store}` | Required |

Needs: ADMIN on the database. Errors: `NOT_FOUND`.

```zsh
grpcurl $P $H -d '{"store":{"database":"shop","store":"products"}}' \
  $ADDR charmego.v1.DefinitionService/DropStore
```

### ListStores

| Request field | Type | |
|---|---|---|
| `database` | string | Required |

Response: `stores`, a list of StoreInfo sorted by name.

Needs: READ on the database. Errors: `NOT_FOUND`.

```zsh
grpcurl $P $H -d '{"database":"shop"}' $ADDR charmego.v1.DefinitionService/ListStores
```

To list stores of every database:

```zsh
for db in $(grpcurl $P $H $ADDR charmego.v1.DefinitionService/ListDatabases | jq -r '.names[]'); do
  echo "== $db"
  grpcurl $P $H -d "{\"database\":\"$db\"}" $ADDR charmego.v1.DefinitionService/ListStores \
    | jq -r '.stores[]? | "\(.name)\t\(.engine)"'
done
```

### DescribeStore

| Request field | Type | |
|---|---|---|
| `store` | `{database, store}` | Required |

Response: `store` (StoreInfo), `record_count` (uint64).

Needs: READ on the database. Errors: `NOT_FOUND`.

```zsh
grpcurl $P $H -d '{"store":{"database":"shop","store":"products"}}' \
  $ADDR charmego.v1.DefinitionService/DescribeStore
```

---

## DataService (DML)

Every RPC needs WRITE on the database. `Insert`, `Upsert` and `Update` take:

| Request field | Type | |
|---|---|---|
| `store` | `{database, store}` | Required |
| `record` | Record | Required (see [Concepts](#concepts)) |

All four RPCs return an empty response.

### Insert

Adds a record. Errors: `ALREADY_EXISTS` if the id is taken;
`INVALID_ARGUMENT` if an edge targets a missing record, for a schema
violation, or for a wrong vector dimension.

```zsh
# graph record
grpcurl $P $H -d '{
  "store": {"database":"shop","store":"products"},
  "record": {"id":"coffee","directed":true,
             "metadata":{"name":"Coffee","price":"12.50","category":"drinks"}}
}' $ADDR charmego.v1.DataService/Insert

# graph record with an edge to an existing record
grpcurl $P $H -d '{
  "store": {"database":"shop","store":"products"},
  "record": {"id":"mug","directed":true,
             "metadata":{"name":"Mug","category":"kitchen"},
             "edges":[{"to":"coffee","weight":1}]}
}' $ADDR charmego.v1.DataService/Insert

# vector record: the id is a number written as text
grpcurl $P $H -d '{
  "store": {"database":"shop","store":"embeddings"},
  "record": {"id":"1","vector":[0.1,0.9,0.0],"metadata":{"sku":"coffee"}}
}' $ADDR charmego.v1.DataService/Insert
```

### Upsert

Inserts the record, or replaces it if the id exists. Same request and errors
as Insert, without `ALREADY_EXISTS`.

```zsh
grpcurl $P $H -d '{
  "store": {"database":"shop","store":"products"},
  "record": {"id":"coffee","directed":true,
             "metadata":{"name":"Coffee","price":"13.00","category":"drinks"}}
}' $ADDR charmego.v1.DataService/Upsert
```

### Update

Replaces an existing record: metadata, direction and edges are all replaced
by the request's. Errors: `NOT_FOUND` if the record is missing, plus Insert's
validation errors.

```zsh
grpcurl $P $H -d '{
  "store": {"database":"shop","store":"products"},
  "record": {"id":"mug","directed":true,"metadata":{"name":"Big mug","category":"kitchen"}}
}' $ADDR charmego.v1.DataService/Update
```

### Delete

| Request field | Type | |
|---|---|---|
| `store` | `{database, store}` | Required |
| `id` | string | Required |

Deleting a graph record also removes the relations pointing to it. Errors:
`NOT_FOUND`.

```zsh
grpcurl $P $H -d '{"store":{"database":"shop","store":"products"},"id":"mug"}' \
  $ADDR charmego.v1.DataService/Delete
```

### Batch

Runs several operations on one store **atomically**: all are applied or none
is. Each operation sees the effects of the ones before it, so a batch can
insert a record and then a second record with an edge to it.

| Request field | Type | |
|---|---|---|
| `store` | `{database, store}` | Required |
| `operations` | list of Operation | Required, 1 to 1000 |

Each Operation sets exactly one of:

| Field | Type | Does |
|---|---|---|
| `insert` | Record | Like Insert |
| `upsert` | Record | Like Upsert |
| `update` | Record | Like Update |
| `delete` | string | Deletes the record with this id, like Delete |
| `check` | Check | Writes nothing; fails the batch unless it holds |

A Check has `id` (required), `exists` (whether the record must exist), and
optionally `match_metadata: true` with `metadata`: the record's metadata must
then equal `metadata` exactly, as `Get` returns it.

Errors: `ABORTED` when a check does not hold; otherwise the codes of the
single RPCs. Messages name the failing operation (`operation 2: ...`).

```zsh
# insert two linked records together
grpcurl $P $H -d '{
  "store": {"database":"shop","store":"products"},
  "operations": [
    {"insert": {"id":"tea","directed":true,"metadata":{"name":"Tea","category":"drinks"}}},
    {"insert": {"id":"teapot","directed":true,"metadata":{"name":"Teapot","category":"kitchen"},
                "edges":[{"to":"tea","weight":1}]}}
  ]
}' $ADDR charmego.v1.DataService/Batch
```

**Safe read-modify-write (compare-and-set).** Two clients that each read a
record, change it and write it back can overwrite each other's change. To
avoid that, send the write together with a check of what you read; if another
client changed the record in between, the batch fails with `ABORTED`. Read
again and retry.

```zsh
# 1. read the current state
grpcurl $P $H -d '{"store":{"database":"shop","store":"products"},"id":"coffee"}' \
  $ADDR charmego.v1.QueryService/Get
# -> metadata {"name":"Coffee","price":"13.00","category":"drinks"}

# 2. write only if it is still what you read
grpcurl $P $H -d '{
  "store": {"database":"shop","store":"products"},
  "operations": [
    {"check": {"id":"coffee","exists":true,"match_metadata":true,
               "metadata":{"name":"Coffee","price":"13.00","category":"drinks"}}},
    {"update": {"id":"coffee","directed":true,
                "metadata":{"name":"Coffee","price":"14.00","category":"drinks"}}}
  ]
}' $ADDR charmego.v1.DataService/Batch
```

---

## QueryService (DQL)

Every RPC needs READ on the database.

### Get

| Request field | Type | |
|---|---|---|
| `store` | `{database, store}` | Required |
| `id` | string | Required |

Response: `record`. Errors: `NOT_FOUND`.

```zsh
grpcurl $P $H -d '{"store":{"database":"shop","store":"products"},"id":"coffee"}' \
  $ADDR charmego.v1.QueryService/Get
```

### Search

| Request field | Type | |
|---|---|---|
| `store` | `{database, store}` | Required |
| `k` | uint32 | Required, 1 to 10000: the maximum number of hits |
| `vector` | float list | Vector stores: required, the query vector |
| `text` | string | Graph stores: records whose metadata contains it, ignoring case; empty matches all |

`vector` and `text` cannot both be set. Response: `hits`, best first, each with
`record` and `distance` (0 for graph stores). In vector stores, hits carry the
id and metadata but not the vector; use `Get` for the vector. Errors:
`FAILED_PRECONDITION` for a vector search on a graph store or a text search on
a vector store.

```zsh
# graph store: text search
grpcurl $P $H -d '{"store":{"database":"shop","store":"products"},"text":"drinks","k":10}' \
  $ADDR charmego.v1.QueryService/Search

# vector store: 5 nearest neighbors
grpcurl $P $H -d '{"store":{"database":"shop","store":"embeddings"},"vector":[0.1,0.8,0.1],"k":5}' \
  $ADDR charmego.v1.QueryService/Search
```

### Count

Returns `count`, the number of records in the store.

```zsh
grpcurl $P $H -d '{"store":{"database":"shop","store":"products"}}' \
  $ADDR charmego.v1.QueryService/Count
```

### List

One page of records in ID order: string order for graph stores, numeric
order for vector stores.

| Request field | Type | |
|---|---|---|
| `store` | `{database, store}` | Required |
| `page_size` | uint32 | 1 to 1000; 0 means 100 |
| `page_token` | string | Empty for the first page, else the previous response's `next_page_token` |

Response: `records` and `next_page_token`, empty on the last page. The token
is opaque; it remembers the last ID returned, so records inserted or deleted
between pages never cause duplicates, and paging always ends. Errors:
`INVALID_ARGUMENT` for a bad `page_size` or a malformed `page_token`.

```zsh
grpcurl $P $H -d '{"store":{"database":"shop","store":"products"},"page_size":50}' \
  $ADDR charmego.v1.QueryService/List
# next page
grpcurl $P $H -d '{"store":{"database":"shop","store":"products"},"page_size":50,"page_token":"<next_page_token>"}' \
  $ADDR charmego.v1.QueryService/List
```

### Graph analytics

The RPCs below need an `ENGINE_GRAPH_OLAP` store (other engines fail with
`FAILED_PRECONDITION`). They run on a snapshot of the store, which is rebuilt
on the first analytic call after a write. They follow outgoing relations;
remember that relations between undirected records go both ways.

#### ShortestPath

The path of least total edge weight, computed with parallel Delta-Stepping.

| Request field | Type | |
|---|---|---|
| `store` | `{database, store}` | Required |
| `source`, `target` | string | Required |
| `delta` | double | Optional bucket width, finite and not negative; 0 means the mean positive edge weight |
| `workers` | uint32 | Optional, at most 1024; 0 means one per CPU |

Response: `nodes` (source to target, both included) and `cost`. Errors:
`NOT_FOUND` if a node is missing or the target is unreachable;
`FAILED_PRECONDITION` if the search meets a negative edge weight.

```zsh
grpcurl $P $H -d '{"store":{"database":"shop","store":"products"},"source":"mug","target":"coffee"}' \
  $ADDR charmego.v1.QueryService/ShortestPath
```

```json
{ "nodes": ["mug", "coffee"], "cost": 1 }
```

#### BreadthFirst

Hop distance from `source` to every reachable node.

| Request field | Type | |
|---|---|---|
| `store` | `{database, store}` | Required |
| `source` | string | Required |
| `max_depth` | uint32 | Optional; 0 means unlimited |

Response: `depths`, a map from node id to hop count (the source is 0).
Errors: `NOT_FOUND` for a missing source.

```zsh
grpcurl $P $H -d '{"store":{"database":"shop","store":"products"},"source":"mug","max_depth":2}' \
  $ADDR charmego.v1.QueryService/BreadthFirst
```

#### PageRank

Node importance by random walks; edge weights are ignored.

| Request field | Type | |
|---|---|---|
| `store` | `{database, store}` | Required |
| `damping` | double | Optional, in (0, 1); 0 means 0.85 |
| `max_iterations` | uint32 | Optional, at most 10000; 0 means 100 |
| `tolerance` | double | Optional; 0 means 1e-6 |
| `top` | uint32 | Optional: return only the best `top` scores; 0 means all |

Response: `scores` (`id`, `value`; highest first; values sum to 1),
`iterations`, `converged`.

```zsh
grpcurl $P $H -d '{"store":{"database":"shop","store":"products"},"top":5}' \
  $ADDR charmego.v1.QueryService/PageRank
```

#### TopByDegree

The nodes with the most edges.

| Request field | Type | |
|---|---|---|
| `store` | `{database, store}` | Required |
| `k` | uint32 | Required, 1 to 10000 |
| `direction` | `DIRECTION_OUT` or `DIRECTION_IN` | Required |

Response: `scores` (`id`, `value` = edge count), highest first.

```zsh
grpcurl $P $H -d '{"store":{"database":"shop","store":"products"},"k":3,"direction":"DIRECTION_IN"}' \
  $ADDR charmego.v1.QueryService/TopByDegree
```

#### ConnectedComponents

Groups of nodes linked by relations in either direction. Response:
`components`, each with `ids`, largest first.

```zsh
grpcurl $P $H -d '{"store":{"database":"shop","store":"products"}}' \
  $ADDR charmego.v1.QueryService/ConnectedComponents
```

#### CountBy

Node counts per value of a metadata field; nodes without the field are not
counted.

| Request field | Type | |
|---|---|---|
| `store` | `{database, store}` | Required |
| `field` | string | Required |

```zsh
grpcurl $P $H -d '{"store":{"database":"shop","store":"products"},"field":"category"}' \
  $ADDR charmego.v1.QueryService/CountBy
```

```json
{ "counts": { "drinks": "1", "kitchen": "1" } }
```

---

## ControlService (DCL)

Every RPC needs a superuser, except `ChangePassword` on the caller's own
account. Users and grants are saved in `data/users.json`; passwords are stored
only as salted hashes.

### CreateUser

| Request field | Type | |
|---|---|---|
| `username` | string | Required, a valid name |
| `password` | string | Required, 8 to 1024 bytes |
| `superuser` | bool | Optional |

A new user has no grants. Errors: `ALREADY_EXISTS`; `INVALID_ARGUMENT`.

```zsh
grpcurl $P $H -d '{"username":"bob","password":"bob-password"}' \
  $ADDR charmego.v1.ControlService/CreateUser
```

### DropUser

Removes a user and ends their sessions at once.

| Request field | Type | |
|---|---|---|
| `username` | string | Required |

Errors: `NOT_FOUND`; `FAILED_PRECONDITION` for the last superuser.

```zsh
grpcurl $P $H -d '{"username":"bob"}' $ADDR charmego.v1.ControlService/DropUser
```

### ChangePassword

Sets a new password and ends the user's other sessions (the caller's own
session stays valid).

| Request field | Type | |
|---|---|---|
| `username` | string | Required |
| `new_password` | string | Required, 8 to 1024 bytes |

Needs: superuser, or the caller's own username. Errors: `NOT_FOUND`;
`INVALID_ARGUMENT`.

```zsh
grpcurl $P $H -d '{"username":"admin","new_password":"a-better-password"}' \
  $ADDR charmego.v1.ControlService/ChangePassword
```

### ListUsers

Response: `users`, sorted by name, each with `username`, `superuser` and
`grants` (`database`, `privilege`).

```zsh
grpcurl $P $H $ADDR charmego.v1.ControlService/ListUsers
```

### Grant

Sets a user's privilege on a database, replacing any earlier grant on it.
Takes effect on the user's next call; there is no need to log in again.

| Request field | Type | |
|---|---|---|
| `username` | string | Required |
| `grant.database` | string | Required: a database name or `"*"` |
| `grant.privilege` | Privilege | Required |

Errors: `NOT_FOUND` for a missing user. Granting on a database that does not
exist yet is allowed.

```zsh
grpcurl $P $H -d '{"username":"bob","grant":{"database":"shop","privilege":"PRIVILEGE_WRITE"}}' \
  $ADDR charmego.v1.ControlService/Grant

# read access to every database
grpcurl $P $H -d '{"username":"bob","grant":{"database":"*","privilege":"PRIVILEGE_READ"}}' \
  $ADDR charmego.v1.ControlService/Grant
```

### Revoke

Removes a user's grant on one database (or on `"*"`). A user with grants on
both a database and `"*"` keeps the stronger one until both are revoked.

| Request field | Type | |
|---|---|---|
| `username` | string | Required |
| `database` | string | Required: a database name or `"*"` |

Errors: `NOT_FOUND` if the user is missing or has no grant on that database.

```zsh
grpcurl $P $H -d '{"username":"bob","database":"shop"}' \
  $ADDR charmego.v1.ControlService/Revoke
```

## MonitorService

### Health

Needs no token. Response: `status` (`SERVING_STATUS_SERVING`, or
`SERVING_STATUS_NOT_SERVING` once a graceful stop has begun), `version` (the
server's module version, `devel` for a development build) and
`uptime_seconds`.

```zsh
grpcurl $P $ADDR charmego.v1.MonitorService/Health
```

### Stats

Needs the superuser.

| Response field | |
|---|---|
| `uptime_seconds` | Seconds since the server started |
| `open_connections`, `max_connections` | Client connections open now, and the `max_connections` setting |
| `rpcs_in_flight` | Unary calls running now |
| `methods` | Per method (e.g. `/charmego.v1.QueryService/Search`), sorted by name: `calls` and `errors` (status not OK) since start; `calls_last_minute`, `mean_ms_last_minute` and `p99_ms_last_minute` over the last 60 seconds |
| `runtime` | `goroutines`, `heap_in_use_bytes`, `sys_bytes`, `gc_count` |
| `databases` | Per database, sorted by name: `stores` and `records` |
| `watch_streams` | Open `Watch` streams |

Only unary calls are counted in `methods`. The p99 is the upper bound of the
latency bucket holding the 99th percentile; the bounds, in milliseconds, are
0.1, 0.25, 0.5, 1, 2.5, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000 and
infinity (a p99 above 5 s is reported as `Infinity`). It is 0 when the method
had no call in the last minute.

```zsh
grpcurl $P $H $ADDR charmego.v1.MonitorService/Stats
```

### Watch

A server stream of committed changes.

| Request field | Type | |
|---|---|---|
| `database` | string | A database (needs READ on it), or empty for the catalog feed (any valid session) |
| `stores` | string list | Only these stores of the database; empty means all. Must be empty for the catalog feed |

The first message is `ready`: every change committed after it is delivered.
Load the current state (with `List`) after `ready`, then apply the changes.
Each later message has one of:

- `change`: `store`, `kind`, `id`, `record` (the record after the write;
  unset for `CHANGE_KIND_DELETE`), `batch_id` (shared by the changes of one
  `Batch`, else 0) and `time_unix_ms`. Kinds: `CHANGE_KIND_INSERT`,
  `CHANGE_KIND_UPSERT`, `CHANGE_KIND_UPDATE`, `CHANGE_KIND_DELETE`. In graph
  stores, a write that changes the stored edges of other records (an
  undirected edge is mirrored on its target; deleting a node removes the
  edges pointing to it) also reports each of those records as
  `CHANGE_KIND_UPDATE`.
- `catalog`: `kind`, `database`, `store`, `new_name`, `time_unix_ms`. A database watch
  receives `CATALOG_KIND_STORE_CREATED`, `CATALOG_KIND_STORE_ALTERED` (a
  store's schema changed) and `CATALOG_KIND_STORE_DROPPED` for its stores (the stream continues) and `CATALOG_KIND_DATABASE_DROPPED` for
  itself, or `CATALOG_KIND_DATABASE_RENAMED` (`database` is the old name,
  `new_name` the new one) when it is renamed. The catalog feed receives
  `CATALOG_KIND_DATABASE_CREATED`, `CATALOG_KIND_DATABASE_DROPPED` and
  `CATALOG_KIND_DATABASE_RENAMED` (the caller must be able to read the old
  or the new name: the grants move while the event is sent) for the databases the caller may read when
  the event is sent (superusers: all), and `CATALOG_KIND_ACCESS_CHANGED`
  when the caller's own grants change: reload what you may see. Because a
  database's grants are removed before it is dropped, only superusers and
  users with a `"*"` grant see its `DATABASE_DROPPED` on the catalog feed;
  the others get `ACCESS_CHANGED`.

`sequence` is reserved and always 0. Changes of one store arrive in commit
order; there is no resume, so after the stream ends, reload and watch again.

The stream ends with:

| Code | When |
|---|---|
| `PERMISSION_DENIED` | No READ on the database at the start, or the grant was revoked (re-checked every 5 seconds) |
| `UNAUTHENTICATED` | The session ended (logout, password change, user dropped or expired; re-checked every 5 seconds) |
| `NOT_FOUND` | The database is missing, or was dropped or renamed: the stream sends `DATABASE_DROPPED` or `DATABASE_RENAMED`, then ends |
| `RESOURCE_EXHAUSTED` | The client fell behind: more than 1024 events were waiting for it. Reload and watch again |
| `UNAVAILABLE` | The server is stopping. A stream blocked sending to a client that does not read cannot see the stop; `GracefulStop` then finishes only when `Stop` is called, for example after the caller's grace period |
| `UNIMPLEMENTED` | The server runs without a change feed |

The 1024-event limit applies per commit too: one commit that touches more
than 1024 records (for example a `Batch` of 1000 graph inserts with undirected edges, or deleting a graph
node with more than 1023 neighbors, each reported as an `UPDATE`) makes every
subscriber of that store fall behind at once, so all of them end with
`RESOURCE_EXHAUSTED` and must reload.

```zsh
grpcurl $P $H -d '{"database":"shop","stores":["products"]}' \
  $ADDR charmego.v1.MonitorService/Watch
# catalog feed
grpcurl $P $H -d '{}' $ADDR charmego.v1.MonitorService/Watch
```

---

## Error codes

| Code | Meaning |
|---|---|
| `UNAUTHENTICATED` | Wrong user or password; missing, unknown or expired token |
| `PERMISSION_DENIED` | The caller lacks the privilege the call needs |
| `INVALID_ARGUMENT` | The request breaks the contract or the store's schema; nothing changed |
| `NOT_FOUND` | Missing database, store, record, user, grant, or no path between nodes. Also returned when a store or database is dropped while a call on it is running |
| `ALREADY_EXISTS` | Duplicate database, store, record id or user |
| `ABORTED` | A `Batch` check did not hold: the record changed since it was read. Read again and retry |
| `FAILED_PRECONDITION` | The store's engine cannot do this (e.g. analytics on a non-OLAP store, edges in a vector store); negative weight in a shortest path; dropping the default database or the last superuser |
| `RESOURCE_EXHAUSTED` | The request is larger than `max_receive_message_length`; a `Watch` client fell more than 1024 events behind |
| `UNAVAILABLE` | The server or store is shutting down |
| `INTERNAL` | An unexpected server error; details are in the server log only |

## Using the API from Go

The generated client lives in
`github.com/fredcamps/charmego/internal/server/gen/charmego/v1`. Because it is
under `internal/`, only code inside this module can import it.

```go
package main

import (
	"context"
	"fmt"
	"log"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"

	pb "github.com/fredcamps/charmego/internal/server/gen/charmego/v1"
)

func main() {
	conn, err := grpc.NewClient("127.0.0.1:9090", grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		log.Fatal(err)
	}
	defer conn.Close()

	login, err := pb.NewAuthServiceClient(conn).Login(context.Background(),
		&pb.LoginRequest{Username: "admin", Password: "rootadmin"})
	if err != nil {
		log.Fatal(err)
	}
	ctx := metadata.AppendToOutgoingContext(context.Background(), "authorization", "Bearer "+login.GetToken())

	store := &pb.StoreRef{Database: "shop", Store: "products"}
	_, err = pb.NewDataServiceClient(conn).Insert(ctx, &pb.InsertRequest{
		Store:  store,
		Record: &pb.Record{Id: "tea", Directed: true, Metadata: map[string]string{"name": "Tea", "category": "drinks"}},
	})
	if err != nil {
		log.Fatal(err) // status.Code(err) gives the gRPC code
	}

	got, err := pb.NewQueryServiceClient(conn).Get(ctx, &pb.GetRequest{Store: store, Id: "tea"})
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(got.GetRecord().GetMetadata())
}
```

Clients in other languages can generate code from the proto file with their
own protobuf tooling.
