-- The chain core's account totals by day, kept beside the columnstore (ADR
-- 0033).
--
-- An account's aggregates folded every one of its rows in their range: the
-- account summary's (kind, subnet) totals, and the windowed footprints
-- (stake flow, stake moves, registrations, serving, prometheus). Each read
-- at most 50,000 rows and declined past them, so a busy validator's summary
-- answered 503, and its 7-day stake flow took 5.1 s (measured 2026-12-01).
--
--   account_event_rollups  each account's (side, UTC day, event kind,
--                          subnet): its events, the sums of their TAO and
--                          alpha amounts in rao (NULL while every amount
--                          summed is NULL, as SQL's sum is), and their first
--                          and last block. Side 1 is the account as an
--                          event's coldkey only, 2 as its hotkey only, 3 as
--                          both, so a read of one side or of both counts each
--                          event once, as the fold does. An event naming no
--                          subnet is held under subnet -1.
--
-- A reader sums the whole days of its range from it, and reads from the rows
-- only the days at the range's edges (src/chain-core-account-rollups.ts): the
-- rows it reads grow with days, kinds and subnets, never with events.
--
-- One statement trigger on chain.account_events keeps it from each insert's
-- own rows (a transition table holds only the rows a statement inserted, and
-- the writer inserts ON CONFLICT DO NOTHING, so a re-sent row is not counted
-- twice). It is SECURITY DEFINER, owned by the schema owner like every table
-- here, so the writing role needs no grant on the new tables at any point of
-- a rollout; no role but the owner may execute it directly.
--
-- The rows held before this file are folded by the writer itself, a bounded
-- slice per insert, never by this file, exactly as 0068's keys are:
-- account_event_rollup_fill records, per network, the block range held when
-- the trigger arrived and how far down the fill has reached. Each insert's
-- trigger folds the next 250 blocks of it, newest first, in a subtransaction
-- that never fails the insert. A row the trigger sees inside the range the
-- fill has not reached yet is the fill's to count, and the trigger holds the
-- fill's record while it decides, so no row is counted twice or passed
-- unseen. A row below the range (the backfill toward genesis) or above it is
-- the trigger's. A reader sums a range from the rollup once the fill has
-- folded every block of it: the fill walks newest first, so the recent
-- windows answer from it before the fill is done.
--
-- No foreign keys: every row is derived from an account event that already
-- references its network, accounts and kind.
SET LOCAL lock_timeout = '10s';

CREATE TABLE chain.account_event_rollups (
  network_id text NOT NULL,
  account bigint NOT NULL,
  side smallint NOT NULL CHECK (side IN (1, 2, 3)),
  day date NOT NULL,
  kind smallint NOT NULL,
  netuid integer NOT NULL CHECK (netuid BETWEEN -1 AND 65535),
  events integer NOT NULL CHECK (events > 0),
  amount_rao numeric,
  alpha_rao numeric,
  first_block bigint NOT NULL,
  last_block bigint NOT NULL CHECK (last_block >= first_block),
  PRIMARY KEY (network_id, account, side, day, kind, netuid)
);

CREATE TABLE chain.account_event_rollup_fill (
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
-- land whatever becomes of it. A cancel is not a failure PL/pgSQL can catch,
-- so a slice stays small enough never to meet the writer's statement limit.
CREATE FUNCTION chain.fill_account_event_rollups() RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, chain, pg_temp
AS $$
DECLARE
  f chain.account_event_rollup_fill;
  low bigint;
BEGIN
  SELECT * INTO f FROM chain.account_event_rollup_fill
  WHERE pending_through >= first_block
  ORDER BY network_id LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  low := greatest(f.first_block, f.pending_through - 249);
  INSERT INTO chain.account_event_rollups AS r
    (network_id, account, side, day, kind, netuid, events, amount_rao, alpha_rao, first_block, last_block)
  SELECT e.network_id, k.account, k.side, (COALESCE(b.produced_at, b.observed_at) AT TIME ZONE 'UTC')::date,
    e.kind, COALESCE(e.netuid, -1), count(*), sum(e.amount_rao), sum(e.alpha_rao),
    min(e.block_number), max(e.block_number)
  FROM chain.account_events e
  JOIN chain.blocks b ON b.network_id = e.network_id AND b.block_number = e.block_number
  CROSS JOIN LATERAL (VALUES
    (e.coldkey, CASE WHEN e.hotkey = e.coldkey THEN 3 ELSE 1 END),
    (CASE WHEN e.hotkey IS DISTINCT FROM e.coldkey THEN e.hotkey END, 2)) AS k(account, side)
  WHERE e.network_id = f.network_id AND e.block_number BETWEEN low AND f.pending_through
    AND k.account IS NOT NULL
  GROUP BY 1, 2, 3, 4, 5, 6
  ORDER BY 1, 2, 3, 4, 5, 6
  ON CONFLICT (network_id, account, side, day, kind, netuid) DO UPDATE SET
    events = r.events + excluded.events,
    amount_rao = CASE WHEN r.amount_rao IS NULL THEN excluded.amount_rao
      WHEN excluded.amount_rao IS NULL THEN r.amount_rao ELSE r.amount_rao + excluded.amount_rao END,
    alpha_rao = CASE WHEN r.alpha_rao IS NULL THEN excluded.alpha_rao
      WHEN excluded.alpha_rao IS NULL THEN r.alpha_rao ELSE r.alpha_rao + excluded.alpha_rao END,
    first_block = least(r.first_block, excluded.first_block),
    last_block = greatest(r.last_block, excluded.last_block);
  UPDATE chain.account_event_rollup_fill SET pending_through = low - 1 WHERE network_id = f.network_id;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'chain.fill_account_event_rollups: % (%)', SQLERRM, SQLSTATE;
END $$;
REVOKE ALL ON FUNCTION chain.fill_account_event_rollups() FROM PUBLIC;

CREATE FUNCTION chain.roll_up_account_events() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, chain, pg_temp
AS $$
BEGIN
  -- A row at or below a network's pending_through (and at or above its
  -- first_block) is the fill's to count. When this statement has one, the
  -- network's record is held FOR SHARE until commit, so no slice passes the
  -- row unseen, and a slice already running is waited for and read where it
  -- stopped. pending_through only falls, so a row outside the range now stays
  -- outside it.
  PERFORM FROM chain.account_event_rollup_fill f
  WHERE f.pending_through >= f.first_block
    AND EXISTS (SELECT FROM inserted i WHERE i.network_id = f.network_id
      AND i.block_number BETWEEN f.first_block AND f.pending_through)
  ORDER BY f.network_id
  FOR SHARE;

  INSERT INTO chain.account_event_rollups AS r
    (network_id, account, side, day, kind, netuid, events, amount_rao, alpha_rao, first_block, last_block)
  SELECT i.network_id, k.account, k.side, (COALESCE(b.produced_at, b.observed_at) AT TIME ZONE 'UTC')::date,
    i.kind, COALESCE(i.netuid, -1), count(*), sum(i.amount_rao), sum(i.alpha_rao),
    min(i.block_number), max(i.block_number)
  FROM inserted i
  JOIN chain.blocks b ON b.network_id = i.network_id AND b.block_number = i.block_number
  CROSS JOIN LATERAL (VALUES
    (i.coldkey, CASE WHEN i.hotkey = i.coldkey THEN 3 ELSE 1 END),
    (CASE WHEN i.hotkey IS DISTINCT FROM i.coldkey THEN i.hotkey END, 2)) AS k(account, side)
  WHERE k.account IS NOT NULL
    AND NOT EXISTS (SELECT FROM chain.account_event_rollup_fill f WHERE f.network_id = i.network_id
      AND i.block_number BETWEEN f.first_block AND f.pending_through)
  GROUP BY 1, 2, 3, 4, 5, 6
  ORDER BY 1, 2, 3, 4, 5, 6
  ON CONFLICT (network_id, account, side, day, kind, netuid) DO UPDATE SET
    events = r.events + excluded.events,
    amount_rao = CASE WHEN r.amount_rao IS NULL THEN excluded.amount_rao
      WHEN excluded.amount_rao IS NULL THEN r.amount_rao ELSE r.amount_rao + excluded.amount_rao END,
    alpha_rao = CASE WHEN r.alpha_rao IS NULL THEN excluded.alpha_rao
      WHEN excluded.alpha_rao IS NULL THEN r.alpha_rao ELSE r.alpha_rao + excluded.alpha_rao END,
    first_block = least(r.first_block, excluded.first_block),
    last_block = greatest(r.last_block, excluded.last_block);

  -- The writer's share of the fill, after its own rows: a slice that reaches
  -- a row this statement left to it counts that row from the table.
  PERFORM chain.fill_account_event_rollups();
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION chain.roll_up_account_events() FROM PUBLIC;

-- Created before the fill's record is read, so a writer that held the table
-- when this file began has committed by then: its rows are in the range the
-- record names, and every later insert meets the trigger.
CREATE TRIGGER roll_up_account_events AFTER INSERT ON chain.account_events
REFERENCING NEW TABLE AS inserted
FOR EACH STATEMENT EXECUTE FUNCTION chain.roll_up_account_events();

INSERT INTO chain.account_event_rollup_fill (network_id, first_block, last_block, pending_through)
SELECT n.network_id, held.low, held.high, held.high
FROM chain.networks n
CROSS JOIN LATERAL (SELECT
  (SELECT min(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS low,
  (SELECT max(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS high) held
WHERE held.low IS NOT NULL;
