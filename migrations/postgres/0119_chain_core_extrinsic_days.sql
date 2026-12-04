-- The chain core's extrinsics by UTC day, kept beside the columnstore.
--
-- The chain/activity and chain/fees projections bucket a window's extrinsics
-- by the UTC day of their block's time, `chain.epoch_ms(COALESCE(produced_at,
-- observed_at)) / 86400000` (src/projection-lanes.ts EPOCH_DAY_EXPR over the
-- lanes' derived extrinsics table): each day's count, successes, signed
-- count, fee and tip totals, and distinct signers. Through the derived table
-- that is every extrinsic of the window decompressed and joined to its block
-- before it is counted, and the 30-day statements ran 5.7 to 7.9 s on every
-- lane tick (2026-12-04, after the blocks side was bounded).
--
--   extrinsic_days         each (network, day): its extrinsics, those whose
--                          success is true, those with a signer, and the sum
--                          of their fees and tips in rao, a NULL fee or tip
--                          counted as 0 as the projections' COALESCE does.
--   extrinsic_signer_days  each (network, day, signer) that signed an
--                          extrinsic that day. A day's distinct signers are
--                          its rows, read through the primary key.
--   extrinsic_day_fill     the writer's fill of the rows held before this
--                          file, as 0105's transfer_pair_fill.
--   extrinsic_day_parts    a transaction's counts until its commit folds
--                          them into the two above: never seen by another.
--
-- A window starts mid-day: a reader takes its whole days from here and the
-- extrinsics of its first, partial day from the table itself, bounded by that
-- day's blocks (src/chain-core-extrinsic-days.ts).
--
-- One statement trigger on chain.extrinsics counts each insert's own rows,
-- each dated by its block, which the chain core's writer inserts before the
-- block's extrinsics and never changes (ON CONFLICT DO NOTHING). The fill and
-- its coordination with the trigger are 0105's as 0112 left them: a row the
-- fill has not reached is the fill's to count, and a slice that fails is a
-- warning and never the insert's failure. The fill walks newest first, so a
-- reader answers a window wholly above the blocks it has still to fold before
-- it is done.
--
-- THE DAY ROWS ARE LOCKED AT COMMIT ONLY. Every write of a day meets that
-- day's one row, and the chain core writes concurrently: the head's posts
-- today, the backfill's parallel posts, adjacent 16-block batches of one old
-- day, and any write's fill slice below the head. Counted in the statement,
-- each write would hold its days' rows from its extrinsics to its commit, and
-- the second of two backfill posts in one day would wait out the first's
-- events and account events behind it. So the statement only stages its
-- counts, one row per (statement, day) in chain.extrinsic_day_parts, an
-- insert no other transaction's insert can wait on; a deferred trigger folds
-- the transaction's parts into the days at its commit, in one statement
-- taking every key in order (the signer days, then the days), so a write
-- waits at most for another's commit and two never wait on each other. A
-- signer day is written once (ON CONFLICT DO NOTHING), never rewritten, so a
-- signer held already costs a write no lock and no tuple.
--
-- No foreign keys: every row is derived from an extrinsic that already
-- references its network and signer.
SET LOCAL lock_timeout = '10s';

CREATE TABLE chain.extrinsic_days (
  network_id text NOT NULL,
  day integer NOT NULL CHECK (day >= 0),
  extrinsics bigint NOT NULL CHECK (extrinsics > 0),
  successful bigint NOT NULL CHECK (successful BETWEEN 0 AND extrinsics),
  signed bigint NOT NULL CHECK (signed BETWEEN 0 AND extrinsics),
  fee_rao numeric NOT NULL CHECK (fee_rao >= 0),
  tip_rao numeric NOT NULL CHECK (tip_rao >= 0),
  PRIMARY KEY (network_id, day)
);

CREATE TABLE chain.extrinsic_signer_days (
  network_id text NOT NULL,
  day integer NOT NULL CHECK (day >= 0),
  signer bigint NOT NULL,
  PRIMARY KEY (network_id, day, signer)
);

CREATE TABLE chain.extrinsic_day_fill (
  network_id text PRIMARY KEY,
  first_block bigint NOT NULL,
  last_block bigint NOT NULL CHECK (last_block >= first_block),
  -- The fill has folded (pending_through, last_block]; it is done once this
  -- is below first_block.
  pending_through bigint NOT NULL CHECK (pending_through BETWEEN first_block - 1 AND last_block)
);

-- A transaction's counts, one row per (statement, day): the day's extrinsic,
-- success, signed, fee and tip counts and its distinct signers. Its own
-- transaction's commit folds and deletes them, so no other ever reads one.
CREATE TABLE chain.extrinsic_day_parts (
  xact xid8 NOT NULL DEFAULT pg_catalog.pg_current_xact_id(),
  network_id text NOT NULL,
  day integer NOT NULL CHECK (day >= 0),
  extrinsics bigint NOT NULL CHECK (extrinsics > 0),
  successful bigint NOT NULL,
  signed bigint NOT NULL,
  fee_rao numeric NOT NULL,
  tip_rao numeric NOT NULL,
  signers bigint[] NOT NULL
);
CREATE INDEX extrinsic_day_parts_xact ON chain.extrinsic_day_parts (xact);

-- The commit's fold: every part this transaction staged (pg_current_xact_id
-- is the top transaction's, in a subtransaction too), in one statement whose
-- inserts each take their keys in order. The first part's trigger folds them
-- all, and the rest find none.
CREATE FUNCTION chain.fold_extrinsic_day_parts() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, chain, pg_temp
SET plan_cache_mode = force_custom_plan
AS $$
BEGIN
  WITH p AS (
    DELETE FROM chain.extrinsic_day_parts WHERE xact = pg_catalog.pg_current_xact_id()
    RETURNING network_id, day, extrinsics, successful, signed, fee_rao, tip_rao, signers
  ), days AS (
    INSERT INTO chain.extrinsic_days AS t (network_id, day, extrinsics, successful, signed, fee_rao, tip_rao)
    SELECT network_id, day, sum(extrinsics), sum(successful), sum(signed), sum(fee_rao), sum(tip_rao)
    FROM p GROUP BY 1, 2 ORDER BY 1, 2
    ON CONFLICT (network_id, day) DO UPDATE SET
      extrinsics = t.extrinsics + excluded.extrinsics, successful = t.successful + excluded.successful,
      signed = t.signed + excluded.signed, fee_rao = t.fee_rao + excluded.fee_rao,
      tip_rao = t.tip_rao + excluded.tip_rao
  )
  INSERT INTO chain.extrinsic_signer_days (network_id, day, signer)
  SELECT DISTINCT p.network_id, p.day, s.signer FROM p CROSS JOIN LATERAL unnest(p.signers) AS s(signer)
  ORDER BY 1, 2, 3
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION chain.fold_extrinsic_day_parts() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER fold_extrinsic_day_parts AFTER INSERT ON chain.extrinsic_day_parts
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION chain.fold_extrinsic_day_parts();

-- One slice of the fill, run alone (the trigger folds its own slice with its
-- rows): the next 250 blocks below pending_through, staged from the table in
-- one statement, in a subtransaction. A network whose record another
-- transaction holds is skipped, never waited for, and a failure is a warning.
CREATE FUNCTION chain.fill_extrinsic_days() RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, chain, pg_temp
SET plan_cache_mode = force_custom_plan
SET lock_timeout = '2s'
AS $$
DECLARE
  f chain.extrinsic_day_fill;
  low bigint;
BEGIN
  SELECT * INTO f FROM chain.extrinsic_day_fill
  WHERE pending_through >= first_block
  ORDER BY network_id LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  low := greatest(f.first_block, f.pending_through - 249);
  INSERT INTO chain.extrinsic_day_parts (network_id, day, extrinsics, successful, signed, fee_rao, tip_rao, signers)
  SELECT x.network_id, (chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) / 86400000)::integer,
    count(*), count(*) FILTER (WHERE x.success), count(x.signer), sum(COALESCE(x.fee_rao, 0)),
    sum(COALESCE(x.tip_rao, 0)), COALESCE(array_agg(DISTINCT x.signer) FILTER (WHERE x.signer IS NOT NULL), '{}')
  FROM chain.extrinsics x
  JOIN chain.blocks b ON b.network_id = x.network_id AND b.block_number = x.block_number
    AND b.block_number BETWEEN low AND f.pending_through
  WHERE x.network_id = f.network_id AND x.block_number BETWEEN low AND f.pending_through
  GROUP BY 1, 2;
  UPDATE chain.extrinsic_day_fill SET pending_through = low - 1 WHERE network_id = f.network_id;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'chain.fill_extrinsic_days: % (%)', SQLERRM, SQLSTATE;
END $$;
REVOKE ALL ON FUNCTION chain.fill_extrinsic_days() FROM PUBLIC;

CREATE FUNCTION chain.roll_up_extrinsic_days() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, chain, pg_temp
SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  claimed chain.extrinsic_day_fill;
  low bigint;
BEGIN
  -- A row at or below a network's pending_through (and at or above its
  -- first_block) is the fill's to count: 0105's hold on the record, so no
  -- slice passes the row unseen.
  PERFORM FROM chain.extrinsic_day_fill f
  WHERE f.pending_through >= f.first_block
    AND EXISTS (SELECT FROM inserted i WHERE i.network_id = f.network_id
      AND i.block_number BETWEEN f.first_block AND f.pending_through)
  ORDER BY f.network_id
  FOR SHARE;

  -- The writer's share of the fill: the next slice, if no other transaction
  -- holds the record (never waited for).
  SELECT * INTO claimed FROM chain.extrinsic_day_fill
  WHERE pending_through >= first_block
  ORDER BY network_id LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF FOUND THEN
    low := greatest(claimed.first_block, claimed.pending_through - 249);
  END IF;

  -- This statement's own rows and the slice's, staged in ONE statement. If
  -- it fails with the slice, the statement's own rows are staged alone below,
  -- and the insert lands.
  BEGIN
    WITH r AS (
      SELECT i.network_id, i.block_number, i.signer, i.success, i.fee_rao, i.tip_rao
      FROM inserted i
      WHERE NOT EXISTS (SELECT FROM chain.extrinsic_day_fill p WHERE p.network_id = i.network_id
        AND i.block_number BETWEEN p.first_block AND p.pending_through)
      UNION ALL
      SELECT x.network_id, x.block_number, x.signer, x.success, x.fee_rao, x.tip_rao
      FROM chain.extrinsics x
      WHERE low IS NOT NULL AND x.network_id = claimed.network_id
        AND x.block_number BETWEEN low AND claimed.pending_through
    )
    INSERT INTO chain.extrinsic_day_parts (network_id, day, extrinsics, successful, signed, fee_rao, tip_rao, signers)
    SELECT r.network_id, (chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) / 86400000)::integer,
      count(*), count(*) FILTER (WHERE r.success), count(r.signer), sum(COALESCE(r.fee_rao, 0)),
      sum(COALESCE(r.tip_rao, 0)), COALESCE(array_agg(DISTINCT r.signer) FILTER (WHERE r.signer IS NOT NULL), '{}')
    FROM r JOIN chain.blocks b ON b.network_id = r.network_id AND b.block_number = r.block_number
    GROUP BY 1, 2;
    IF low IS NOT NULL THEN
      UPDATE chain.extrinsic_day_fill SET pending_through = low - 1 WHERE network_id = claimed.network_id;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    IF low IS NULL THEN
      RAISE;
    END IF;
    RAISE WARNING 'chain.roll_up_extrinsic_days: the fill slice failed: % (%)', SQLERRM, SQLSTATE;
    INSERT INTO chain.extrinsic_day_parts (network_id, day, extrinsics, successful, signed, fee_rao, tip_rao, signers)
    SELECT i.network_id, (chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) / 86400000)::integer,
      count(*), count(*) FILTER (WHERE i.success), count(i.signer), sum(COALESCE(i.fee_rao, 0)),
      sum(COALESCE(i.tip_rao, 0)), COALESCE(array_agg(DISTINCT i.signer) FILTER (WHERE i.signer IS NOT NULL), '{}')
    FROM inserted i JOIN chain.blocks b ON b.network_id = i.network_id AND b.block_number = i.block_number
    WHERE NOT EXISTS (SELECT FROM chain.extrinsic_day_fill p WHERE p.network_id = i.network_id
      AND i.block_number BETWEEN p.first_block AND p.pending_through)
    GROUP BY 1, 2;
  END;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION chain.roll_up_extrinsic_days() FROM PUBLIC;

-- Created before the fill's record is read, so a writer that held the table
-- when this file began has committed by then: its rows are in the range the
-- record names, and every later insert meets the trigger.
CREATE TRIGGER roll_up_extrinsic_days AFTER INSERT ON chain.extrinsics
REFERENCING NEW TABLE AS inserted
FOR EACH STATEMENT EXECUTE FUNCTION chain.roll_up_extrinsic_days();

INSERT INTO chain.extrinsic_day_fill (network_id, first_block, last_block, pending_through)
SELECT n.network_id, held.low, held.high, held.high
FROM chain.networks n
CROSS JOIN LATERAL (SELECT
  (SELECT min(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS low,
  (SELECT max(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS high) held
WHERE held.low IS NOT NULL;
