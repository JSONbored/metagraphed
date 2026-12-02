# PostgreSQL semantic index

`createPgSemanticIndex(runtime, options)` supplies the explicit `SEMANTIC_INDEX`
capability consumed by embedding synchronization, semantic search and `/ask`.
The capability uses the process-owned PostgreSQL pool and the `search` schema
(`0029_search_index.sql`, with its vectors moved onto pgvector's `vector` type
by `0069_search_pgvector.sql`). It does not start a service or own pool
shutdown.

Index identity includes its name, embedding model and dimensions. Opening an
existing index with different settings fails. A separate name is required for
a new model or embedding shape. The configured capacity is checked against the
durable row count when opened; database triggers maintain that count and enforce
the limit during concurrent writes. A failed batch rolls back its earlier writes.

Vectors use finite float32 values and exact cosine ranking (pgvector's
`cosine_distance`) with a deterministic ID tie order. A zero vector scores zero.
An index holds at most 10,000 vectors of at most 4,096 dimensions, so a full
ranked scan answers in milliseconds: at the cap of 10,000 vectors of 768
dimensions the pgvector CI job measures it (`semantic-index-capacity:`) and
checks its ranking against 0029's formula. The extension is created by the
deployment as the superuser and lives in schema `public`, which no source
`search_path` names, so every use is schema-qualified.

The adapter accepts the application's current query contract: top K from 1 to
20, optional `type` equality or allow-list filtering, optional returned values,
and all or no metadata. It preserves serialized metadata text, including NUL
escapes, and stores the filter field separately because PostgreSQL JSON field
access rejects those escapes. Metadata values are checked on writes and reads:
strings, numbers, booleans, string arrays and the application's existing null
values are supported. Upsert and delete batches accept at most 100 IDs.
Nonempty namespaces and indexed-only metadata are rejected explicitly.

The index is the only one the application reads; a malformed selected
capability fails rather than falling back. Embedding and answer generation
use the separately supplied `AI_INFERENCE` capability (docs/native-inference.md),
whose embedding model must agree with the index configuration. A new index
starts empty and is filled by the embedding sync, which runs at its daily 03:37
slot or whenever its schedule is marked pending.

The pgvector integration job covers ranking, metadata preservation, concurrent
capacity enforcement, transaction rollback, model isolation, the carry-across
from 0029 and the ordinary embedding-sync/semantic-search callers.
