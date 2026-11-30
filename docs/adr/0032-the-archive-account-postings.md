# ADR 0032 — The archive's account postings: the rows stay in Parquet, postings name their row groups

- **Status:** Superseded by [0033](0033-one-database.md)
- **Date:** 2026-11-30
- **Supersedes:** [0031](0031-the-archive-account-index.md) (its feeds)
- **Amends:** [0030](0030-the-archive-tier.md) (its account shards)

## Context

ADR 0031 gave every sealed partition its own packed account feed: each
account_events row written once per view (up to 13), sorted by token. Its
estimate was about 40 thousand lines a token-prefix bucket and 1 GB of packs a
partition.

The first partition the fleet built measured otherwise. Partition 189 (blocks
9,525,600 to 9,575,999) holds 8,657,901 account rows, about 172 a block, so a
bucket holds about 340 thousand lines. Building one shard's packs took the api
past its 4 GiB memory bound, and the restarts that followed were outages. At
that size the feeds would be several GB a partition: far past the archive
bucket's quota at genesis, for a copy of rows the archive already holds.

## Decision

1. **The rows stay in Parquet.** A sealed partition's account_events parts,
   with their page indexes, are the only copy. Nothing re-encodes a row.
2. **Postings per partition.** For each token a row carries — the account as
   hotkey (`h:`), as coldkey (`c:`), as either (`a:`), the event kind (`k:`)
   and the subnet (`n:`) — the row groups (512 rows) that hold it. Version 2
   adds an account's events of one kind on each side (`H:`, `C:`) and one
   kind's events in one subnet (`K:`), so a selector by side and kind reads
   only the row groups that hold that kind. A partition indexed by an earlier
   version is indexed again, its entry readable until replaced; the Bloom
   groups prune by the tokens every version holds.
   - Every account token also keeps its totals per (kind, subnet): count,
     first and last block and time, TAO and alpha sums.
   - Tokens are keyed by SHA-256, packed in 4,096 gzipped JSON shards by the
     key's first three digits, in one object. Its manifest holds every shard's
     offset and the parts the row groups belong to.
3. **Built from the published parts.** A background run indexes every sealed
   partition without postings, newest first. It reads the partition's parts a
   slice at a time and checks the census against the partition's rows. The
   same path serves a partition sealed a minute ago and one sealed before the
   builder ran, and its memory is bounded by the partition's distinct tokens,
   not its rows. A partition that cannot be indexed yet holds none older.
4. **The index and Bloom groups stay as ADR 0031 has them.** The index names
   each partition's postings; the Bloom filters are over posting tokens.
5. **Reads.**
   - Above the newest contiguous run, the chain core answers.
   - Below it, a selector's token picks candidate partitions from the Bloom
     groups. Each candidate's shard names its row groups, which are read newest
     first through the page indexes and filtered as the SQL predicate filters.
     A selector with no token (all accounts, no kind or subnet) reads every
     row group.
   - A selector's stream ends at its first row below its block or time window.
   - An account's lifetime groups (the account summary) fold the totals and
     the chain core's rows above them, reading no rows.
   - The page, aggregate and labelling rules are ADR 0031's.

## Consequences

- **The archive holds account rows once.** Postings are a fraction of the
  parts: a token and a short list of row-group deltas.
- **A read touches only the row groups it needs.** A sparse account costs the
  Bloom reads, one shard range a candidate partition, and its row groups. The
  summary reads one shard range a partition.
- **The feed format stays the retained copy's.** Nothing in the archive writes
  it; ADR 0031's builder and its spills are removed.
