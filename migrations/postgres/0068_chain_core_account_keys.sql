-- The chain core's account events by account, and each hotkey's days, kept
-- beside the columnstore (ADR 0033).
--
-- An account's events are chain.account_events by coldkey or hotkey. A
-- compressed chunk keeps no btree index, so the read checks a Bloom filter on
-- every compressed batch it may touch, each stored out of line: a sparse
-- account's page took 1.6 to 3.2 s cold, growing with the window toward
-- genesis. An account's day series (/accounts/{ss58}/history) folded every
-- one of a hotkey's rows in its window, about 7 s for a busy one.
--
--   account_event_spans  each 100-block span an account's events are in, by
--                        side (1 coldkey, 2 hotkey). A page walks the
--                        account's own spans newest first, each a batch or two
--                        of the columnstore, so it costs the account's rows,
--                        never the window. A span rather than a key a row: a
--                        busy account's rows share spans, and a span is what a
--                        compressed read prunes to anyway.
--   account_event_days   each hotkey's (UTC day, subnet): its event count,
--                        first and last block and the event kinds it held, the
--                        history route's fold, kept as rows arrive.
--
-- One statement trigger on chain.account_events keeps both from each insert's
-- own rows (a transition table holds only the rows a statement inserted, and
-- the writer inserts ON CONFLICT DO NOTHING, so a re-sent row is not counted
-- twice). It is SECURITY DEFINER, owned by the schema owner like every table
-- here, so the writing role needs no grant on the new tables at any point of
-- a rollout; no role but the owner may execute it directly.
--
-- The rows held before this file are folded by the writer itself, a bounded
-- slice per insert, never by this file: account_event_fill records, per
-- network, the block range held when the trigger arrived and how far down the
-- fill has reached. Each insert's trigger folds the next 250 blocks of it,
-- newest first, in a subtransaction that never fails the insert. A row the
-- trigger sees inside the range the fill has not reached yet is the fill's to
-- count, and the trigger holds the fill's record while it decides, so no row
-- is counted twice or passed unseen. Readers use the new tables once the fill
-- has passed its range's first block.
--
-- No foreign keys: every row is derived from an account event that already
-- references its network, accounts and kind.
SET LOCAL lock_timeout = '10s';

CREATE TABLE chain.account_event_spans (
  network_id text NOT NULL,
  account bigint NOT NULL,
  side smallint NOT NULL CHECK (side IN (1, 2)),
  span integer NOT NULL CHECK (span >= 0),
  PRIMARY KEY (network_id, account, side, span)
);

CREATE TABLE chain.account_event_days (
  network_id text NOT NULL,
  hotkey bigint NOT NULL,
  day date NOT NULL,
  netuid integer NOT NULL,
  events integer NOT NULL CHECK (events > 0),
  first_block bigint NOT NULL,
  last_block bigint NOT NULL CHECK (last_block >= first_block),
  kinds smallint[] NOT NULL,
  PRIMARY KEY (network_id, hotkey, day, netuid)
);

CREATE TABLE chain.account_event_fill (
  network_id text PRIMARY KEY,
  first_block bigint NOT NULL,
  last_block bigint NOT NULL CHECK (last_block >= first_block),
  -- The fill has folded (pending_through, last_block]; it is done once this
  -- is below first_block.
  pending_through bigint NOT NULL CHECK (pending_through BETWEEN first_block - 1 AND last_block)
);

-- One slice of the fill: the next 250 blocks below pending_through, folded
-- from the table, in a subtransaction. A network whose record another
-- transaction holds is skipped, never waited for, and a failure is a warning:
-- the fill is the writer's background work, and the insert it rides on must
-- land whatever becomes of it.
CREATE FUNCTION chain.fill_account_events() RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, chain
AS $$
DECLARE
  f chain.account_event_fill;
  low bigint;
BEGIN
  SELECT * INTO f FROM chain.account_event_fill
  WHERE pending_through >= first_block
  ORDER BY network_id LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  low := greatest(f.first_block, f.pending_through - 249);
  INSERT INTO chain.account_event_spans (network_id, account, side, span)
  SELECT DISTINCT k.network_id, k.account, k.side, k.span FROM (
    SELECT e.network_id, e.coldkey AS account, 1::smallint AS side, (e.block_number / 100)::integer AS span
    FROM chain.account_events e
    WHERE e.network_id = f.network_id AND e.block_number BETWEEN low AND f.pending_through AND e.coldkey IS NOT NULL
    UNION ALL
    SELECT e.network_id, e.hotkey, 2::smallint, (e.block_number / 100)::integer
    FROM chain.account_events e
    WHERE e.network_id = f.network_id AND e.block_number BETWEEN low AND f.pending_through AND e.hotkey IS NOT NULL) k
  ORDER BY 1, 2, 3, 4
  ON CONFLICT DO NOTHING;
  INSERT INTO chain.account_event_days AS d (network_id, hotkey, day, netuid, events, first_block, last_block, kinds)
  SELECT e.network_id, e.hotkey, (COALESCE(b.produced_at, b.observed_at) AT TIME ZONE 'UTC')::date, e.netuid,
    count(*), min(e.block_number), max(e.block_number), array_agg(DISTINCT e.kind ORDER BY e.kind)
  FROM chain.account_events e
  JOIN chain.blocks b ON b.network_id = e.network_id AND b.block_number = e.block_number
  WHERE e.network_id = f.network_id AND e.block_number BETWEEN low AND f.pending_through
    AND e.hotkey IS NOT NULL AND e.netuid IS NOT NULL
  GROUP BY 1, 2, 3, 4
  ORDER BY 1, 2, 3, 4
  ON CONFLICT (network_id, hotkey, day, netuid) DO UPDATE SET
    events = d.events + excluded.events,
    first_block = least(d.first_block, excluded.first_block),
    last_block = greatest(d.last_block, excluded.last_block),
    kinds = ARRAY(SELECT DISTINCT k FROM unnest(d.kinds || excluded.kinds) AS k ORDER BY k);
  UPDATE chain.account_event_fill SET pending_through = low - 1 WHERE network_id = f.network_id;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'chain.fill_account_events: % (%)', SQLERRM, SQLSTATE;
END $$;
REVOKE ALL ON FUNCTION chain.fill_account_events() FROM PUBLIC;

CREATE FUNCTION chain.index_account_events() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, chain
AS $$
BEGIN
  -- A row at or below a network's pending_through (and at or above its
  -- first_block) is the fill's to count. When this statement has one, the
  -- network's record is held FOR SHARE until commit, so no slice passes the
  -- row unseen, and a slice already running is waited for and read where it
  -- stopped. pending_through only falls, so a row outside the range now stays
  -- outside it.
  PERFORM FROM chain.account_event_fill f
  WHERE f.pending_through >= f.first_block
    AND EXISTS (SELECT FROM inserted i WHERE i.network_id = f.network_id
      AND i.block_number BETWEEN f.first_block AND f.pending_through)
  ORDER BY f.network_id
  FOR SHARE;

  INSERT INTO chain.account_event_spans (network_id, account, side, span)
  SELECT DISTINCT k.network_id, k.account, k.side, k.span FROM (
    SELECT network_id, coldkey AS account, 1::smallint AS side, (block_number / 100)::integer AS span
    FROM inserted WHERE coldkey IS NOT NULL
    UNION ALL
    SELECT network_id, hotkey, 2::smallint, (block_number / 100)::integer
    FROM inserted WHERE hotkey IS NOT NULL) k
  ORDER BY 1, 2, 3, 4
  ON CONFLICT DO NOTHING;

  INSERT INTO chain.account_event_days AS d (network_id, hotkey, day, netuid, events, first_block, last_block, kinds)
  SELECT i.network_id, i.hotkey, (COALESCE(b.produced_at, b.observed_at) AT TIME ZONE 'UTC')::date, i.netuid,
    count(*), min(i.block_number), max(i.block_number), array_agg(DISTINCT i.kind ORDER BY i.kind)
  FROM inserted i
  JOIN chain.blocks b ON b.network_id = i.network_id AND b.block_number = i.block_number
  WHERE i.hotkey IS NOT NULL AND i.netuid IS NOT NULL
    AND NOT EXISTS (SELECT FROM chain.account_event_fill f WHERE f.network_id = i.network_id
      AND i.block_number BETWEEN f.first_block AND f.pending_through)
  GROUP BY 1, 2, 3, 4
  ORDER BY 1, 2, 3, 4
  ON CONFLICT (network_id, hotkey, day, netuid) DO UPDATE SET
    events = d.events + excluded.events,
    first_block = least(d.first_block, excluded.first_block),
    last_block = greatest(d.last_block, excluded.last_block),
    kinds = ARRAY(SELECT DISTINCT k FROM unnest(d.kinds || excluded.kinds) AS k ORDER BY k);

  -- The writer's share of the fill, after its own rows: a slice that reaches
  -- a row this statement left to it counts that row from the table.
  PERFORM chain.fill_account_events();
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION chain.index_account_events() FROM PUBLIC;

-- Created before the fill's record is read, so a writer that held the table
-- when this file began has committed by then: its rows are in the range the
-- record names, and every later insert meets the trigger.
CREATE TRIGGER index_account_events AFTER INSERT ON chain.account_events
REFERENCING NEW TABLE AS inserted
FOR EACH STATEMENT EXECUTE FUNCTION chain.index_account_events();

INSERT INTO chain.account_event_fill (network_id, first_block, last_block, pending_through)
SELECT n.network_id, held.low, held.high, held.high
FROM chain.networks n
CROSS JOIN LATERAL (SELECT
  (SELECT min(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS low,
  (SELECT max(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS high) held
WHERE held.low IS NOT NULL;
