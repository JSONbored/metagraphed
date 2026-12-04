-- A WeightsSet from a subnet's second mechanism counts toward its subnet.
--
-- A WeightsSet's first argument is the chain's NetUidStorageIndex, not a
-- bare netuid: subtensor's mechanism.rs stores a subnet's mechanism `mecid`
-- under netuid + mecid * 4096 (GLOBAL_MAX_SUBNET_COUNT), and the event names
-- that index. Mechanism 0's index is the netuid itself. 0092's
-- chain.weight_set_netuid read every index at or past 1024 as no subnet, so
-- each set on a second mechanism (index 4096 + netuid) was kept with a NULL
-- netuid: one pair (no subnet, uid 0) with about 879 sets a week on the
-- setters leaderboard, about 8,400 across every uid, and none in its own
-- subnet's counts.
--
-- Here:
-- - chain.weight_set_netuid decodes index % 4096, kept only below 1024, the
--   bound chain.weight_set_spans' netuid holds. An index whose subnet part is
--   1024 or more is still no subnet. No column keeps the mechanism: no reader
--   asks for one.
-- - The spans with a NULL netuid are deleted: their events are the ones the
--   new decode may name a subnet for, and NULL also holds the events no
--   decode reads.
-- - chain.weight_set_refill folds those events again from the table, a slice
--   of 250 blocks at a time, as 0092's weight_set_fill does: the rows already
--   folded (above 0092's fill, if any is pending) that 0092's decode read as
--   no subnet. Rows that the fill still holds are its to count, through the
--   new decode. The insert trigger keeps its own rows out of the refill's
--   range when the refill will count them, and holds the record FOR SHARE as
--   0092's does, so every row is counted once.
-- - chain.index_weight_sets is 0092's with that exclusion and the refill's
--   slice, and keeps 0112's per-call plan. chain.fill_weight_set_refill carries
--   0099's settings for a fill.
--
-- Readers take the spans once both fills are done (src/chain-core-weight-sets.ts),
-- and count no pair whose netuid is NULL: a uid names a neuron only with its
-- subnet.
SET LOCAL lock_timeout = '10s';

-- No WeightsSet lands while the decode changes and the spans are re-cut: an
-- insert already running finishes first, and every later one runs the new
-- trigger.
LOCK TABLE chain.events IN SHARE MODE;

-- A WeightsSet's subnet: its NetUidStorageIndex's subnet part, and none at or
-- past 1024.
CREATE OR REPLACE FUNCTION chain.weight_set_netuid(args jsonb) RETURNS integer
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN (SELECT CASE WHEN n % 4096 < 1024 THEN n % 4096 END
  FROM (SELECT chain.weight_set_position(args, 0) AS n) p);

-- Whether 0092's decode read a WeightsSet as no subnet: the rows the refill
-- counts again.
CREATE FUNCTION chain.weight_set_unattributed_before(args jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN NOT COALESCE(chain.weight_set_position(args, 0) < 1024, false);

CREATE TABLE chain.weight_set_refill (
  network_id text PRIMARY KEY,
  first_block bigint NOT NULL,
  last_block bigint NOT NULL CHECK (last_block >= first_block),
  -- The refill has folded (pending_through, last_block]; it is done once
  -- this is below first_block.
  pending_through bigint NOT NULL CHECK (pending_through BETWEEN first_block - 1 AND last_block)
);

-- One slice of the refill: the next 250 blocks below pending_through, their
-- WeightsSet rows 0092 read as no subnet, folded from the table. Skipped
-- rather than waited for when another transaction holds the record, and a
-- failure is a warning, as 0092's fill.
CREATE FUNCTION chain.fill_weight_set_refill() RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, chain
SET plan_cache_mode = force_custom_plan
SET lock_timeout = '2s'
AS $$
DECLARE
  f chain.weight_set_refill;
  low bigint;
  wk smallint;
BEGIN
  SELECT * INTO f FROM chain.weight_set_refill
  WHERE pending_through >= first_block
  ORDER BY network_id LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  low := greatest(f.first_block, f.pending_through - 249);
  wk := chain.weight_set_kind();
  INSERT INTO chain.weight_set_spans AS s (network_id, span, netuid, uid, events, first_block, last_block)
  SELECT e.network_id, (e.block_number / 1000)::integer, chain.weight_set_netuid(e.args),
    chain.weight_set_position(e.args, 1), count(*), min(e.block_number), max(e.block_number)
  FROM chain.events e
  WHERE e.network_id = f.network_id AND e.block_number BETWEEN low AND f.pending_through AND e.kind = wk
    AND chain.weight_set_unattributed_before(e.args)
  GROUP BY 1, 2, 3, 4
  ORDER BY 1, 2, 3, 4
  ON CONFLICT ON CONSTRAINT weight_set_spans_key DO UPDATE SET
    events = s.events + excluded.events,
    first_block = least(s.first_block, excluded.first_block),
    last_block = greatest(s.last_block, excluded.last_block);
  UPDATE chain.weight_set_refill SET pending_through = low - 1 WHERE network_id = f.network_id;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'chain.fill_weight_set_refill: % (%)', SQLERRM, SQLSTATE;
END $$;
REVOKE ALL ON FUNCTION chain.fill_weight_set_refill() FROM PUBLIC;

-- 0092's trigger, with the refill beside the fill: a row the refill will
-- count is left to it.
CREATE OR REPLACE FUNCTION chain.index_weight_sets() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, chain
SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  wk smallint;
BEGIN
  -- A row at or below a network's pending_through (and at or above its
  -- first_block) is the fill's to count, and one the refill reads (0092's
  -- decode found no subnet in it) is the refill's in its own range. When
  -- this statement has one, the record is held FOR SHARE until commit, so no
  -- slice passes the row unseen. pending_through only falls, so a row
  -- outside a range now stays outside it.
  PERFORM FROM chain.weight_set_fill f
  WHERE f.pending_through >= f.first_block
    AND EXISTS (SELECT FROM inserted i WHERE i.network_id = f.network_id
      AND i.block_number BETWEEN f.first_block AND f.pending_through)
  ORDER BY f.network_id
  FOR SHARE;
  PERFORM FROM chain.weight_set_refill r
  WHERE r.pending_through >= r.first_block
    AND EXISTS (SELECT FROM inserted i WHERE i.network_id = r.network_id
      AND i.block_number BETWEEN r.first_block AND r.pending_through)
  ORDER BY r.network_id
  FOR SHARE;

  wk := chain.weight_set_kind();
  INSERT INTO chain.weight_set_spans AS s (network_id, span, netuid, uid, events, first_block, last_block)
  SELECT i.network_id, (i.block_number / 1000)::integer, chain.weight_set_netuid(i.args),
    chain.weight_set_position(i.args, 1), count(*), min(i.block_number), max(i.block_number)
  FROM inserted i
  WHERE i.kind = wk
    AND NOT EXISTS (SELECT FROM chain.weight_set_fill f WHERE f.network_id = i.network_id
      AND i.block_number BETWEEN f.first_block AND f.pending_through)
    AND NOT EXISTS (SELECT FROM chain.weight_set_refill r WHERE r.network_id = i.network_id
      AND i.block_number BETWEEN r.first_block AND r.pending_through
      AND chain.weight_set_unattributed_before(i.args))
  GROUP BY 1, 2, 3, 4
  ORDER BY 1, 2, 3, 4
  ON CONFLICT ON CONSTRAINT weight_set_spans_key DO UPDATE SET
    events = s.events + excluded.events,
    first_block = least(s.first_block, excluded.first_block),
    last_block = greatest(s.last_block, excluded.last_block);

  -- The writer's share of both fills, after its own rows.
  PERFORM chain.fill_weight_sets();
  PERFORM chain.fill_weight_set_refill();
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION chain.index_weight_sets() FROM PUBLIC;

DELETE FROM chain.weight_set_spans WHERE netuid IS NULL;

-- Each network's folded rows: from just above 0092's pending fill (or the
-- first block) to the newest block.
INSERT INTO chain.weight_set_refill (network_id, first_block, last_block, pending_through)
SELECT n.network_id, held.low, held.high, held.high
FROM chain.networks n
CROSS JOIN LATERAL (SELECT
  greatest(
    (SELECT min(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id),
    (SELECT f.pending_through + 1 FROM chain.weight_set_fill f
     WHERE f.network_id = n.network_id AND f.pending_through >= f.first_block)) AS low,
  (SELECT max(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS high) held
WHERE held.low IS NOT NULL AND held.high >= held.low;
