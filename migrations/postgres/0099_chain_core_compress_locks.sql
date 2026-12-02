-- The chain core's writers and the job that compresses it (0063) stop
-- waiting on each other.
--
-- TimescaleDB leaves a chunk out of a plan, unlocked, only when a constant
-- bounds the plan's block range. A function whose range is a parameter is
-- planned, once the plan cache settles on a generic plan, over every chunk
-- of the hypertables it reads, each locked (AccessShareLock) to its
-- transaction's end. The insert trigger's derivations (0095) and the slice
-- each insert's fill derives (0068, 0092, 0093, 0095) read their blocks so,
-- and admin_actions_in's lookup of a Sudo call's outcome named no range at
-- all, so even a custom plan read every chunk of chain.events. Every insert
-- therefore met the chunk the job was compressing: queued behind the job's
-- AccessExclusiveLock until its run ended, past the writer's 30 s statement
-- timeout, or deadlocked with it.
--
-- Here:
-- - those functions plan each call with its own values (plan_cache_mode =
--   force_custom_plan), and the outcome lookup carries the call's own range,
--   so an insert locks only its own batch's chunks;
-- - a fill waits at most 2 s for a lock: a slice over a chunk being
--   compressed fails as any failed slice does (a miss retried later, or the
--   slice repeated by the next insert), never the insert it rides on;
-- - the job compresses one chunk a transaction, waits at most 2 s for a
--   chunk's locks, and skips a chunk it cannot lock (logged), which its next
--   run tries again. It commits between chunks, which a procedure with a SET
--   clause cannot do, so every name it uses is qualified instead.
--
-- Each statement replaces a function's definition or settings in place,
-- keeping its owner and grants: no table, row or grant changes, and the file
-- runs in one transaction. The job keeps its registration: it calls the
-- procedure by name and signature, both unchanged.
SET LOCAL lock_timeout = '10s';

ALTER FUNCTION state.relation_row(text, bigint, integer, integer, smallint, jsonb, state.relation_event_kinds)
  SET plan_cache_mode = force_custom_plan;

-- 0095's definition, with the outcome lookup bounded by the call's range
-- (every row d holds is in it already).
CREATE OR REPLACE FUNCTION state.admin_actions_in(p_network text, p_low bigint, p_high bigint)
RETURNS SETOF state.admin_actions
LANGUAGE sql STABLE
SET search_path = pg_catalog, state, chain
SET plan_cache_mode = force_custom_plan
AS $$
  WITH x AS (
    SELECT x.network_id, x.block_number, x.extrinsic_index, x.signer, x.success, c.pallet, c.name,
      state.call_fields(x.args) AS fields
    FROM chain.extrinsics x
    JOIN chain.calls c ON c.call = x.call
    WHERE x.network_id = p_network AND x.block_number BETWEEN p_low AND p_high
      AND x.call = ANY (ARRAY(SELECT call FROM chain.calls WHERE pallet IN ('AdminUtils', 'Sudo')))
  ), d AS (
    -- A Sudo call's `call` argument is the RuntimeCall it dispatched:
    -- {"name": pallet, "values": [{"name": call, "values": arguments}]}.
    SELECT x.*, CASE WHEN x.pallet = 'Sudo' AND jsonb_typeof(x.fields -> 'call') = 'object'
        AND jsonb_typeof(x.fields -> 'call' -> 'values' -> 0) = 'object'
        AND x.fields -> 'call' ->> 'name' IS NOT NULL
        AND x.fields -> 'call' -> 'values' -> 0 ->> 'name' IS NOT NULL
      THEN x.fields -> 'call' END AS dispatched
    FROM x
  )
  SELECT d.network_id, d.block_number, d.extrinsic_index, d.signer,
    CASE WHEN d.dispatched IS NOT NULL THEN d.pallet || '.' || d.name END,
    COALESCE(d.dispatched ->> 'name', d.pallet),
    COALESCE(d.dispatched -> 'values' -> 0 ->> 'name', d.name),
    state.scale_netuid(CASE WHEN d.dispatched IS NOT NULL
      THEN d.dispatched -> 'values' -> 0 -> 'values' -> 'netuid' ELSE d.fields -> 'netuid' END),
    CASE WHEN d.dispatched IS NULL OR d.success IS NOT TRUE THEN d.success ELSE COALESCE((
      SELECT e.args -> 'sudo_result' ->> 'name' = 'Ok'
      FROM chain.events e
      JOIN chain.event_kinds k ON k.kind = e.kind AND k.pallet = 'Sudo' AND k.name IN ('Sudid', 'SudoAsDone')
      WHERE e.network_id = d.network_id AND e.block_number = d.block_number
        AND e.block_number BETWEEN p_low AND p_high
        AND e.extrinsic_index = d.extrinsic_index
      ORDER BY e.event_index LIMIT 1), d.success) END,
    CASE WHEN d.dispatched IS NOT NULL THEN d.dispatched -> 'values' -> 0 -> 'values' ELSE d.fields END
  FROM d
$$;

-- The fills: each slice planned over its own blocks, and given up (to be
-- retried) rather than waited out when a chunk it reads is held.
ALTER FUNCTION state.derive_relations(text, bigint, bigint)
  SET plan_cache_mode = force_custom_plan SET lock_timeout = '2s';
ALTER FUNCTION chain.fill_account_events()
  SET plan_cache_mode = force_custom_plan SET lock_timeout = '2s';
ALTER FUNCTION chain.fill_weight_sets()
  SET plan_cache_mode = force_custom_plan SET lock_timeout = '2s';
ALTER FUNCTION chain.fill_account_event_rollups()
  SET plan_cache_mode = force_custom_plan SET lock_timeout = '2s';

-- 0063's selection, unchanged: a chunk the chain core holds whole with two
-- newer chunks above it, newest first. Each chunk is its own transaction, so
-- a run holds one chunk's locks at a time and keeps what it compressed if a
-- later chunk fails.
CREATE OR REPLACE PROCEDURE chain.compress_covered_chunks(job_id integer, config jsonb)
LANGUAGE plpgsql
AS $$
DECLARE
  part record;
  target regclass;
BEGIN
  FOR part IN
    SELECT c.chunk_schema, c.chunk_name
    FROM timescaledb_information.chunks c
    JOIN (SELECT family, max(complete_from) AS held_from, min(complete_through) AS held_through
          FROM chain.coverage GROUP BY family) held ON held.family = c.hypertable_name
    WHERE c.hypertable_schema = 'chain' AND NOT c.is_compressed
      AND c.range_start_integer >= held.held_from
      AND c.range_end_integer - 1 <= held.held_through - 100800
    ORDER BY c.range_start_integer DESC
  LOOP
    target := pg_catalog.format('%I.%I', part.chunk_schema, part.chunk_name)::regclass;
    -- Local to this chunk's transaction: the COMMIT below ends it.
    PERFORM pg_catalog.set_config('lock_timeout', '2s', true);
    BEGIN
      PERFORM public.compress_chunk(target, true);
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
      RAISE LOG 'chain.compress_covered_chunks: % skipped, its locks are held (%)', target, SQLERRM;
    END;
    COMMIT;
  END LOOP;
END $$;
