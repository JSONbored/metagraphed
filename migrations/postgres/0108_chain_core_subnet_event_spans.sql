-- The chain core's account events by subnet, kept beside the columnstore
-- (ADR 0033).
--
-- /subnets/{netuid}/event-summary folds a window's account events of one
-- subnet by their kind: each kind's events, TAO and alpha sums, first and last
-- block, and its distinct hotkey-or-UID and coldkey participants, with the
-- window's newest events. Nothing in the account index is keyed by subnet:
-- 0063's minmax(netuid) sparse index excludes no compressed batch (subnet 0
-- is nearly every batch's minimum), so every subnet's summary decompressed
-- every account event of its window (4 to 14 s), and subnet 0's exceeded the
-- 50,000 rows a fold may read and answered 503 history_unavailable (6.6 to
-- 9.9 s, 2026-12-03).
--
--   subnet_event_spans   each (subnet, 1,000-block span, kind): its events,
--                        the sums of their TAO and alpha amounts in rao
--                        (NULL while every amount summed is NULL, as SQL's
--                        sum is), and its first and last block. A window's
--                        first and last spans are partial: a reader takes its
--                        whole spans from here and the blocks outside them
--                        (at most 999 at each end) from the account index.
--   subnet_event_actors  each (subnet, kind, role, participant) with the
--                        newest block it appears in: role 1 an event's
--                        hotkey, 2 its UID where it names no hotkey (the
--                        summary's hotkey-or-UID identity), 3 its coldkey. A
--                        window reaching the head counts the participants
--                        whose newest block is in it, so the count grows
--                        with participants, never with events.
--   subnet_event_fill    the writer's fill of the rows held before this file,
--                        as 0105's transfer_pair_fill.
--
-- An event naming no subnet is no subnet's and is not held.
--
-- One statement trigger on chain.account_events keeps both from each
-- insert's own rows, exactly as 0105's keeps the transfer spans: SECURITY
-- DEFINER with no grant to any writing role, a row the fill has not reached
-- left to the fill, a failed fill slice a warning and never the insert's
-- failure. Each table takes the statement's rows and its slice of the fill
-- in ONE upsert ordered by its key, the spans' first and the participants'
-- second, so every transaction locks the rows it touches in one order and
-- concurrent core writes queue on a shared key rather than deadlock. A
-- participant's newest block only rises: an older block (the backfill toward
-- genesis) locks its row and writes nothing. The fill walks newest first, so
-- a reader answers a window wholly above the blocks it has still to fold
-- before it is done (src/chain-core-subnet-event-summary.ts).
--
-- No foreign keys: every row is derived from an account event that already
-- references its network, accounts and kind.
SET LOCAL lock_timeout = '10s';

CREATE TABLE chain.subnet_event_spans (
  network_id text NOT NULL,
  netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
  span integer NOT NULL CHECK (span >= 0),
  kind smallint NOT NULL,
  events integer NOT NULL CHECK (events > 0),
  amount_rao numeric,
  alpha_rao numeric,
  first_block bigint NOT NULL,
  last_block bigint NOT NULL CHECK (last_block >= first_block),
  PRIMARY KEY (network_id, netuid, span, kind)
);

CREATE TABLE chain.subnet_event_actors (
  network_id text NOT NULL,
  netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
  kind smallint NOT NULL,
  role smallint NOT NULL CHECK (role IN (1, 2, 3)),
  actor bigint NOT NULL,
  last_block bigint NOT NULL,
  PRIMARY KEY (network_id, netuid, kind, role, actor)
);
-- A window's participants: those whose newest block is in it.
CREATE INDEX subnet_event_actors_newest ON chain.subnet_event_actors (network_id, netuid, last_block);

CREATE TABLE chain.subnet_event_fill (
  network_id text PRIMARY KEY,
  first_block bigint NOT NULL,
  last_block bigint NOT NULL CHECK (last_block >= first_block),
  -- The fill has folded (pending_through, last_block]; it is done once this
  -- is below first_block.
  pending_through bigint NOT NULL CHECK (pending_through BETWEEN first_block - 1 AND last_block)
);

-- One slice of the fill, run alone (the trigger folds its own slice with its
-- rows): 0105's fill_transfer_pairs for the subnet spans and participants,
-- the spans' upsert first and the participants' second, each ordered by its
-- key.
CREATE FUNCTION chain.fill_subnet_events() RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, chain, pg_temp
AS $$
DECLARE
  f chain.subnet_event_fill;
  low bigint;
BEGIN
  SELECT * INTO f FROM chain.subnet_event_fill
  WHERE pending_through >= first_block
  ORDER BY network_id LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  low := greatest(f.first_block, f.pending_through - 249);
  INSERT INTO chain.subnet_event_spans AS s
        (network_id, netuid, span, kind, events, amount_rao, alpha_rao, first_block, last_block)
      SELECT r.network_id, r.netuid, (r.block_number / 1000)::integer, r.kind, count(*),
        sum(r.amount_rao), sum(r.alpha_rao), min(r.block_number), max(r.block_number)
      FROM (SELECT e.network_id, e.block_number, e.kind, e.netuid, e.hotkey, e.coldkey, e.uid,
          e.amount_rao, e.alpha_rao
        FROM chain.account_events e
        WHERE e.network_id = f.network_id AND e.block_number BETWEEN low AND f.pending_through
          AND e.netuid IS NOT NULL) r
      GROUP BY 1, 2, 3, 4
      ORDER BY 1, 2, 3, 4
      ON CONFLICT (network_id, netuid, span, kind) DO UPDATE SET
        events = s.events + excluded.events,
        amount_rao = CASE WHEN s.amount_rao IS NULL THEN excluded.amount_rao
          WHEN excluded.amount_rao IS NULL THEN s.amount_rao ELSE s.amount_rao + excluded.amount_rao END,
        alpha_rao = CASE WHEN s.alpha_rao IS NULL THEN excluded.alpha_rao
          WHEN excluded.alpha_rao IS NULL THEN s.alpha_rao ELSE s.alpha_rao + excluded.alpha_rao END,
        first_block = least(s.first_block, excluded.first_block),
        last_block = greatest(s.last_block, excluded.last_block);
  INSERT INTO chain.subnet_event_actors AS a (network_id, netuid, kind, role, actor, last_block)
      SELECT r.network_id, r.netuid, r.kind, p.role, p.actor, max(r.block_number)
      FROM (SELECT e.network_id, e.block_number, e.kind, e.netuid, e.hotkey, e.coldkey, e.uid,
          e.amount_rao, e.alpha_rao
        FROM chain.account_events e
        WHERE e.network_id = f.network_id AND e.block_number BETWEEN low AND f.pending_through
          AND e.netuid IS NOT NULL) r
      CROSS JOIN LATERAL (
        SELECT 1::smallint AS role, r.hotkey AS actor WHERE r.hotkey IS NOT NULL
        UNION ALL SELECT 2::smallint, r.uid::bigint WHERE r.hotkey IS NULL AND r.uid IS NOT NULL
        UNION ALL SELECT 3::smallint, r.coldkey WHERE r.coldkey IS NOT NULL) p
      GROUP BY 1, 2, 3, 4, 5
      ORDER BY 1, 2, 3, 4, 5
      ON CONFLICT (network_id, netuid, kind, role, actor) DO UPDATE SET
        last_block = excluded.last_block
      WHERE excluded.last_block > a.last_block;
  UPDATE chain.subnet_event_fill SET pending_through = low - 1 WHERE network_id = f.network_id;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'chain.fill_subnet_events: % (%)', SQLERRM, SQLSTATE;
END $$;
REVOKE ALL ON FUNCTION chain.fill_subnet_events() FROM PUBLIC;

CREATE FUNCTION chain.index_subnet_events() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, chain, pg_temp
AS $$
DECLARE
  claimed chain.subnet_event_fill;
  low bigint;
BEGIN
  -- A row at or below a network's pending_through (and at or above its
  -- first_block) is the fill's to count. When this statement has one, the
  -- network's record is held FOR SHARE until commit, so no slice passes the
  -- row unseen, and a slice already running is waited for and read where it
  -- stopped. pending_through only falls, so a row outside the range now stays
  -- outside it.
  PERFORM FROM chain.subnet_event_fill f
  WHERE f.pending_through >= f.first_block
    AND EXISTS (SELECT FROM inserted i WHERE i.network_id = f.network_id
      AND i.block_number BETWEEN f.first_block AND f.pending_through)
  ORDER BY f.network_id
  FOR SHARE;

  -- The writer's share of the fill: the next slice, if no other transaction
  -- holds the record (never waited for).
  SELECT * INTO claimed FROM chain.subnet_event_fill
  WHERE pending_through >= first_block
  ORDER BY network_id LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF FOUND THEN
    low := greatest(claimed.first_block, claimed.pending_through - 249);
  END IF;

  -- This statement's own rows and the slice's, in ONE upsert a table, each
  -- ordered by its key and the spans' before the participants', so every row
  -- this transaction locks is locked in one order (0105). The slice is the
  -- fill's background work: if an upsert fails with it, the statement's own
  -- rows are kept alone, and the insert lands.
  BEGIN
    INSERT INTO chain.subnet_event_spans AS s
          (network_id, netuid, span, kind, events, amount_rao, alpha_rao, first_block, last_block)
        SELECT r.network_id, r.netuid, (r.block_number / 1000)::integer, r.kind, count(*),
          sum(r.amount_rao), sum(r.alpha_rao), min(r.block_number), max(r.block_number)
        FROM (SELECT i.network_id, i.block_number, i.kind, i.netuid, i.hotkey, i.coldkey, i.uid,
            i.amount_rao, i.alpha_rao
          FROM inserted i
          WHERE i.netuid IS NOT NULL
            AND NOT EXISTS (SELECT FROM chain.subnet_event_fill p WHERE p.network_id = i.network_id
              AND i.block_number BETWEEN p.first_block AND p.pending_through)
          UNION ALL
          SELECT e.network_id, e.block_number, e.kind, e.netuid, e.hotkey, e.coldkey, e.uid,
            e.amount_rao, e.alpha_rao
          FROM chain.account_events e
          WHERE low IS NOT NULL AND e.network_id = claimed.network_id
            AND e.block_number BETWEEN low AND claimed.pending_through AND e.netuid IS NOT NULL) r
        GROUP BY 1, 2, 3, 4
        ORDER BY 1, 2, 3, 4
        ON CONFLICT (network_id, netuid, span, kind) DO UPDATE SET
          events = s.events + excluded.events,
          amount_rao = CASE WHEN s.amount_rao IS NULL THEN excluded.amount_rao
            WHEN excluded.amount_rao IS NULL THEN s.amount_rao ELSE s.amount_rao + excluded.amount_rao END,
          alpha_rao = CASE WHEN s.alpha_rao IS NULL THEN excluded.alpha_rao
            WHEN excluded.alpha_rao IS NULL THEN s.alpha_rao ELSE s.alpha_rao + excluded.alpha_rao END,
          first_block = least(s.first_block, excluded.first_block),
          last_block = greatest(s.last_block, excluded.last_block);
    INSERT INTO chain.subnet_event_actors AS a (network_id, netuid, kind, role, actor, last_block)
        SELECT r.network_id, r.netuid, r.kind, p.role, p.actor, max(r.block_number)
        FROM (SELECT i.network_id, i.block_number, i.kind, i.netuid, i.hotkey, i.coldkey, i.uid,
            i.amount_rao, i.alpha_rao
          FROM inserted i
          WHERE i.netuid IS NOT NULL
            AND NOT EXISTS (SELECT FROM chain.subnet_event_fill p WHERE p.network_id = i.network_id
              AND i.block_number BETWEEN p.first_block AND p.pending_through)
          UNION ALL
          SELECT e.network_id, e.block_number, e.kind, e.netuid, e.hotkey, e.coldkey, e.uid,
            e.amount_rao, e.alpha_rao
          FROM chain.account_events e
          WHERE low IS NOT NULL AND e.network_id = claimed.network_id
            AND e.block_number BETWEEN low AND claimed.pending_through AND e.netuid IS NOT NULL) r
        CROSS JOIN LATERAL (
          SELECT 1::smallint AS role, r.hotkey AS actor WHERE r.hotkey IS NOT NULL
          UNION ALL SELECT 2::smallint, r.uid::bigint WHERE r.hotkey IS NULL AND r.uid IS NOT NULL
          UNION ALL SELECT 3::smallint, r.coldkey WHERE r.coldkey IS NOT NULL) p
        GROUP BY 1, 2, 3, 4, 5
        ORDER BY 1, 2, 3, 4, 5
        ON CONFLICT (network_id, netuid, kind, role, actor) DO UPDATE SET
          last_block = excluded.last_block
        WHERE excluded.last_block > a.last_block;
    IF low IS NOT NULL THEN
      UPDATE chain.subnet_event_fill SET pending_through = low - 1 WHERE network_id = claimed.network_id;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    IF low IS NULL THEN
      RAISE;
    END IF;
    RAISE WARNING 'chain.index_subnet_events: the fill slice failed: % (%)', SQLERRM, SQLSTATE;
    INSERT INTO chain.subnet_event_spans AS s
          (network_id, netuid, span, kind, events, amount_rao, alpha_rao, first_block, last_block)
        SELECT r.network_id, r.netuid, (r.block_number / 1000)::integer, r.kind, count(*),
          sum(r.amount_rao), sum(r.alpha_rao), min(r.block_number), max(r.block_number)
        FROM (SELECT i.network_id, i.block_number, i.kind, i.netuid, i.hotkey, i.coldkey, i.uid,
            i.amount_rao, i.alpha_rao
          FROM inserted i
          WHERE i.netuid IS NOT NULL
            AND NOT EXISTS (SELECT FROM chain.subnet_event_fill p WHERE p.network_id = i.network_id
              AND i.block_number BETWEEN p.first_block AND p.pending_through)) r
        GROUP BY 1, 2, 3, 4
        ORDER BY 1, 2, 3, 4
        ON CONFLICT (network_id, netuid, span, kind) DO UPDATE SET
          events = s.events + excluded.events,
          amount_rao = CASE WHEN s.amount_rao IS NULL THEN excluded.amount_rao
            WHEN excluded.amount_rao IS NULL THEN s.amount_rao ELSE s.amount_rao + excluded.amount_rao END,
          alpha_rao = CASE WHEN s.alpha_rao IS NULL THEN excluded.alpha_rao
            WHEN excluded.alpha_rao IS NULL THEN s.alpha_rao ELSE s.alpha_rao + excluded.alpha_rao END,
          first_block = least(s.first_block, excluded.first_block),
          last_block = greatest(s.last_block, excluded.last_block);
    INSERT INTO chain.subnet_event_actors AS a (network_id, netuid, kind, role, actor, last_block)
        SELECT r.network_id, r.netuid, r.kind, p.role, p.actor, max(r.block_number)
        FROM (SELECT i.network_id, i.block_number, i.kind, i.netuid, i.hotkey, i.coldkey, i.uid,
            i.amount_rao, i.alpha_rao
          FROM inserted i
          WHERE i.netuid IS NOT NULL
            AND NOT EXISTS (SELECT FROM chain.subnet_event_fill p WHERE p.network_id = i.network_id
              AND i.block_number BETWEEN p.first_block AND p.pending_through)) r
        CROSS JOIN LATERAL (
          SELECT 1::smallint AS role, r.hotkey AS actor WHERE r.hotkey IS NOT NULL
          UNION ALL SELECT 2::smallint, r.uid::bigint WHERE r.hotkey IS NULL AND r.uid IS NOT NULL
          UNION ALL SELECT 3::smallint, r.coldkey WHERE r.coldkey IS NOT NULL) p
        GROUP BY 1, 2, 3, 4, 5
        ORDER BY 1, 2, 3, 4, 5
        ON CONFLICT (network_id, netuid, kind, role, actor) DO UPDATE SET
          last_block = excluded.last_block
        WHERE excluded.last_block > a.last_block;
  END;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION chain.index_subnet_events() FROM PUBLIC;

-- Created before the fill's record is read, so a writer that held the table
-- when this file began has committed by then: its rows are in the range the
-- record names, and every later insert meets the trigger.
CREATE TRIGGER index_subnet_events AFTER INSERT ON chain.account_events
REFERENCING NEW TABLE AS inserted
FOR EACH STATEMENT EXECUTE FUNCTION chain.index_subnet_events();

INSERT INTO chain.subnet_event_fill (network_id, first_block, last_block, pending_through)
SELECT n.network_id, held.low, held.high, held.high
FROM chain.networks n
CROSS JOIN LATERAL (SELECT
  (SELECT min(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS low,
  (SELECT max(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS high) held
WHERE held.low IS NOT NULL;
