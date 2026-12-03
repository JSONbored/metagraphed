-- The chain core's concurrent writes take their locks in one order, so two
-- batches in flight queue behind each other instead of deadlocking.
--
-- With four backfill posts in flight the core write deadlocked 13 times in
-- 50 minutes (2026-12-03), and the producer runs two to stay clear of it.
-- Two orders were missing:
--
-- - 0064's extrinsic index trigger inserted each statement's keys in no
--   order (a DISTINCT's hash order). extrinsic_call_spans is keyed by
--   (network, call, span) with a span of 100 blocks, so two batches in one
--   span share every call both hold (Timestamp.set is in every block), and
--   each insert waits on the other's uncommitted key. Two batches meeting
--   their shared keys in different orders deadlock; in one order the second
--   waits for the first to commit. The key is the reader's (a call's spans),
--   so it stays; its inserts are ordered here, as extrinsic_signers' and
--   extrinsic_hashes' are, whose keys meet only when a batch is re-sent.
--
-- - A batch's first row in a new 50,400-block chunk makes the chunk inside
--   the write, and TimescaleDB copies the hypertable's foreign keys onto it,
--   each taking a ShareRowExclusiveLock on the table it references
--   (chain.accounts, chain.calls, chain.event_kinds, chain.networks). By
--   then the batch holds rows other batches wait on, while every other batch
--   holds a RowExclusiveLock on the catalogue tables it inserted into, so the
--   chunk's maker can wait on a batch that waits on it (chain.calls,
--   08:12Z). ensure_partitions, the first statement of every write, now
--   takes those locks itself when the batch's range reaches a chunk that
--   does not exist yet, before the batch holds anything: it waits for the
--   batches already past their catalogue inserts to commit, and nothing
--   waits on it until it does. A range wholly inside existing chunks, every
--   write but one in 50,400 blocks, takes no lock.
--
-- The writer orders its own inserts by key (src/chain-core-pg.ts). Each
-- statement replaces a function's body in place, keeping its owner, grants
-- and settings.

CREATE OR REPLACE FUNCTION chain.index_extrinsics() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, chain
AS $$
BEGIN
  INSERT INTO chain.extrinsic_signers (network_id, signer, block_number, extrinsic_index)
  SELECT network_id, signer, block_number, extrinsic_index FROM inserted
  WHERE signer IS NOT NULL
  ORDER BY 1, 2, 3, 4
  ON CONFLICT DO NOTHING;
  INSERT INTO chain.extrinsic_hashes (network_id, hash_prefix, block_number, extrinsic_index)
  SELECT network_id, chain.hash_prefix(extrinsic_hash), block_number, extrinsic_index FROM inserted
  WHERE extrinsic_hash IS NOT NULL
  ORDER BY 1, 2, 3, 4
  ON CONFLICT DO NOTHING;
  INSERT INTO chain.extrinsic_call_spans (network_id, call, span)
  SELECT DISTINCT network_id, call, (block_number / 100)::integer FROM inserted
  WHERE call IS NOT NULL
  ORDER BY 1, 2, 3
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION chain.ensure_partitions(p_network text, p_first bigint, p_last bigint)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, chain
AS $$
DECLARE
  referenced text;
BEGIN
  IF p_network IS NULL OR p_network !~ '^[a-z][a-z0-9]{0,30}$' THEN
    RAISE EXCEPTION 'chain.ensure_partitions: invalid network';
  END IF;
  IF NOT EXISTS (SELECT FROM chain.networks WHERE network_id = p_network) THEN
    RAISE EXCEPTION 'chain.ensure_partitions: unknown network %', p_network;
  END IF;
  IF p_first IS NULL OR p_last IS NULL OR p_first < 0 OR p_last < p_first
     OR p_last / 50400 - p_first / 50400 > 64 THEN
    RAISE EXCEPTION 'chain.ensure_partitions: invalid block range';
  END IF;
  -- Each chain hypertable's interval that holds a block of the range, by its
  -- first block in the range; a slice exists for every chunk made.
  IF NOT EXISTS (
    SELECT FROM _timescaledb_catalog.hypertable h
    JOIN _timescaledb_catalog.dimension d ON d.hypertable_id = h.id
    CROSS JOIN LATERAL generate_series(p_first / d.interval_length, p_last / d.interval_length) k
    WHERE h.schema_name = 'chain' AND NOT EXISTS (
      SELECT FROM _timescaledb_catalog.dimension_slice s
      WHERE s.dimension_id = d.id
        AND s.range_start <= greatest(p_first, k * d.interval_length)
        AND s.range_end > greatest(p_first, k * d.interval_length))
  ) THEN
    RETURN 0;
  END IF;
  -- Every table a chain hypertable's foreign key references, in name order,
  -- as a new chunk's foreign keys would lock them.
  SELECT string_agg(format('%I.%I', r.nspname, r.relname), ', ' ORDER BY r.nspname, r.relname)
  INTO referenced FROM (
    SELECT DISTINCT n.nspname, t.relname
    FROM pg_constraint c
    JOIN _timescaledb_catalog.hypertable h
      ON c.conrelid = format('%I.%I', h.schema_name, h.table_name)::regclass
    JOIN pg_class t ON t.oid = c.confrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE h.schema_name = 'chain' AND c.contype = 'f') r;
  IF referenced IS NOT NULL THEN
    EXECUTE format('LOCK TABLE %s IN SHARE ROW EXCLUSIVE MODE', referenced);
  END IF;
  RETURN 1;
END $$;
