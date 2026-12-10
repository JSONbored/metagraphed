# ADR 0030 — The archive tier: every block since genesis, indexed, and kept current

- **Status:** Superseded by [0033](0033-one-database.md)
- **Date:** 2026-11-29
- **Amends:** [0029](0029-the-database-rebuilt.md) §7 (hot and cold) and §10
  (phase 8 moves first for the chain core).
- **Relates to:** [0028](0028-public-private-repo-boundary.md),
  indexed Parquet history (retired with its reader; ADR 0033)

## Context

Metagraphed is a block explorer, an API and an MCP server. A block explorer
answers for every block, extrinsic and event since genesis, and for the state
derived from them, not for a recent window.

The previous deployment held that history in an object-store lakehouse: Parquet
tables with page indexes and hash shards, read by `src/indexed-parquet.ts`.
That store was retired with the hosting it lived on and was not copied. ADR 0029
rebuilds the data from the chain, and its §7 puts the newest days in PostgreSQL
and everything older in a Parquet cold tier written in phase 8. Until that tier
exists, the chain core holds only its hot window, so every route answers from
days of history and declines the rest.

Measured on 2026-11-29:

| Fact                                                                      | Value                                        |
| ------------------------------------------------------------------------- | -------------------------------------------- |
| Chain height                                                              | about 9.61 M blocks                          |
| Raw extrinsics per block, sampled every 5% of history                     | 11 B at genesis; 2.7–26 KB, mean about 10 KB |
| Raw `System.Events` per block, same sample                                | 17 B at genesis; 0.2–7 KB, mean about 3 KB   |
| Raw history, extrinsics and events                                        | about 125 GB                                 |
| Database volume growth per backfilled block (chain core, indexes and WAL) | about 85 KB                                  |
| Public archive endpoint, two decoders                                     | about 4 blocks per second                    |

At 85 KB a block, all of history in PostgreSQL is about 800 GB. That is the
wrong shape: those bytes are B-tree indexes and row overhead over data read once
a block. As compressed columns the same history is a small fraction of its raw
size. At the public endpoint's rate a backfill to genesis takes about 28 days.

## Decision

### 1. Two tiers, one model

The chain core keeps one model (ADR 0029 §4) in two physical tiers, and every
row lives in exactly one of them.

| Tier    | Holds                                                                                                                        | Store                                                                               |
| ------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Hot     | every block header since genesis; extrinsics, events and the account index for the newest 30 days; every typed `state` table | PostgreSQL, partitioned by network and 50,400-block range                           |
| Archive | extrinsics, events and the account index for every sealed partition older than the hot window                                | Parquet in the deployment's object storage, one object set per family per partition |

Headers stay hot: about 150 bytes a block, 1.5 GB for all of history, and they
are what block lists, timestamps and hash lookups resolve against. The window
(`CHAIN_HOT_WINDOW_DAYS`, 30) is a setting, raised only against measured
partition bytes.

### 2. The archive format

One partition is 50,400 blocks, the hot tier's own range, so a partition seals
whole. Per network, family and partition:

- **Data:** Parquet, rows sorted by `(block_number, index)`, ZSTD, dictionary
  encoding for kinds, calls and accounts. Row groups of at most 32 MiB
  uncompressed, so the reader's decoded-memory budget holds (see
  indexed Parquet history (retired with its reader; ADR 0033)).
- **Page index:** the physical index `scripts/build-parquet-page-index.ts`
  already builds (schema `schemas-src/artifacts/parquet-page-index.ts`), stored
  beside each object.
- **Hash shards:** extrinsic hashes in the generation-scoped 40-byte shard
  format `findHistoryHash` reads, prefix = the hash's first three hex digits.
- **Account shards:** per account, the partitions and row ranges its rows occupy,
  so an account timeline reads only the row groups that hold it, newest first.
- **Columns:** the typed core's own (ADR 0029 §4). Addresses are 32-byte keys,
  never SS58 text; amounts are integers in rao, never floats; time is the block's
  own `produced_at`.

`ops.cold_segments` is the manifest: network, family, partition, object key,
SHA-256, bytes, rows, block range and generation. A partition's objects, page
indexes and shards are all published before its manifest row; readers trust only
manifest rows.

### 3. Writing: sealing, then dropping

A **sealer** lane runs beside the producer. For each partition whose last block
is finalized, older than the hot window and fully covered (`chain.coverage`), it:

1. reads the partition's rows from PostgreSQL in key order;
2. writes the Parquet objects, page indexes and shards;
3. reads them back and checks each family's row count and a digest of its rows
   against the database;
4. inserts the manifest rows in one transaction with the partition's
   `chain.coverage` record moving to the archive;
5. detaches and drops the partition (`chain.drop_partitions_below`).

A failed step leaves the partition hot and the manifest unchanged; the next pass
retries it. Nothing is dropped before step 4 commits.

### 4. Filling: a backfill to genesis under backpressure

The producer's backfill runs newest first to block 0. It writes partitions into
the hot tier, and the sealer drains them. The backfill pauses while unsealed
partitions beyond the window exceed a bound (two partitions), so the database
holds at most the window plus that bound, whatever the backfill's speed.

The source for the backfill and the live follower is the operator's own archive
node, reached privately. It stores every finalized block's body and events from
genesis, so a block is a read rather than a recomputation, and the backfill's
rate is set by decoding, not by a public endpoint's work limit. The public
archive remains the fallback.

Old runtimes decode with their own metadata: the producer resolves each block's
spec version and decodes with that version's metadata, as the live lane already
does across spec ranges.

### 5. Reading: hot, then archive, by block range

Each chain-core reader resolves its block range against `chain.coverage` and the
manifest. It reads the hot tier for the part inside the window and the archive
for the part below, through one data-access module per family
(`src/db/chain-archive.ts`), under the shared read budget. A missing, changed or
over-budget object is a declined read, never an empty one. Completeness claims
read coverage and manifest, never `max(block_number)`.

- Block detail and lists: headers hot; extrinsics and events from the tier that
  holds the block.
- Extrinsic by hash: hot index, then the hash shards.
- Account timelines and aggregates: hot rows, then the account shards newest
  first, stopping at the page.
- Windowed aggregates over the archive: computed by the projection lanes on a
  schedule, never per request.

### 6. State over time

The typed `state` tables (ADR 0029 phases 2–5) carry validity ranges in
PostgreSQL; they are compact and stay hot. Their history before the producer
started is filled from the archive node by reading each family's storage at
epoch boundaries, oldest to newest, through the same sync routes the live lanes
use.

### 7. Ongoing operation

- The live follower writes the newest block; the sealer seals one partition a
  week, about 50,400 blocks after it fills.
- The archive is derived data: the chain is its source of truth, and a lost
  object is rebuilt by re-sealing its range from the archive node. Object-store
  replication protects it; it needs no separate backup.
- Budgets are set from measurements, not estimates: the first sealed partitions
  record bytes per family per block, and the object-store quota derives from
  them.

## Consequences

- Every route that today declines below the hot window answers for all of
  history once its range is sealed and its reader falls through.
- The database stays bounded: headers for all of history plus a 30-day window,
  about 20 GB at today's rates, instead of hundreds.
- The archive is expected near its raw size, about 125 GB; the first sealed
  partitions measure it, and the object-store quota derives from that.
- Phase 8 of ADR 0029 lands first for the chain core. The D1 deletions it also
  lists keep their own schedule.

## Work, in order

1. Private access to the operator's archive node from the producer.
2. Migration: `ops.cold_segments`, the coverage move from hot to archive, and the
   hot-window setting.
3. The sealer, writing Parquet, page indexes and shards, with its read-back.
4. The archive readers behind every chain-core route, and the shard formats for
   accounts.
5. The backfill to genesis, with its backpressure.
6. State history from the archive node, family by family.

## Amendment, 2026-11-29: what the first build does differently

Building the archive tier exposed four constraints the decision above did not
know about. The format and the readers are unchanged; how objects get there
changed.

1. **History does not pass through PostgreSQL.** Backfilling every block into
   the hot tier and then sealing it writes each block's ~85 KB to the WAL, and
   the WAL is archived as backups. For all of history that is hundreds of GB of
   churn through a backup store sized for the database itself. The producer
   instead posts old partitions straight to the archive route
   (`/api/v1/internal/archive-sync/{head,blocks}`), newest partition first and
   ascending within one. The application cuts them into parts at block-boundary
   checkpoints (`src/archive-history-spool.ts`) and seals each partition into its
   four generations (`src/archive-history-sealer.ts`). The hot tier keeps its
   window, filled by the existing backfill, and seals from PostgreSQL only as the
   window moves.
2. **The application holds no object-store credential.** Every object leaves
   through a spool directory as an ordered set (`set.json`, then `READY`). The
   deployment's uploader publishes each set in order, verifies each object's
   MD5 and writes `DONE`. Reads of published history go through the store's
   credential-free HTTP origin (`src/archive-history-origin.ts`), and only
   `metagraph/indexed-history/` keys route there.
3. **The manifest is the selection the readers already read.** Each table's
   `current.json` and its generations' manifests are the record of what is
   archived, so no `ops.cold_segments` table or migration is needed. Selections
   publish after their generations, behind the uploader's `DONE`. A fifth
   segment merges the adjacent pair with the fewest rows by rewriting only their
   indexes; parts are never rewritten, and the hash index merges one prefix at a
   time.
4. **Parts are written with `hyparquet-writer`.** The readers bound row groups
   at 512 rows, and DuckDB's writer cannot cut a row group below one 2,048-row
   vector.
