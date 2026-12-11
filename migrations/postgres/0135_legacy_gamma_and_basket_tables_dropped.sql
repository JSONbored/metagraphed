-- The two legacy economics stores 0131 kept, dropped with their rows once
-- their typed replacements hold their history:
--
--   app.chain_gamma (0047), GammaEnabled sampled by wall-clock time
--   (captured_at), which state.gamma_network (0074) replaced with validity
--   ranges keyed by the block a value took effect at.
--
--   The Root basket receiver's seven tables (0020, 0021, 0046) and the seven
--   functions behind their triggers and completion check, which
--   market.basket_samples (0078) replaced: one row per fund and block, filled
--   back through history by an archive walk.
--
-- 0131 kept them because no legacy row could be carried into the typed shape
-- without inventing a value: gamma_network needs the block a value took
-- effect at, and basket_samples needs trading_frozen, neither of which the
-- legacy captures read. Each is chain state, so the history comes from the
-- chain instead of from these rows, and this file drops them only once it has:
--
--   app.chain_gamma's earliest capture must not be older than
--   state.gamma_network's earliest range (dated by the chain core's block, the
--   time the history walk recorded for it (state.block_times, 0128),
--   or the pool samples written at it), and its newest not newer than the
--   gamma_network family's watermark, the last capture that read it whole.
--
--   Every Root basket capture's finalized block must lie inside the blocks
--   market.basket_samples spans. The samples are mainnet's, so a capture of
--   another network is never covered and refuses.
--
--   No legacy fund may hold a target: a fund's subnet target weights have no
--   typed column, and dropping one would lose it. A fund's other values have
--   typed homes (pending_entitlement_q64_bits is staker_yield) or were never
--   served (price_divisor_q64_bits, rate0_q32_bits, tr_splice_q64_bits).
--
-- A store holding history outside its replacement refuses the whole file,
-- which rolls back with nothing dropped, and the bootstrap names the store and
-- both spans.
--
-- Idempotent: a table or function already gone is skipped. A dependent object
-- this file does not know about refuses the whole file, since nothing here
-- cascades.
SET LOCAL lock_timeout = '10s';

DO $$
DECLARE
  legacy_low bigint;
  legacy_high bigint;
  typed_low bigint;
  typed_high bigint;
  targeted bigint;
BEGIN
  IF to_regclass('app.chain_gamma') IS NOT NULL THEN
    SELECT min(captured_at), max(captured_at) INTO legacy_low, legacy_high
      FROM app.chain_gamma;
    IF legacy_low IS NOT NULL THEN
      SELECT (extract(epoch FROM coalesce(b.produced_at, t.block_time, p.observed_at)) * 1000)::bigint,
             (SELECT (extract(epoch FROM observed_at) * 1000)::bigint
                FROM state.observations WHERE family = 'gamma_network')
        INTO typed_low, typed_high
        FROM (SELECT min(valid_from) AS block FROM state.gamma_network) s
        LEFT JOIN chain.blocks b
          ON b.network_id = 'finney' AND b.block_number = s.block
        LEFT JOIN state.block_times t ON t.block_number = s.block
        LEFT JOIN LATERAL (SELECT min(observed_at) AS observed_at
                             FROM market.pool_samples
                            WHERE block_number = s.block) p ON true;
      IF typed_low IS NULL OR typed_high IS NULL
         OR legacy_low < typed_low OR legacy_high > typed_high THEN
        RAISE EXCEPTION 'app.chain_gamma spans % to % ms and state.gamma_network only %: history outside it would be lost',
          legacy_low, legacy_high,
          CASE WHEN typed_low IS NULL OR typed_high IS NULL THEN 'nothing dated'
            ELSE typed_low || ' to ' || typed_high END
          USING ERRCODE = '55000';
      END IF;
    END IF;
  END IF;

  IF to_regclass('app.root_basket_captures') IS NOT NULL THEN
    SELECT min(finalized_block::bigint), max(finalized_block::bigint)
      INTO legacy_low, legacy_high
      FROM app.root_basket_captures;
    IF legacy_low IS NOT NULL THEN
      SELECT min(block_number), max(block_number) INTO typed_low, typed_high
        FROM market.basket_samples;
      IF typed_low IS NULL
         OR legacy_low < typed_low OR legacy_high > typed_high
         OR EXISTS (SELECT 1 FROM app.root_basket_captures
                     WHERE network <> 'finney') THEN
        RAISE EXCEPTION 'app.root_basket_captures spans % to % block and market.basket_samples only %: history outside it would be lost',
          legacy_low, legacy_high,
          CASE WHEN typed_low IS NULL THEN 'nothing'
            ELSE typed_low || ' to ' || typed_high || ' on finney' END
          USING ERRCODE = '55000';
      END IF;
    END IF;
  END IF;

  IF to_regclass('app.root_basket_fund_snapshots') IS NOT NULL THEN
    SELECT count(*) INTO targeted FROM app.root_basket_fund_snapshots
     WHERE targets_count > 0;
    IF targeted = 0 AND to_regclass('app.root_basket_targets') IS NOT NULL THEN
      SELECT count(DISTINCT (capture_id, hotkey)) INTO targeted
        FROM app.root_basket_targets;
    END IF;
    IF targeted > 0 THEN
      RAISE EXCEPTION 'app.root_basket_fund_snapshots holds % fund(s) with targets, which no typed column holds: they would be lost',
        targeted
        USING ERRCODE = '55000';
    END IF;
  END IF;
END $$;

DROP TABLE IF EXISTS app.chain_gamma;
-- One statement, so the receiver's foreign keys among its own tables need no
-- order and no cascade.
DROP TABLE IF EXISTS
  app.root_basket_current,
  app.root_basket_capture_completions,
  app.root_basket_targets,
  app.root_basket_holdings,
  app.root_basket_fund_snapshots,
  app.root_basket_capture_pages,
  app.root_basket_captures;
DROP FUNCTION IF EXISTS app.root_basket_completion_valid(text, text);
DROP FUNCTION IF EXISTS app.root_basket_lock();
DROP FUNCTION IF EXISTS app.root_basket_preserve_completed();
DROP FUNCTION IF EXISTS app.root_basket_preserve_receipt();
DROP FUNCTION IF EXISTS app.root_basket_check_replay();
DROP FUNCTION IF EXISTS app.root_basket_check_completion();
DROP FUNCTION IF EXISTS app.root_basket_check_current();
