# ADR 0031 — The archive's account index: one feed per partition, pruned by Bloom filters

- **Status:** Superseded by [0032](0032-the-archive-account-postings.md) (its feeds)
- **Date:** 2026-11-29
- **Amends:** [0030](0030-the-archive-tier.md) (its account shards)
- **Relates to:** [0029](0029-the-database-rebuilt.md) §7

## Context

An account's timeline and its summary read the **account feed**: a packed tree
of tokens per `account_events` generation (`src/history-feed-tree.ts`,
`src/history-account-feed.ts`). A token is a selector's key (side, account,
kind, netuid), the row's descending (time, block, event) order and its physical
identity. Each row yields up to 13 tokens.

The readers bind one feed to each **selected** generation, and a selection holds
at most four segments: a fifth merges the adjacent pair with the fewest rows.
The archive tier (ADR 0030) seals 50,400-block partitions newest first and
merges as it goes. Measured at the fleet's chain core on 2026-11-29:

| Fact                                  | Value                              |
| ------------------------------------- | ---------------------------------- |
| Account events per block              | about 20–30                        |
| Account events per partition          | about 1.2 M                        |
| Feed entries per partition (≤ 13/row) | about 10 M; 4–6 GB raw, ~1 GB gzip |
| Partitions to genesis                 | about 190                          |

A feed bound to merged segments is rewritten at every merge level, about
log₂ of the partition count per row, all of it in the serving process. That
churn is the cost to design out.

## Decision

1. **One immutable feed per sealed partition.** The spool spills each
   checkpoint's projected entries into 256 token-prefix buckets and, when the
   partition seals, builds the feed under that partition's own generation
   (`…/generations/<sealed>/accounts/v1/`) in the format the readers already
   validate. A selection merge never touches it.
2. **Partition pruning by Bloom filter.** For every partition, a filter over its
   distinct keys (10 bits a key, about 1% false positives), split into 256
   blocks by the key's first byte. Blocks are grouped by 16 consecutive
   partitions into one object per (group, prefix byte). A full group is
   immutable; only the newest group's 256 objects are rewritten when a
   partition joins it. Keys are SHA-256 digests, so the filter's probe
   positions come from the key's own bytes.
3. **A feed index.** `…/account_events/accounts/current.json` lists every
   partition with a feed (its block range and manifest) and every Bloom group.
   It is written after the sets it names, so it never points at an
   unpublished object.
4. **Reads.**
   - Above the archive's read seam (`ICEBERG_BLOCKS_MAX`), the chain core's
     `account_event_rows` answers.
   - At or below it, a selector's key picks its candidate partitions from one
     cached Bloom object per group: about 12 reads for all of history. Each
     candidate's feed then streams newest first, merged by physical identity,
     as the readers merge today.
   - A page stops at its limit; an aggregate folds every candidate within its
     budget.
   - A partition in range without a feed makes the answer the chain core's
     window, labelled, never a silent gap.
   - This replaces the D1 hot bridge and the source-ceiling dependency for
     account reads.
5. **Backfill.** A sealed partition without a feed gets one from its
   published parts, read in file order, so its lines are the ones a whole
   live spill holds: one sealed before the builder ran, one the builder
   joined part way through (a spill starts only at a partition's first row),
   and one whose spill misses a row ordinal, which the entry census of 1 to
   13 a row cannot see. Newest first, so a newest-first page meets a gap as
   late as possible.

## Consequences

- **Write once.** Every entry is written once: about 1 GB of packs per
  partition, about 190 GB to genesis, inside the archive bucket's quota. Bloom
  objects add about 1.25 MB per partition.
- **Bounded reads.** A sparse account costs the Bloom reads plus one tree
  descent per partition it appears in, not one per partition in history. A
  busy key (the all-accounts views behind subnet events and sudo) fills its
  page from the newest partitions.
- **The sealing cost moves to the spool.** Each partition's build sorts its
  buckets (about 40 thousand lines each) and gzips its pages in the background.
  The figures above are to be re-measured on the fleet before the reader
  switches.

## Work, in order

1. The per-partition feed builder, behind `ARCHIVE_ACCOUNT_FEEDS` (#13346).
2. Bloom groups and the feed index, written by the builder.
3. The reader: chain core above the seam, pruned partition feeds below it.
4. The backfill of partitions sealed without a feed.
