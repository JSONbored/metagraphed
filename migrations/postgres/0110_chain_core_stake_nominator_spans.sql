-- The chain core's stakes by validator, span and nominator, kept beside the
-- columnstore (ADR 0033).
--
-- /validators/{hotkey}/nominators folds a window's StakeAdded and
-- StakeRemoved events of one hotkey by their coldkey: each nominator's
-- events, staked and unstaked TAO and newest block. Through the account index
-- that is every one of the hotkey's stake rows rendered, at most 50,000 of
-- them: a busy validator holds more in its 30-day window, so the route read
-- and rendered 50,001 rows and answered 503 history_unavailable (3.6 to
-- 5.2 s, 2026-12-03). No rollup held the nominator: 0093's day totals are
-- keyed by account, side, day, kind and subnet.
--
--   stake_nominator_spans  each (hotkey, 1,000-block span, coldkey, kind)
--                          of the stake kinds: its events, the sum of their
--                          amounts in rao (NULL while every amount summed is
--                          NULL, as SQL's sum is), and its first and last
--                          block. The coldkey may be NULL, and NULL is one
--                          group there, so the key treats NULLs as equal. An
--                          event naming no hotkey is no validator's and is
--                          not held. A window's first and last spans are
--                          partial: a reader takes its whole spans from here
--                          and the blocks outside them (at most 999 at each
--                          end) from the account index itself.
--   stake_nominator_fill   the writer's fill of the rows held before this
--                          file, as 0105's transfer_pair_fill.
--
-- A stake kind is every event kind named 'StakeAdded' or 'StakeRemoved',
-- whatever its pallet, as the route's selectors name them.
--
-- One statement trigger on chain.account_events keeps the spans from each
-- insert's own rows, exactly as 0105's keeps the transfer spans: SECURITY
-- DEFINER with no grant to any writing role, a row the fill has not reached
-- left to the fill, a failed fill slice a warning and never the insert's
-- failure, and the statement's rows and its slice of the fill upserted in ONE
-- statement ordered by the key, so concurrent core writes queue on a shared
-- key rather than deadlock. The fill walks newest first, so a reader answers
-- a window wholly above the blocks it has still to fold before it is done
-- (src/chain-core-validator-nominators.ts).
--
-- No foreign keys: every row is derived from an account event that already
-- references its network, accounts and kind.
SET LOCAL lock_timeout = '10s';

CREATE TABLE chain.stake_nominator_spans (
  network_id text NOT NULL,
  hotkey bigint NOT NULL,
  span integer NOT NULL CHECK (span >= 0),
  coldkey bigint,
  kind smallint NOT NULL,
  events integer NOT NULL CHECK (events > 0),
  amount_rao numeric,
  first_block bigint NOT NULL,
  last_block bigint NOT NULL CHECK (last_block >= first_block),
  CONSTRAINT stake_nominator_spans_key UNIQUE NULLS NOT DISTINCT (network_id, hotkey, span, coldkey, kind)
);

CREATE TABLE chain.stake_nominator_fill (
  network_id text PRIMARY KEY,
  first_block bigint NOT NULL,
  last_block bigint NOT NULL CHECK (last_block >= first_block),
  -- The fill has folded (pending_through, last_block]; it is done once this
  -- is below first_block.
  pending_through bigint NOT NULL CHECK (pending_through BETWEEN first_block - 1 AND last_block)
);

-- The stake kinds, every pallet's; empty before the chain core has seen one.
-- A kind exists before any row names it, so a statement reading this first
-- sees every kind its rows can hold.
CREATE FUNCTION chain.stake_kinds() RETURNS smallint[]
LANGUAGE sql STABLE PARALLEL SAFE
SET search_path = pg_catalog, chain
RETURN (SELECT COALESCE(array_agg(kind ORDER BY kind), '{}') FROM chain.event_kinds
  WHERE name IN ('StakeAdded', 'StakeRemoved'));

-- One slice of the fill, run alone (the trigger folds its own slice with its
-- rows): 0105's fill_transfer_pairs for the stake spans.
CREATE FUNCTION chain.fill_stake_nominators() RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, chain, pg_temp
AS $$
DECLARE
  f chain.stake_nominator_fill;
  low bigint;
  sk smallint[];
BEGIN
  SELECT * INTO f FROM chain.stake_nominator_fill
  WHERE pending_through >= first_block
  ORDER BY network_id LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  low := greatest(f.first_block, f.pending_through - 249);
  sk := chain.stake_kinds();
  INSERT INTO chain.stake_nominator_spans AS s
    (network_id, hotkey, span, coldkey, kind, events, amount_rao, first_block, last_block)
  SELECT e.network_id, e.hotkey, (e.block_number / 1000)::integer, e.coldkey, e.kind,
    count(*), sum(e.amount_rao), min(e.block_number), max(e.block_number)
  FROM chain.account_events e
  WHERE e.network_id = f.network_id AND e.block_number BETWEEN low AND f.pending_through
    AND e.kind = ANY(sk) AND e.hotkey IS NOT NULL
  GROUP BY 1, 2, 3, 4, 5
  ORDER BY 1, 2, 3, 4, 5
  ON CONFLICT ON CONSTRAINT stake_nominator_spans_key DO UPDATE SET
    events = s.events + excluded.events,
    amount_rao = CASE WHEN s.amount_rao IS NULL THEN excluded.amount_rao
      WHEN excluded.amount_rao IS NULL THEN s.amount_rao ELSE s.amount_rao + excluded.amount_rao END,
    first_block = least(s.first_block, excluded.first_block),
    last_block = greatest(s.last_block, excluded.last_block);
  UPDATE chain.stake_nominator_fill SET pending_through = low - 1 WHERE network_id = f.network_id;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'chain.fill_stake_nominators: % (%)', SQLERRM, SQLSTATE;
END $$;
REVOKE ALL ON FUNCTION chain.fill_stake_nominators() FROM PUBLIC;

CREATE FUNCTION chain.index_stake_nominators() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, chain, pg_temp
AS $$
DECLARE
  sk smallint[];
  claimed chain.stake_nominator_fill;
  low bigint;
BEGIN
  -- A row at or below a network's pending_through (and at or above its
  -- first_block) is the fill's to count. When this statement has one, the
  -- network's record is held FOR SHARE until commit, so no slice passes the
  -- row unseen, and a slice already running is waited for and read where it
  -- stopped. pending_through only falls, so a row outside the range now stays
  -- outside it.
  PERFORM FROM chain.stake_nominator_fill f
  WHERE f.pending_through >= f.first_block
    AND EXISTS (SELECT FROM inserted i WHERE i.network_id = f.network_id
      AND i.block_number BETWEEN f.first_block AND f.pending_through)
  ORDER BY f.network_id
  FOR SHARE;

  sk := chain.stake_kinds();
  -- The writer's share of the fill: the next slice, if no other transaction
  -- holds the record (never waited for).
  SELECT * INTO claimed FROM chain.stake_nominator_fill
  WHERE pending_through >= first_block
  ORDER BY network_id LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF FOUND THEN
    low := greatest(claimed.first_block, claimed.pending_through - 249);
  END IF;

  -- This statement's own rows and the slice's, in ONE upsert ordered by the
  -- key, so every span row this transaction locks is locked in the key's
  -- order (0105). The slice is the fill's background work: if the upsert
  -- fails with it, the statement's own rows are kept alone, and the insert
  -- lands.
  BEGIN
    INSERT INTO chain.stake_nominator_spans AS s
      (network_id, hotkey, span, coldkey, kind, events, amount_rao, first_block, last_block)
    SELECT r.network_id, r.hotkey, (r.block_number / 1000)::integer, r.coldkey, r.kind,
      count(*), sum(r.amount_rao), min(r.block_number), max(r.block_number)
    FROM (
      SELECT i.network_id, i.block_number, i.hotkey, i.coldkey, i.kind, i.amount_rao
      FROM inserted i
      WHERE i.kind = ANY(sk) AND i.hotkey IS NOT NULL
        AND NOT EXISTS (SELECT FROM chain.stake_nominator_fill p WHERE p.network_id = i.network_id
          AND i.block_number BETWEEN p.first_block AND p.pending_through)
      UNION ALL
      SELECT e.network_id, e.block_number, e.hotkey, e.coldkey, e.kind, e.amount_rao
      FROM chain.account_events e
      WHERE low IS NOT NULL AND e.network_id = claimed.network_id
        AND e.block_number BETWEEN low AND claimed.pending_through
        AND e.kind = ANY(sk) AND e.hotkey IS NOT NULL
    ) r
    GROUP BY 1, 2, 3, 4, 5
    ORDER BY 1, 2, 3, 4, 5
    ON CONFLICT ON CONSTRAINT stake_nominator_spans_key DO UPDATE SET
      events = s.events + excluded.events,
      amount_rao = CASE WHEN s.amount_rao IS NULL THEN excluded.amount_rao
        WHEN excluded.amount_rao IS NULL THEN s.amount_rao ELSE s.amount_rao + excluded.amount_rao END,
      first_block = least(s.first_block, excluded.first_block),
      last_block = greatest(s.last_block, excluded.last_block);
    IF low IS NOT NULL THEN
      UPDATE chain.stake_nominator_fill SET pending_through = low - 1 WHERE network_id = claimed.network_id;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    IF low IS NULL THEN
      RAISE;
    END IF;
    RAISE WARNING 'chain.index_stake_nominators: the fill slice failed: % (%)', SQLERRM, SQLSTATE;
    INSERT INTO chain.stake_nominator_spans AS s
      (network_id, hotkey, span, coldkey, kind, events, amount_rao, first_block, last_block)
    SELECT i.network_id, i.hotkey, (i.block_number / 1000)::integer, i.coldkey, i.kind,
      count(*), sum(i.amount_rao), min(i.block_number), max(i.block_number)
    FROM inserted i
    WHERE i.kind = ANY(sk) AND i.hotkey IS NOT NULL
      AND NOT EXISTS (SELECT FROM chain.stake_nominator_fill p WHERE p.network_id = i.network_id
        AND i.block_number BETWEEN p.first_block AND p.pending_through)
    GROUP BY 1, 2, 3, 4, 5
    ORDER BY 1, 2, 3, 4, 5
    ON CONFLICT ON CONSTRAINT stake_nominator_spans_key DO UPDATE SET
      events = s.events + excluded.events,
      amount_rao = CASE WHEN s.amount_rao IS NULL THEN excluded.amount_rao
        WHEN excluded.amount_rao IS NULL THEN s.amount_rao ELSE s.amount_rao + excluded.amount_rao END,
      first_block = least(s.first_block, excluded.first_block),
      last_block = greatest(s.last_block, excluded.last_block);
  END;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION chain.index_stake_nominators() FROM PUBLIC;

-- Created before the fill's record is read, so a writer that held the table
-- when this file began has committed by then: its rows are in the range the
-- record names, and every later insert meets the trigger.
CREATE TRIGGER index_stake_nominators AFTER INSERT ON chain.account_events
REFERENCING NEW TABLE AS inserted
FOR EACH STATEMENT EXECUTE FUNCTION chain.index_stake_nominators();

INSERT INTO chain.stake_nominator_fill (network_id, first_block, last_block, pending_through)
SELECT n.network_id, held.low, held.high, held.high
FROM chain.networks n
CROSS JOIN LATERAL (SELECT
  (SELECT min(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS low,
  (SELECT max(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS high) held
WHERE held.low IS NOT NULL;
