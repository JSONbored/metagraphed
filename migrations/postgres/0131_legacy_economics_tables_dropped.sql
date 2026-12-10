-- The legacy economics tables the typed stores superseded, dropped with their
-- rows: the per-subnet Gamma tables app.subnet_gamma, app.gamma_deposits and
-- app.subnet_services (0047), the on-chain oracle's app.tao_usd_oracle
-- (0048), and the balancer and alpha-asset series app.swap_balancer and
-- app.alpha_assets (0049). Every route answers from the typed tables instead:
-- the pool samples, gamma state and oracle feeds of 0074. Nothing reads or
-- writes the legacy tables, and no native source declares them.
--
-- Two legacy stores stay, since their rows cannot be carried into the typed
-- tables without inventing a value and dropping them would lose history:
--
--   app.chain_gamma (0047) samples GammaEnabled by wall-clock time
--   (captured_at). state.gamma_network is keyed by the block a value took
--   effect at (valid_from), which no legacy row records, and its oracle
--   column is NULL only where no oracle account is set, which the legacy
--   capture never read.
--
--   The Root basket receiver's seven tables (0020, 0021, 0046), whose funds
--   live in app.root_basket_fund_snapshots. market.basket_samples requires
--   trading_frozen (BasketTradingFrozen), which no legacy capture read, and
--   has no home for a fund's pending_entitlement_q64_bits,
--   price_divisor_q64_bits, rate0_q32_bits, tr_splice_q64_bits or
--   targets_count.
--
-- A table is dropped only while its typed replacement reaches back as far:
-- its earliest capture, by time or by block, must not be older than the
-- typed table's earliest. One that holds older history refuses the whole
-- file, which rolls back with nothing dropped, and the bootstrap names the
-- table and both bounds. Each of these is chain state an archive walk can
-- fill into the typed table, the oracle's feeds included (TaoUsdPriceFed,
-- which the feed build reads from the chain core), so a refusal waits for the
-- walk rather than copying a legacy row the typed shape cannot hold: the
-- legacy oracle kept the accepted price and never the feed itself.
--
-- What the legacy oracle did read that the typed feeds may lack is copied
-- first: the accepted price at each fed block, which TaoUsdPrice names in
-- storage, fills a typed feed whose accepted price has not been folded yet.
--
-- Idempotent: a table already gone is skipped. A dependent object this file
-- does not know about refuses the whole file, since nothing here cascades.
SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
  IF to_regclass('app.tao_usd_oracle') IS NOT NULL THEN
    UPDATE market.tao_usd_feeds f
       SET accepted = o.price_raw::numeric
      FROM app.tao_usd_oracle o
     WHERE f.fed_at = o.block_number
       AND f.accepted IS NULL
       AND o.price_raw IS NOT NULL
       AND o.price_raw::numeric BETWEEN 1 AND f.feed;
  END IF;
END $$;

DO $$
DECLARE
  bound record;
  legacy bigint;
  typed bigint;
BEGIN
  FOR bound IN
    SELECT * FROM (VALUES
      -- Pool samples are stamped with their block's time.
      ('subnet_gamma', 'SELECT min(captured_at) FROM app.subnet_gamma',
       'market.pool_samples', 'ms',
       'SELECT (extract(epoch FROM min(observed_at)) * 1000)::bigint FROM market.pool_samples'),
      ('swap_balancer', 'SELECT min(captured_at) FROM app.swap_balancer',
       'market.pool_samples', 'ms',
       'SELECT (extract(epoch FROM min(observed_at)) * 1000)::bigint FROM market.pool_samples'),
      ('alpha_assets', 'SELECT min(captured_at) FROM app.alpha_assets',
       'market.pool_samples', 'ms',
       'SELECT (extract(epoch FROM min(observed_at)) * 1000)::bigint FROM market.pool_samples'),
      -- A state range starts at a block: dated by the chain core's block, or
      -- by the pool samples the same capture wrote at it.
      ('gamma_deposits', 'SELECT min(captured_at) FROM app.gamma_deposits',
       'state.gamma_deposits', 'ms',
       'SELECT (extract(epoch FROM coalesce(b.produced_at, p.observed_at)) * 1000)::bigint '
         || 'FROM (SELECT min(valid_from) AS block FROM state.gamma_deposits) s '
         || 'LEFT JOIN chain.blocks b ON b.network_id = ''finney'' AND b.block_number = s.block '
         || 'LEFT JOIN LATERAL (SELECT min(observed_at) AS observed_at FROM market.pool_samples '
         || 'WHERE block_number = s.block) p ON true'),
      ('subnet_services', 'SELECT min(captured_at) FROM app.subnet_services',
       'state.subnet_services', 'ms',
       'SELECT (extract(epoch FROM coalesce(b.produced_at, p.observed_at)) * 1000)::bigint '
         || 'FROM (SELECT min(valid_from) AS block FROM state.subnet_services) s '
         || 'LEFT JOIN chain.blocks b ON b.network_id = ''finney'' AND b.block_number = s.block '
         || 'LEFT JOIN LATERAL (SELECT min(observed_at) AS observed_at FROM market.pool_samples '
         || 'WHERE block_number = s.block) p ON true'),
      -- Both oracle tables are keyed by the block a price was fed at.
      ('tao_usd_oracle', 'SELECT min(block_number) FROM app.tao_usd_oracle',
       'market.tao_usd_feeds', 'block',
       'SELECT min(fed_at) FROM market.tao_usd_feeds')
    ) AS t(name, legacy_sql, replacement, unit, typed_sql)
  LOOP
    IF to_regclass(format('app.%I', bound.name)) IS NULL THEN
      CONTINUE;
    END IF;
    EXECUTE bound.legacy_sql INTO legacy;
    IF legacy IS NULL THEN
      CONTINUE;
    END IF;
    EXECUTE bound.typed_sql INTO typed;
    IF typed IS NULL OR legacy < typed THEN
      RAISE EXCEPTION 'app.% reaches back to % % and % only to %: its older history would be lost',
        bound.name, legacy, bound.unit, bound.replacement,
        coalesce(typed::text, 'nothing dated')
        USING ERRCODE = '55000';
    END IF;
  END LOOP;
END $$;

DROP TABLE IF EXISTS app.subnet_gamma;
DROP TABLE IF EXISTS app.gamma_deposits;
DROP TABLE IF EXISTS app.subnet_services;
DROP TABLE IF EXISTS app.tao_usd_oracle;
DROP TABLE IF EXISTS app.swap_balancer;
DROP TABLE IF EXISTS app.alpha_assets;

