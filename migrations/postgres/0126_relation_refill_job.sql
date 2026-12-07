-- The relation refills (0120's `stake`, 0123's `root_calls` and
-- `wrapped_admin_actions`) leave the chain-core writer's statement and run in
-- a job of their own.
--
-- 0120 ran one refill slice at the end of every chain.events insert, inside
-- the writer's statement. A slice's cost is its blocks' history, not the
-- insert's: 0123's `wrapped_admin_actions` slice reads every wrapper call of
-- 250 blocks and walks each one's arguments, and on 2026-12-06 it rose from
-- about 12 ms to 1.5 s a block insert, then past 30 s at a stretch of dense
-- history. The writer's statement timeout cancels the whole insert there, and
-- a cancel is not an error a PL/pgSQL handler can catch (WHEN OTHERS excludes
-- query_canceled), so the slice's own miss handling never ran: the insert
-- rolled back with the refill's progress, every retry met the same slice, and
-- the chain core stopped at block 9,668,881.
--
-- Here:
-- - state.derive_relation_events is 0120's without the refill's slice: an
--   insert derives its own events, every kind, and 0095's fill and misses,
--   and nothing of older history it does not hold.
-- - state.run_relation_refills, a TimescaleDB job procedure: refill slices,
--   each its own transaction, until none is pending, one makes no progress,
--   or its budget (config `budget`, default 20 seconds) is spent. A slice
--   that fails is still 0120's miss; one the job's run is cancelled in rolls
--   back alone, and the next run takes it again, never holding a write. The
--   deployment's superuser schedules it, as 0063's columnstore job.
--
-- state.fill_relation_refill is 0123's, unchanged. The refills' records and
-- state.relation_coverage's `refilling` keep their meaning: a family is
-- refilling until the job has derived its oldest block.
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION state.derive_relation_events() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, state, chain
SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  r record;
BEGIN
  BEGIN
    INSERT INTO state.relation_events
    SELECT d.* FROM inserted i
    JOIN chain.event_kinds k ON k.kind = i.kind
    JOIN state.relation_event_kinds m ON m.pallet = k.pallet AND m.name = k.name
    CROSS JOIN LATERAL state.relation_row(i.network_id, i.block_number, i.event_index, i.extrinsic_index,
      i.kind, i.args, m) d
    ORDER BY 1, 2, 3
    ON CONFLICT DO NOTHING;
    -- The batch's extrinsics were inserted before its events: every admin
    -- action among them is in the blocks this statement's events name.
    FOR r IN SELECT network_id, min(block_number) AS low, max(block_number) AS high
      FROM inserted GROUP BY network_id ORDER BY network_id
    LOOP
      INSERT INTO state.admin_actions
      SELECT * FROM state.admin_actions_in(r.network_id, r.low, r.high)
      ORDER BY 1, 2, 3
      ON CONFLICT DO NOTHING;
    END LOOP;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'state.derive_relation_events: % (%)', SQLERRM, SQLSTATE;
    INSERT INTO state.relation_misses (network_id, first_block, last_block, error, retry_at)
    SELECT network_id, min(block_number), max(block_number), SQLERRM, clock_timestamp() + interval '1 minute'
    FROM inserted GROUP BY network_id
    ON CONFLICT (network_id, first_block, last_block) DO UPDATE SET error = excluded.error;
  END;
  PERFORM state.fill_relations();
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION state.derive_relation_events() FROM PUBLIC;

-- A procedure that commits takes no SET clause, so the search path is the
-- body's own: every name is qualified.
CREATE PROCEDURE state.run_relation_refills(job_id integer, config jsonb)
LANGUAGE plpgsql
AS $$
DECLARE
  budget interval := COALESCE((config ->> 'budget')::interval, interval '20 seconds');
  started timestamptz := pg_catalog.clock_timestamp();
  remaining numeric;
  before numeric;
BEGIN
  LOOP
    SELECT pg_catalog.sum(r.pending_through - r.first_block + 1) INTO remaining
    FROM state.relation_refill r
    WHERE r.pending_through >= r.first_block;
    -- Done, or a slice that moved nothing (its record held elsewhere), or the
    -- budget spent.
    EXIT WHEN remaining IS NULL OR remaining IS NOT DISTINCT FROM before
      OR pg_catalog.clock_timestamp() - started >= budget;
    before := remaining;
    PERFORM state.fill_relation_refill();
    COMMIT;
  END LOOP;
END $$;
REVOKE ALL ON PROCEDURE state.run_relation_refills(integer, jsonb) FROM PUBLIC;
