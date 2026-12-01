-- The chain core's WeightsSet events by span, subnet and uid, kept beside the
-- columnstore (ADR 0033).
--
-- The weights projections (/chain/weights and /chain/weights/setters) count a
-- window's WeightsSet events per (subnet, uid): how many, how many setters,
-- and each one's first and last. A WeightsSet names no account, so it is in
-- chain.events alone, and its subnet and uid are its arguments: over a 7-day
-- window that is every event of about 50,400 blocks decompressed, and each
-- WeightsSet's arguments parsed. The lanes' statements ran into the 30 s
-- statement timeout on every tick from the day the chain core first held a
-- whole week (2026-11-30), and the weights cards stopped refreshing.
--
--   weight_set_spans  each (1,000-block span, subnet, uid): its WeightsSet
--                     events and its first and last block. A setter sets
--                     weights about once a tempo (360 blocks), so a span
--                     holds about a row per active setter, not one per event,
--                     and a 30-day window reads about 216 spans of rows. A
--                     window's first span is partial: a reader takes its
--                     whole spans from here and the blocks below the first
--                     whole span (at most 999) from the events themselves.
--   weight_set_fill   the writer's fill of the rows held before this file,
--                     as 0068's account_event_fill.
--
-- The subnet and uid are read exactly as the projections read them
-- (src/chain-core-projection.ts): a bare integer, or the one field of a
-- newtype, kept only inside a u16; a subnet at or past 1024 is none. None is
-- NULL, and NULL is one group there, so the key treats NULLs as equal.
--
-- One statement trigger on chain.events keeps the spans from each insert's own
-- rows. The fill, its coordination with the trigger, SECURITY DEFINER and the
-- grants are 0068's, unchanged: a writing role needs no grant on these tables,
-- a row the fill has not reached is the fill's to count, and a slice that
-- fails is a warning, never the insert's failure. Readers use the spans once
-- the fill has passed its range's first block.
--
-- No foreign keys: every row is derived from an event that already references
-- its network and kind.
SET LOCAL lock_timeout = '10s';

CREATE TABLE chain.weight_set_spans (
  network_id text NOT NULL,
  span integer NOT NULL CHECK (span >= 0),
  netuid integer CHECK (netuid BETWEEN 0 AND 1023),
  uid integer CHECK (uid BETWEEN 0 AND 65535),
  events integer NOT NULL CHECK (events > 0),
  first_block bigint NOT NULL,
  last_block bigint NOT NULL CHECK (last_block >= first_block),
  CONSTRAINT weight_set_spans_key UNIQUE NULLS NOT DISTINCT (network_id, span, netuid, uid)
);

CREATE TABLE chain.weight_set_fill (
  network_id text PRIMARY KEY,
  first_block bigint NOT NULL,
  last_block bigint NOT NULL CHECK (last_block >= first_block),
  -- The fill has folded (pending_through, last_block]; it is done once this
  -- is below first_block.
  pending_through bigint NOT NULL CHECK (pending_through BETWEEN first_block - 1 AND last_block)
);

-- One position of an event's arguments, as the projections read it: a bare
-- integer or the one field of a newtype ([[128], 20] is subnet 128, uid 20),
-- and only inside a u16.
CREATE FUNCTION chain.weight_set_position(args jsonb, i integer) RETURNS integer
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN (SELECT CASE WHEN v BETWEEN 0 AND 65535 THEN v::int END FROM (SELECT
  CASE jsonb_typeof(args -> i) WHEN 'number' THEN (args -> i)::text::numeric
    WHEN 'array' THEN CASE jsonb_typeof(args -> i -> 0) WHEN 'number' THEN (args -> i -> 0)::text::numeric END
  END AS v) p);

-- A WeightsSet's subnet: none at or past 1024, where the chain's reveal hook
-- has emitted garbage in that one field.
CREATE FUNCTION chain.weight_set_netuid(args jsonb) RETURNS integer
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN (SELECT CASE WHEN n < 1024 THEN n END FROM (SELECT chain.weight_set_position(args, 0) AS n) p);

-- The WeightsSet kind, or NULL before the chain core has seen one.
CREATE FUNCTION chain.weight_set_kind() RETURNS smallint
LANGUAGE sql STABLE PARALLEL SAFE
SET search_path = pg_catalog, chain
RETURN (SELECT kind FROM chain.event_kinds WHERE pallet = 'SubtensorModule' AND name = 'WeightsSet');

-- One slice of the fill: the next 250 blocks below pending_through, folded
-- from the table, in a subtransaction. A network whose record another
-- transaction holds is skipped, never waited for, and a failure is a warning:
-- the fill is the writer's background work, and the insert it rides on must
-- land whatever becomes of it.
CREATE FUNCTION chain.fill_weight_sets() RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, chain
AS $$
DECLARE
  f chain.weight_set_fill;
  low bigint;
  wk smallint;
BEGIN
  SELECT * INTO f FROM chain.weight_set_fill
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
  GROUP BY 1, 2, 3, 4
  ORDER BY 1, 2, 3, 4
  ON CONFLICT ON CONSTRAINT weight_set_spans_key DO UPDATE SET
    events = s.events + excluded.events,
    first_block = least(s.first_block, excluded.first_block),
    last_block = greatest(s.last_block, excluded.last_block);
  UPDATE chain.weight_set_fill SET pending_through = low - 1 WHERE network_id = f.network_id;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'chain.fill_weight_sets: % (%)', SQLERRM, SQLSTATE;
END $$;
REVOKE ALL ON FUNCTION chain.fill_weight_sets() FROM PUBLIC;

CREATE FUNCTION chain.index_weight_sets() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, chain
AS $$
DECLARE
  wk smallint;
BEGIN
  -- A row at or below a network's pending_through (and at or above its
  -- first_block) is the fill's to count. When this statement has one, the
  -- network's record is held FOR SHARE until commit, so no slice passes the
  -- row unseen, and a slice already running is waited for and read where it
  -- stopped. pending_through only falls, so a row outside the range now stays
  -- outside it.
  PERFORM FROM chain.weight_set_fill f
  WHERE f.pending_through >= f.first_block
    AND EXISTS (SELECT FROM inserted i WHERE i.network_id = f.network_id
      AND i.block_number BETWEEN f.first_block AND f.pending_through)
  ORDER BY f.network_id
  FOR SHARE;

  wk := chain.weight_set_kind();
  INSERT INTO chain.weight_set_spans AS s (network_id, span, netuid, uid, events, first_block, last_block)
  SELECT i.network_id, (i.block_number / 1000)::integer, chain.weight_set_netuid(i.args),
    chain.weight_set_position(i.args, 1), count(*), min(i.block_number), max(i.block_number)
  FROM inserted i
  WHERE i.kind = wk
    AND NOT EXISTS (SELECT FROM chain.weight_set_fill f WHERE f.network_id = i.network_id
      AND i.block_number BETWEEN f.first_block AND f.pending_through)
  GROUP BY 1, 2, 3, 4
  ORDER BY 1, 2, 3, 4
  ON CONFLICT ON CONSTRAINT weight_set_spans_key DO UPDATE SET
    events = s.events + excluded.events,
    first_block = least(s.first_block, excluded.first_block),
    last_block = greatest(s.last_block, excluded.last_block);

  -- The writer's share of the fill, after its own rows: a slice that reaches
  -- a row this statement left to it counts that row from the table.
  PERFORM chain.fill_weight_sets();
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION chain.index_weight_sets() FROM PUBLIC;

-- Created before the fill's record is read, so a writer that held the table
-- when this file began has committed by then: its rows are in the range the
-- record names, and every later insert meets the trigger.
CREATE TRIGGER index_weight_sets AFTER INSERT ON chain.events
REFERENCING NEW TABLE AS inserted
FOR EACH STATEMENT EXECUTE FUNCTION chain.index_weight_sets();

INSERT INTO chain.weight_set_fill (network_id, first_block, last_block, pending_through)
SELECT n.network_id, held.low, held.high, held.high
FROM chain.networks n
CROSS JOIN LATERAL (SELECT
  (SELECT min(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS low,
  (SELECT max(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS high) held
WHERE held.low IS NOT NULL;
