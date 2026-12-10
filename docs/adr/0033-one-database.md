# ADR 0033 — One database: every chain family from genesis in PostgreSQL, compressed in place

- **Status:** Accepted
- **Date:** 2026-11-30
- **Supersedes:** [0030](0030-the-archive-tier.md),
  [0032](0032-the-archive-account-postings.md) (and with them what remained
  of [0031](0031-the-archive-account-index.md))
- **Amends:** [0029](0029-the-database-rebuilt.md) §7 (hot and cold) and §10
  (phase 8)
- **Implemented:** 2026-12-10. Coverage reached genesis for blocks,
  extrinsics, events and account events, and every block, extrinsic, event
  and account read answers from PostgreSQL alone; the archive tier's code
  (decision 5: its sync route, spool, sealer, selections, postings, Bloom
  groups and feed readers) is removed.

## Context

ADR 0030 kept a 30-day window of extrinsics, events and the account index in
PostgreSQL and sealed every older partition into indexed Parquet in object
storage, with its own selections, page indexes, account postings and Bloom
groups. It worked, and it split one dataset across two stores with two read
paths, two writers and a seam between them that every reader has to respect.
Each object-store read costs a round trip, and an archive block page made 59
of them.

The chain core measured a few hundred KB a block uncompressed (about 25 GB
for its first ~80,000 blocks), so all of history uncompressed would be on the
order of a terabyte. That, not a second store, is what needs solving.

## Decision

1. **One store.** `chain.blocks`, `chain.extrinsics`, `chain.events` and
   `chain.account_events` hold every block from genesis to head in the one
   PostgreSQL database. Nothing else holds chain history.
2. **Compressed in place.** extrinsics, events and account_events are
   TimescaleDB hypertables on `block_number`, one chunk per 50,400 blocks. A
   chunk behind the newest two moves into the columnstore: segmented by
   network, ordered newest first, with bloom sparse indexes on the keys routes
   look rows up by (extrinsic hash, signer, call, event kind, coldkey,
   hotkey) and min/max on netuid. Tables, columns, keys and the views over
   them keep their names, so readers and the writer are unchanged. blocks stays
   an ordinary table: one row a block, keyed by its hash too.
3. **Filled from the chain.** The producer's backfill walks the chain core's
   coverage down to genesis from the operator's own archive node. Coverage is
   the completeness claim, as before.
4. **No retention.** Nothing drops a range of history:
   `chain.drop_partitions_below` is removed.
5. **The archive tier retires** once coverage reaches genesis and each chunk's
   census matches the chain: its spool, sealer, selections, postings, Bloom
   groups and readers, and the objects they wrote.

## Consequences

- One read path. A block, extrinsic, event or account page is SQL over one
  database, with no seam and no object-store round trips.
- Storage is what the columnstore makes of the rows. The measurement per
  family, compressed and not, replaces ADR 0029 §7's estimates.
- A lookup on a compressed chunk prunes by its bloom filters and decompresses
  only the batches that may match, so a sparse account's history costs a scan
  of batch metadata across chunks. If measurement shows that too slow, a
  per-account chunk directory narrows it, in SQL, in the same database.
- Migration 0063 recreates the three fact tables as hypertables and lets the
  backfill re-read the window 0057's partitions held, rather than rebuilding
  every index inside one transaction.
- TimescaleDB is created by the deployment as the superuser (it is not a
  trusted extension), and its columnstore policy runs as a role that can log
  in, since the schema owner cannot.
