-- Early Finney StakeAdded and StakeRemoved carry one account and an
-- unsigned rao amount. A three-field account decoder skipped both. Rebuild
-- the gross flow from the event vector, without inferring the account's
-- role or rewriting any raw event, participation, timestamp or live cursor.
-- Runtime 219 executes 4920350. Its post-state has 233, whose five-field
-- stake events first execute at 4920351. Never reinterpret that later era.
CREATE TABLE chain.legacy_stake_fill (
  network_id text PRIMARY KEY REFERENCES chain.networks CHECK (network_id = 'finney'),
  first_block bigint NOT NULL CHECK (first_block >= 0),
  pending_through bigint NOT NULL CHECK (pending_through BETWEEN -1 AND 4920350),
  repaired bigint NOT NULL DEFAULT 0,
  unknown bigint NOT NULL DEFAULT 0
);
INSERT INTO chain.legacy_stake_fill (network_id, first_block, pending_through)
VALUES ('finney', 0, 4920350);

CREATE FUNCTION chain.fill_legacy_stake() RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog, chain
SET plan_cache_mode = force_custom_plan
SET lock_timeout = '2s'
AS $$
DECLARE
  f chain.legacy_stake_fill;
  low bigint;
  changed bigint;
  unresolved bigint;
  complete boolean;
BEGIN
  SELECT * INTO f FROM chain.legacy_stake_fill
  WHERE pending_through >= first_block FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN false; END IF;
  low := greatest(f.first_block, f.pending_through - 499);
  IF (SELECT count(*) FROM chain.coverage
      WHERE network_id = f.network_id AND family IN ('blocks', 'events')
        AND complete_from <= low AND complete_through >= f.pending_through) <> 2
  THEN RETURN false; END IF;

  -- Verify the block and event keys even when the category has no rows.
  -- No watermark can make a short or noncontiguous event vector complete.
  WITH kinds AS (
    SELECT kind FROM chain.event_kinds
    WHERE pallet = 'SubtensorModule' AND name IN ('StakeAdded','StakeRemoved')
  ), raw AS (
    SELECT e.block_number, e.event_index, k.kind IS NOT NULL AS stake,
      CASE WHEN k.kind IS NOT NULL AND jsonb_typeof(e.args) = 'array' THEN
        CASE WHEN jsonb_array_length(e.args) = 2 AND (e.args ->> 1) ~ '^(0|[1-9][0-9]{0,18})$'
          AND jsonb_typeof(e.args -> 0) IN ('array', 'string')
          THEN (e.args ->> 1)::numeric END
      END AS rao
    FROM chain.events e LEFT JOIN kinds k ON e.kind = k.kind
    WHERE e.network_id = f.network_id AND e.block_number BETWEEN low AND f.pending_through
  ), totals AS (
    SELECT block_number, count(*) AS events, min(event_index) AS first_i, max(event_index) AS last_i,
      count(*) FILTER (WHERE stake) AS stakes, count(rao) AS amounts, sum(rao) AS flow
    FROM raw GROUP BY block_number
  ), checked AS MATERIALIZED (
    SELECT b.block_number, b.spec_version,
      coalesce(t.events, 0) = b.event_count AND
        (b.event_count = 0 OR (t.first_i = 0 AND t.last_i = b.event_count - 1)) AS intact,
      t.stakes,
      CASE WHEN t.stakes = t.amounts AND t.flow <= 9223372036854775807 AND
        t.flow + coalesce(b.native_transfer_rao, 0) <= 9223372036854775807
        THEN t.flow::bigint END AS flow
    FROM chain.blocks b LEFT JOIN totals t ON t.block_number = b.block_number
    WHERE b.network_id = f.network_id AND b.block_number BETWEEN low AND f.pending_through
  ), fixed AS (
    UPDATE chain.blocks b SET stake_flow_rao = c.flow
    FROM checked c
    WHERE b.network_id = f.network_id AND b.block_number BETWEEN low AND f.pending_through
      AND b.block_number = c.block_number
      AND c.spec_version BETWEEN 101 AND 219 AND c.stakes > 0
      AND b.economics_complete IS TRUE AND b.stake_flow_rao = 0
      AND c.flow IS DISTINCT FROM 0
    RETURNING b.stake_flow_rao
  )
  SELECT (SELECT count(*) = f.pending_through - low + 1 AND bool_and(intact) FROM checked),
         count(stake_flow_rao), count(*) FILTER (WHERE stake_flow_rao IS NULL)
  INTO complete, changed, unresolved FROM fixed;
  IF complete IS NOT TRUE THEN
    RAISE EXCEPTION 'Incomplete Finney block or event vector at %..%', low, f.pending_through;
  END IF;
  UPDATE chain.legacy_stake_fill SET pending_through = low - 1,
    repaired = repaired + changed, unknown = unknown + unresolved
  WHERE network_id = f.network_id;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION chain.fill_legacy_stake() FROM PUBLIC;

-- Run independently of ingestion. Each slice commits its own progress.
CREATE PROCEDURE chain.run_legacy_stake_fill(job_id integer, config jsonb)
LANGUAGE plpgsql AS $$
DECLARE
  deadline timestamptz := pg_catalog.clock_timestamp() + interval '15 seconds';
BEGIN
  WHILE pg_catalog.clock_timestamp() < deadline LOOP
    EXIT WHEN NOT chain.fill_legacy_stake();
    COMMIT;
  END LOOP;
END $$;
REVOKE ALL ON PROCEDURE chain.run_legacy_stake_fill(integer, jsonb) FROM PUBLIC;
