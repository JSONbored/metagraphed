-- The chain core's WeightsSet events by subnet and uid, kept beside the
-- columnstore (ADR 0033).
--
-- WeightsSet names no account, so the chain core holds it only in
-- chain.events: its subnet and uid are the event's two arguments. The
-- /chain/weights and /chain/weights/setters windows read it through the
-- lakehouse-shaped derived table, every event of the window joined to its
-- block and kind with both arguments parsed out of the JSON. At 7 days that is
-- about fifty thousand blocks of compressed events, and each window's three
-- statements ran past the 30 s statement timeout: the chain-weights lane
-- declined on 23 of 24 ticks and chain-weight-setters on 21 (2026-12-01).
--
--   weight_sets      every WeightsSet event's key, its subnet and uid as the
--                    decoder reads them, and its block's time: a window is
--                    one range of the time index, whatever the events around
--                    it weigh
--   weight_set_fill  per network, the block range held when the trigger
--                    arrived and how far down the writer has keyed it
--
-- One statement trigger on chain.events keys each insert's own WeightsSet rows
-- (a transition table holds only the rows a statement inserted). A key is its
-- event's own primary key and is written ON CONFLICT DO NOTHING, so a re-sent
-- row, or a row the fill and the trigger both reach, is keyed once: unlike
-- 0068's counts, nothing here can be counted twice, and the fill needs no
-- hand-off with the trigger. It is SECURITY DEFINER, owned by the schema owner
-- like every table here, so the writing role needs no grant on the new tables
-- at any point of a rollout; no role but the owner may execute it directly.
--
-- The rows held before this file are keyed by the writer itself, a bounded
-- slice per insert, never by this file: each insert's trigger keys the next 250
-- blocks of the held range, newest first, in a subtransaction that never fails
-- the insert. Readers use the table for a window once the fill has passed
-- below it (src/chain-core-weight-sets.ts).
--
-- No foreign keys: every row is derived from an event that already references
-- its network, block and kind.
SET LOCAL lock_timeout = '10s';

-- An event argument the way the decoder reads a u16: a bare integer, or the one
-- field of a newtype ([[128], 20] is subnet 128, uid 20), and only inside
-- 0..65535; anything else is unknown, never a guess. The projection's derived
-- table (src/chain-core-projection.ts, `position`) spells the same rule.
CREATE FUNCTION chain.event_arg_u16(args jsonb, i integer) RETURNS integer
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog
RETURN (SELECT CASE WHEN v BETWEEN 0 AND 65535 THEN v::integer END FROM (SELECT
  CASE jsonb_typeof(args -> i)
    WHEN 'number' THEN (args -> i)::text::numeric
    WHEN 'array' THEN CASE jsonb_typeof(args -> i -> 0)
      WHEN 'number' THEN (args -> i -> 0)::text::numeric END
  END AS v) a);

-- A WeightsSet's subnet: its first argument, below 1024. The chain's reveal
-- hook has emitted values above 4,000 in that one field, so anything at or past
-- 1024 is no subnet.
CREATE FUNCTION chain.weight_set_netuid(args jsonb) RETURNS integer
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog
RETURN (SELECT CASE WHEN n < 1024 THEN n END FROM (SELECT chain.event_arg_u16(args, 0) AS n) a);

CREATE TABLE chain.weight_sets (
  network_id text NOT NULL,
  block_number bigint NOT NULL,
  event_index integer NOT NULL,
  netuid integer,
  uid integer,
  observed_ms bigint NOT NULL,
  PRIMARY KEY (network_id, block_number, event_index)
);
-- A window's groups read from the index alone.
CREATE INDEX weight_sets_time ON chain.weight_sets (network_id, observed_ms) INCLUDE (netuid, uid);

CREATE TABLE chain.weight_set_fill (
  network_id text PRIMARY KEY,
  first_block bigint NOT NULL,
  last_block bigint NOT NULL CHECK (last_block >= first_block),
  -- The fill has keyed (pending_through, last_block]; it is done once this is
  -- below first_block.
  pending_through bigint NOT NULL CHECK (pending_through BETWEEN first_block - 1 AND last_block)
);

-- One slice of the fill: the next 250 blocks below pending_through, keyed from
-- the table, in a subtransaction. A network whose record another transaction
-- holds is skipped, never waited for, and a failure is a warning: the fill is
-- the writer's background work, and the insert it rides on must land whatever
-- becomes of it.
CREATE FUNCTION chain.fill_weight_sets() RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, chain
AS $$
DECLARE
  f chain.weight_set_fill;
  low bigint;
BEGIN
  SELECT * INTO f FROM chain.weight_set_fill
  WHERE pending_through >= first_block
  ORDER BY network_id LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  low := greatest(f.first_block, f.pending_through - 249);
  INSERT INTO chain.weight_sets (network_id, block_number, event_index, netuid, uid, observed_ms)
  SELECT e.network_id, e.block_number, e.event_index, chain.weight_set_netuid(e.args),
    chain.event_arg_u16(e.args, 1), chain.epoch_ms(COALESCE(b.produced_at, b.observed_at))
  FROM chain.events e
  JOIN chain.blocks b ON b.network_id = e.network_id AND b.block_number = e.block_number
  WHERE e.network_id = f.network_id AND e.block_number BETWEEN low AND f.pending_through
    AND e.kind IN (SELECT k.kind FROM chain.event_kinds k WHERE k.pallet = 'SubtensorModule' AND k.name = 'WeightsSet')
  ORDER BY 1, 2, 3
  ON CONFLICT DO NOTHING;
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
BEGIN
  INSERT INTO chain.weight_sets (network_id, block_number, event_index, netuid, uid, observed_ms)
  SELECT i.network_id, i.block_number, i.event_index, chain.weight_set_netuid(i.args),
    chain.event_arg_u16(i.args, 1), chain.epoch_ms(COALESCE(b.produced_at, b.observed_at))
  FROM inserted i
  JOIN chain.blocks b ON b.network_id = i.network_id AND b.block_number = i.block_number
  WHERE i.kind IN (SELECT k.kind FROM chain.event_kinds k WHERE k.pallet = 'SubtensorModule' AND k.name = 'WeightsSet')
  ORDER BY 1, 2, 3
  ON CONFLICT DO NOTHING;
  -- The writer's share of the fill, after its own rows.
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
