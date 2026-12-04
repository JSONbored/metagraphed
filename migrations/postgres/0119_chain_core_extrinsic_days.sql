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
--   extrinsic_signer_days  each (network, day, signer): the signer's
--                          extrinsics that day. A day's distinct signers are
--                          its rows, read through the primary key.
--   extrinsic_day_fill     the writer's fill of the rows held before this
--                          file, as 0105's transfer_pair_fill.
--
-- A window starts mid-day: a reader takes its whole days from here and the
-- extrinsics of its first, partial day from the table itself, bounded by that
-- day's blocks (src/chain-core-extrinsic-days.ts).
--
-- One statement trigger on chain.extrinsics keeps both tables from each
-- insert's own rows, each dated by its block, which the chain core's writer
-- inserts before the block's extrinsics and never changes (ON CONFLICT DO
-- NOTHING). The fill, its coordination with the trigger, SECURITY DEFINER and
-- the slice's bound are 0105's as 0112 left them: a row the fill has not
-- reached is the fill's to count, a slice that fails is a warning and never
-- the insert's failure, and every row this transaction locks is locked in
-- the key's order (the days, then the signer days). The fill walks newest
-- first, so a reader answers a window wholly above the blocks it has still to
-- fold before it is done.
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
  extrinsics integer NOT NULL CHECK (extrinsics > 0),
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

-- One slice of the fill, run alone (the trigger folds its own slice with its
-- rows): the next 250 blocks below pending_through, folded from the table in
-- one statement ordered by the key, in a subtransaction. A network whose
-- record another transaction holds is skipped, never waited for, and a
-- failure is a warning.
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
  WITH d AS MATERIALIZED (
    SELECT x.network_id, (chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) / 86400000)::integer AS day,
      x.signer, x.success, x.fee_rao, x.tip_rao
    FROM chain.extrinsics x
    JOIN chain.blocks b ON b.network_id = x.network_id AND b.block_number = x.block_number
      AND b.block_number BETWEEN low AND f.pending_through
    WHERE x.network_id = f.network_id AND x.block_number BETWEEN low AND f.pending_through
  ), days AS (
    INSERT INTO chain.extrinsic_days AS t (network_id, day, extrinsics, successful, signed, fee_rao, tip_rao)
    SELECT network_id, day, count(*), count(*) FILTER (WHERE success), count(signer),
      sum(COALESCE(fee_rao, 0)), sum(COALESCE(tip_rao, 0))
    FROM d GROUP BY 1, 2 ORDER BY 1, 2
    ON CONFLICT (network_id, day) DO UPDATE SET
      extrinsics = t.extrinsics + excluded.extrinsics, successful = t.successful + excluded.successful,
      signed = t.signed + excluded.signed, fee_rao = t.fee_rao + excluded.fee_rao,
      tip_rao = t.tip_rao + excluded.tip_rao
  )
  INSERT INTO chain.extrinsic_signer_days AS t (network_id, day, signer, extrinsics)
  SELECT network_id, day, signer, count(*) FROM d WHERE signer IS NOT NULL
  GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
  ON CONFLICT (network_id, day, signer) DO UPDATE SET extrinsics = t.extrinsics + excluded.extrinsics;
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
  prior text;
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

  -- This statement's own rows and the slice's, in ONE statement whose two
  -- upserts each take their keys in order. If it fails with the slice, the
  -- statement's own rows are kept alone below, and the insert lands.
  BEGIN
    -- 0112's bound on a fill slice, for this block alone.
    IF low IS NOT NULL THEN
      prior := pg_catalog.current_setting('lock_timeout');
      PERFORM pg_catalog.set_config('lock_timeout', '2s', true);
    END IF;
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
    ), d AS MATERIALIZED (
      SELECT r.network_id, (chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) / 86400000)::integer AS day,
        r.signer, r.success, r.fee_rao, r.tip_rao
      FROM r JOIN chain.blocks b ON b.network_id = r.network_id AND b.block_number = r.block_number
    ), days AS (
      INSERT INTO chain.extrinsic_days AS t (network_id, day, extrinsics, successful, signed, fee_rao, tip_rao)
      SELECT network_id, day, count(*), count(*) FILTER (WHERE success), count(signer),
        sum(COALESCE(fee_rao, 0)), sum(COALESCE(tip_rao, 0))
      FROM d GROUP BY 1, 2 ORDER BY 1, 2
      ON CONFLICT (network_id, day) DO UPDATE SET
        extrinsics = t.extrinsics + excluded.extrinsics, successful = t.successful + excluded.successful,
        signed = t.signed + excluded.signed, fee_rao = t.fee_rao + excluded.fee_rao,
        tip_rao = t.tip_rao + excluded.tip_rao
    )
    INSERT INTO chain.extrinsic_signer_days AS t (network_id, day, signer, extrinsics)
    SELECT network_id, day, signer, count(*) FROM d WHERE signer IS NOT NULL
    GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
    ON CONFLICT (network_id, day, signer) DO UPDATE SET extrinsics = t.extrinsics + excluded.extrinsics;
    IF low IS NOT NULL THEN
      UPDATE chain.extrinsic_day_fill SET pending_through = low - 1 WHERE network_id = claimed.network_id;
      PERFORM pg_catalog.set_config('lock_timeout', prior, true);
    END IF;
  EXCEPTION WHEN OTHERS THEN
    IF low IS NULL THEN
      RAISE;
    END IF;
    RAISE WARNING 'chain.roll_up_extrinsic_days: the fill slice failed: % (%)', SQLERRM, SQLSTATE;
    WITH d AS MATERIALIZED (
      SELECT i.network_id, (chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) / 86400000)::integer AS day,
        i.signer, i.success, i.fee_rao, i.tip_rao
      FROM inserted i JOIN chain.blocks b ON b.network_id = i.network_id AND b.block_number = i.block_number
      WHERE NOT EXISTS (SELECT FROM chain.extrinsic_day_fill p WHERE p.network_id = i.network_id
        AND i.block_number BETWEEN p.first_block AND p.pending_through)
    ), days AS (
      INSERT INTO chain.extrinsic_days AS t (network_id, day, extrinsics, successful, signed, fee_rao, tip_rao)
      SELECT network_id, day, count(*), count(*) FILTER (WHERE success), count(signer),
        sum(COALESCE(fee_rao, 0)), sum(COALESCE(tip_rao, 0))
      FROM d GROUP BY 1, 2 ORDER BY 1, 2
      ON CONFLICT (network_id, day) DO UPDATE SET
        extrinsics = t.extrinsics + excluded.extrinsics, successful = t.successful + excluded.successful,
        signed = t.signed + excluded.signed, fee_rao = t.fee_rao + excluded.fee_rao,
        tip_rao = t.tip_rao + excluded.tip_rao
    )
    INSERT INTO chain.extrinsic_signer_days AS t (network_id, day, signer, extrinsics)
    SELECT network_id, day, signer, count(*) FROM d WHERE signer IS NOT NULL
    GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
    ON CONFLICT (network_id, day, signer) DO UPDATE SET extrinsics = t.extrinsics + excluded.extrinsics;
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
