-- The chain core's transfers by span, sender and recipient, kept beside the
-- columnstore (ADR 0033).
--
-- The transfer projections (/chain/transfers and /chain/transfer-pairs) fold
-- a window's Transfer events: their count and volume, the distinct senders
-- and recipients, and the senders, recipients and (sender, recipient) pairs
-- that moved the most. Through the lanes' derived account_events table that
-- is every account event of the window decompressed, since a Transfer is in
-- nearly every compressed batch, and each row joined to its block and both
-- its accounts before it is counted: the 7- and 30-day windows ran into the
-- 30 s statement timeout (2026-12-03).
--
--   transfer_pair_spans  each (1,000-block span, sender, recipient, valued):
--                        its Transfer events, the sum of their amounts in
--                        rao (NULL while every amount summed is NULL, as
--                        SQL's sum is), and its first and last block. The
--                        sender is the event's hotkey and the recipient its
--                        coldkey, as the account index holds a transfer;
--                        either may be NULL, and NULL is one group there, so
--                        the key treats NULLs as equal. `valued` is whether
--                        the amount is known and not negative: the pairs
--                        projection counts only those, the transfers
--                        projection every one. A window's first span is
--                        partial: a reader takes its whole spans from here
--                        and the blocks below the first whole span (at most
--                        999) from the account index itself.
--   transfer_pair_fill   the writer's fill of the rows held before this file,
--                        as 0068's account_event_fill.
--
-- A Transfer is every event kind named 'Transfer', whatever its pallet, as the
-- projections' `event_kind = 'Transfer'` selects it.
--
-- One statement trigger on chain.account_events keeps the spans from each
-- insert's own rows. The fill, its coordination with the trigger, SECURITY
-- DEFINER and the grants are 0068's: a writing role needs no grant on these
-- tables, a row the fill has not reached is the fill's to count, and a slice
-- that fails is a warning, never the insert's failure. One change: the
-- trigger upserts its own rows and its slice of the fill in one statement
-- ordered by the key, so a transaction locks every span row it touches in one
-- order and concurrent core writes (the head, the re-post and the backfill's)
-- queue on a shared key rather than deadlock. The fill walks newest first, so
-- a reader answers a window wholly above the blocks it has still to fold
-- before it is done (src/chain-core-transfers.ts).
--
-- No foreign keys: every row is derived from an account event that already
-- references its network, accounts and kind.
SET LOCAL lock_timeout = '10s';

CREATE TABLE chain.transfer_pair_spans (
  network_id text NOT NULL,
  span integer NOT NULL CHECK (span >= 0),
  sender bigint,
  recipient bigint,
  valued boolean NOT NULL,
  transfers integer NOT NULL CHECK (transfers > 0),
  amount_rao numeric,
  first_block bigint NOT NULL,
  last_block bigint NOT NULL CHECK (last_block >= first_block),
  CONSTRAINT transfer_pair_spans_key UNIQUE NULLS NOT DISTINCT (network_id, span, sender, recipient, valued)
);

CREATE TABLE chain.transfer_pair_fill (
  network_id text PRIMARY KEY,
  first_block bigint NOT NULL,
  last_block bigint NOT NULL CHECK (last_block >= first_block),
  -- The fill has folded (pending_through, last_block]; it is done once this
  -- is below first_block.
  pending_through bigint NOT NULL CHECK (pending_through BETWEEN first_block - 1 AND last_block)
);

-- The Transfer kinds, every pallet's; empty before the chain core has seen
-- one. A kind exists before any row names it, so a statement reading this
-- first sees every kind its rows can hold.
CREATE FUNCTION chain.transfer_kinds() RETURNS smallint[]
LANGUAGE sql STABLE PARALLEL SAFE
SET search_path = pg_catalog, chain
RETURN (SELECT COALESCE(array_agg(kind ORDER BY kind), '{}') FROM chain.event_kinds WHERE name = 'Transfer');

-- One slice of the fill, run alone (the trigger folds its own slice with its
-- rows): the next 250 blocks below pending_through, folded from the table in
-- one upsert ordered by the key, in a subtransaction. A network whose record another
-- transaction holds is skipped, never waited for, and a failure is a warning:
-- the fill is the writer's background work, and the insert it rides on must
-- land whatever becomes of it. A cancel is not a failure PL/pgSQL can catch,
-- so a slice stays small enough never to meet the writer's statement limit.
CREATE FUNCTION chain.fill_transfer_pairs() RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, chain, pg_temp
AS $$
DECLARE
  f chain.transfer_pair_fill;
  low bigint;
  tk smallint[];
BEGIN
  SELECT * INTO f FROM chain.transfer_pair_fill
  WHERE pending_through >= first_block
  ORDER BY network_id LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  low := greatest(f.first_block, f.pending_through - 249);
  tk := chain.transfer_kinds();
  INSERT INTO chain.transfer_pair_spans AS s
    (network_id, span, sender, recipient, valued, transfers, amount_rao, first_block, last_block)
  SELECT e.network_id, (e.block_number / 1000)::integer, e.hotkey, e.coldkey,
    COALESCE(e.amount_rao >= 0, false), count(*), sum(e.amount_rao), min(e.block_number), max(e.block_number)
  FROM chain.account_events e
  WHERE e.network_id = f.network_id AND e.block_number BETWEEN low AND f.pending_through AND e.kind = ANY(tk)
  GROUP BY 1, 2, 3, 4, 5
  ORDER BY 1, 2, 3, 4, 5
  ON CONFLICT ON CONSTRAINT transfer_pair_spans_key DO UPDATE SET
    transfers = s.transfers + excluded.transfers,
    amount_rao = CASE WHEN s.amount_rao IS NULL THEN excluded.amount_rao
      WHEN excluded.amount_rao IS NULL THEN s.amount_rao ELSE s.amount_rao + excluded.amount_rao END,
    first_block = least(s.first_block, excluded.first_block),
    last_block = greatest(s.last_block, excluded.last_block);
  UPDATE chain.transfer_pair_fill SET pending_through = low - 1 WHERE network_id = f.network_id;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'chain.fill_transfer_pairs: % (%)', SQLERRM, SQLSTATE;
END $$;
REVOKE ALL ON FUNCTION chain.fill_transfer_pairs() FROM PUBLIC;

CREATE FUNCTION chain.index_transfer_pairs() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, chain, pg_temp
AS $$
DECLARE
  tk smallint[];
  claimed chain.transfer_pair_fill;
  low bigint;
BEGIN
  -- A row at or below a network's pending_through (and at or above its
  -- first_block) is the fill's to count. When this statement has one, the
  -- network's record is held FOR SHARE until commit, so no slice passes the
  -- row unseen, and a slice already running is waited for and read where it
  -- stopped. pending_through only falls, so a row outside the range now stays
  -- outside it.
  PERFORM FROM chain.transfer_pair_fill f
  WHERE f.pending_through >= f.first_block
    AND EXISTS (SELECT FROM inserted i WHERE i.network_id = f.network_id
      AND i.block_number BETWEEN f.first_block AND f.pending_through)
  ORDER BY f.network_id
  FOR SHARE;

  tk := chain.transfer_kinds();
  -- The writer's share of the fill: the next slice, if no other transaction
  -- holds the record (never waited for).
  SELECT * INTO claimed FROM chain.transfer_pair_fill
  WHERE pending_through >= first_block
  ORDER BY network_id LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF FOUND THEN
    low := greatest(claimed.first_block, claimed.pending_through - 249);
  END IF;

  -- This statement's own rows and the slice's, in ONE upsert ordered by the
  -- key, so every span row this transaction locks is locked in the key's
  -- order: two writers whose keys overlap queue on the first they share and
  -- never cycle, whatever order their blocks arrived in (the chain core runs
  -- the head, the re-post and two backfill writes at once). A slice that
  -- reaches a row this statement left to it counts that row from the table.
  -- The slice is the fill's background work: if the upsert fails with it,
  -- the statement's own rows are kept alone, and the insert lands.
  BEGIN
    INSERT INTO chain.transfer_pair_spans AS s
      (network_id, span, sender, recipient, valued, transfers, amount_rao, first_block, last_block)
    SELECT r.network_id, (r.block_number / 1000)::integer, r.hotkey, r.coldkey,
      COALESCE(r.amount_rao >= 0, false), count(*), sum(r.amount_rao), min(r.block_number), max(r.block_number)
    FROM (
      SELECT i.network_id, i.block_number, i.hotkey, i.coldkey, i.amount_rao
      FROM inserted i
      WHERE i.kind = ANY(tk)
        AND NOT EXISTS (SELECT FROM chain.transfer_pair_fill p WHERE p.network_id = i.network_id
          AND i.block_number BETWEEN p.first_block AND p.pending_through)
      UNION ALL
      SELECT e.network_id, e.block_number, e.hotkey, e.coldkey, e.amount_rao
      FROM chain.account_events e
      WHERE low IS NOT NULL AND e.network_id = claimed.network_id
        AND e.block_number BETWEEN low AND claimed.pending_through AND e.kind = ANY(tk)
    ) r
    GROUP BY 1, 2, 3, 4, 5
    ORDER BY 1, 2, 3, 4, 5
    ON CONFLICT ON CONSTRAINT transfer_pair_spans_key DO UPDATE SET
      transfers = s.transfers + excluded.transfers,
      amount_rao = CASE WHEN s.amount_rao IS NULL THEN excluded.amount_rao
        WHEN excluded.amount_rao IS NULL THEN s.amount_rao ELSE s.amount_rao + excluded.amount_rao END,
      first_block = least(s.first_block, excluded.first_block),
      last_block = greatest(s.last_block, excluded.last_block);
    IF low IS NOT NULL THEN
      UPDATE chain.transfer_pair_fill SET pending_through = low - 1 WHERE network_id = claimed.network_id;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    IF low IS NULL THEN
      RAISE;
    END IF;
    RAISE WARNING 'chain.index_transfer_pairs: the fill slice failed: % (%)', SQLERRM, SQLSTATE;
    INSERT INTO chain.transfer_pair_spans AS s
      (network_id, span, sender, recipient, valued, transfers, amount_rao, first_block, last_block)
    SELECT i.network_id, (i.block_number / 1000)::integer, i.hotkey, i.coldkey,
      COALESCE(i.amount_rao >= 0, false), count(*), sum(i.amount_rao), min(i.block_number), max(i.block_number)
    FROM inserted i
    WHERE i.kind = ANY(tk)
      AND NOT EXISTS (SELECT FROM chain.transfer_pair_fill p WHERE p.network_id = i.network_id
        AND i.block_number BETWEEN p.first_block AND p.pending_through)
    GROUP BY 1, 2, 3, 4, 5
    ORDER BY 1, 2, 3, 4, 5
    ON CONFLICT ON CONSTRAINT transfer_pair_spans_key DO UPDATE SET
      transfers = s.transfers + excluded.transfers,
      amount_rao = CASE WHEN s.amount_rao IS NULL THEN excluded.amount_rao
        WHEN excluded.amount_rao IS NULL THEN s.amount_rao ELSE s.amount_rao + excluded.amount_rao END,
      first_block = least(s.first_block, excluded.first_block),
      last_block = greatest(s.last_block, excluded.last_block);
  END;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION chain.index_transfer_pairs() FROM PUBLIC;

-- Created before the fill's record is read, so a writer that held the table
-- when this file began has committed by then: its rows are in the range the
-- record names, and every later insert meets the trigger.
CREATE TRIGGER index_transfer_pairs AFTER INSERT ON chain.account_events
REFERENCING NEW TABLE AS inserted
FOR EACH STATEMENT EXECUTE FUNCTION chain.index_transfer_pairs();

INSERT INTO chain.transfer_pair_fill (network_id, first_block, last_block, pending_through)
SELECT n.network_id, held.low, held.high, held.high
FROM chain.networks n
CROSS JOIN LATERAL (SELECT
  (SELECT min(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS low,
  (SELECT max(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS high) held
WHERE held.low IS NOT NULL;
