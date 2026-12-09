# ADR 0028 — The public/private repo boundary: what lives where, and the test that decides

- **Status:** Accepted · amended 2026-12-08: the private side is now one
  operations repository, and `metagraphed-infra` is retired (see
  [Amendment](#amendment-2026-12-08-one-private-operations-repository))
- **Date:** 2026-08-07
- **Supersedes:** [0016](0016-indexer-rs-consolidation.md) (indexer-rs consolidation)
- **Relates to:** metagraphed-infra#343 phase 4, metagraphed-infra#374

## Context

Metagraphed serves chain data through the native PostgreSQL application described
in [ADR 0029](0029-the-database-rebuilt.md) and [ADR 0033](0033-one-database.md).
The public repository defines the response contracts and implements the routes
that serve them. Producers and deployments are managed separately.

## Decision

| Responsibility                                            | Location                 |
| --------------------------------------------------------- | ------------------------ |
| Public responses, schemas, reads, client libraries and UI | Public repository        |
| Data collection, ingestion, backfill and deployment       | Operations repository    |
| Operating procedures and commercial decisions             | Maintainer documentation |

The private poller posts to the public `/api/v1/internal/*-sync` routes. This
repository defines the receiving routes and their payloads. The fleet builds
the serving image from a pinned revision of this repository.

## Amendment (2026-12-08): one private operations repository

The repository boundary supersedes the earlier indexer placement in
[ADR 0016](0016-indexer-rs-consolidation.md). The former `metagraphed-infra`
repository is retired. Its producers and deployments now belong to the fleet's
operations repository.
