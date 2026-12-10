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
--   trading_frozen (BasketTradingFrozen), which no legacy capture read, so
--   they stay until an archive walk has filled their history from the chain.
--   A fund's pending_entitlement_q64_bits is the typed staker_yield;
--   targets_count, price_divisor_q64_bits, rate0_q32_bits and
--   tr_splice_q64_bits have no typed column.
--
-- A table is dropped only while its typed replacement spans its history:
-- its earliest capture, by time or by block, must not be older than the
-- typed table's earliest, and its newest not newer than the typed table's
-- newest, which the live typed lanes lead. One that holds history outside
-- that span refuses the whole file, which rolls back with nothing dropped,
-- and the bootstrap names the table and both spans. Each of these is chain
-- state an archive walk can fill into the typed table, the oracle's feeds
-- included (TaoUsdPriceFed, which the feed build reads from the chain core),
-- so a refusal waits for the walk rather than copying a legacy row the typed
-- shape cannot hold: the legacy oracle kept the accepted price and never the
-- feed itself. A legacy oracle row at a block with no typed feed refuses too.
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
  legacy_low bigint;
  legacy_high bigint;
  typed_low bigint;
  typed_high bigint;
  unmatched bigint;
BEGIN
  FOR bound IN
    SELECT * FROM (VALUES
      -- Pool samples are stamped with their block's time.
      ('subnet_gamma',
       'SELECT min(captured_at), max(captured_at) FROM app.subnet_gamma',
       'market.pool_samples', 'ms',
       'SELECT (extract(epoch FROM min(observed_at)) * 1000)::bigint, '
         || '(extract(epoch FROM max(observed_at)) * 1000)::bigint FROM market.pool_samples'),
      ('swap_balancer',
       'SELECT min(captured_at), max(captured_at) FROM app.swap_balancer',
       'market.pool_samples', 'ms',
       'SELECT (extract(epoch FROM min(observed_at)) * 1000)::bigint, '
         || '(extract(epoch FROM max(observed_at)) * 1000)::bigint FROM market.pool_samples'),
      ('alpha_assets',
       'SELECT min(captured_at), max(captured_at) FROM app.alpha_assets',
       'market.pool_samples', 'ms',
       'SELECT (extract(epoch FROM min(observed_at)) * 1000)::bigint, '
         || '(extract(epoch FROM max(observed_at)) * 1000)::bigint FROM market.pool_samples'),
      -- A state range starts at a block: dated by the chain core's block, or
      -- by the pool samples the same capture wrote at it. Its newest is the
      -- family's watermark, the last capture that read it whole, since a
      -- range that never changed keeps its first block.
      ('gamma_deposits',
       'SELECT min(captured_at), max(captured_at) FROM app.gamma_deposits',
       'state.gamma_deposits', 'ms',
       'SELECT (extract(epoch FROM coalesce(b.produced_at, p.observed_at)) * 1000)::bigint, '
         || '(SELECT (extract(epoch FROM observed_at) * 1000)::bigint FROM state.observations '
         || 'WHERE family = ''gamma_deposits'') '
         || 'FROM (SELECT min(valid_from) AS block FROM state.gamma_deposits) s '
         || 'LEFT JOIN chain.blocks b ON b.network_id = ''finney'' AND b.block_number = s.block '
         || 'LEFT JOIN LATERAL (SELECT min(observed_at) AS observed_at FROM market.pool_samples '
         || 'WHERE block_number = s.block) p ON true'),
      ('subnet_services',
       'SELECT min(captured_at), max(captured_at) FROM app.subnet_services',
       'state.subnet_services', 'ms',
       'SELECT (extract(epoch FROM coalesce(b.produced_at, p.observed_at)) * 1000)::bigint, '
         || '(SELECT (extract(epoch FROM observed_at) * 1000)::bigint FROM state.observations '
         || 'WHERE family = ''subnet_services'') '
         || 'FROM (SELECT min(valid_from) AS block FROM state.subnet_services) s '
         || 'LEFT JOIN chain.blocks b ON b.network_id = ''finney'' AND b.block_number = s.block '
         || 'LEFT JOIN LATERAL (SELECT min(observed_at) AS observed_at FROM market.pool_samples '
         || 'WHERE block_number = s.block) p ON true'),
      -- Both oracle tables are keyed by the block a price was fed at.
      ('tao_usd_oracle',
       'SELECT min(block_number), max(block_number) FROM app.tao_usd_oracle',
       'market.tao_usd_feeds', 'block',
       'SELECT min(fed_at), max(fed_at) FROM market.tao_usd_feeds')
    ) AS t(name, legacy_sql, replacement, unit, typed_sql)
  LOOP
    IF to_regclass(format('app.%I', bound.name)) IS NULL THEN
      CONTINUE;
    END IF;
    EXECUTE bound.legacy_sql INTO legacy_low, legacy_high;
    IF legacy_low IS NULL THEN
      CONTINUE;
    END IF;
    EXECUTE bound.typed_sql INTO typed_low, typed_high;
    IF typed_low IS NULL OR typed_high IS NULL
       OR legacy_low < typed_low OR legacy_high > typed_high THEN
      RAISE EXCEPTION 'app.% spans % to % % and % only %: history outside it would be lost',
        bound.name, legacy_low, legacy_high, bound.unit, bound.replacement,
        CASE WHEN typed_low IS NULL OR typed_high IS NULL THEN 'nothing dated'
          ELSE typed_low || ' to ' || typed_high END
        USING ERRCODE = '55000';
    END IF;
  END LOOP;

  -- The oracle's price copy needs the typed feed at every fed block: a legacy
  -- row with none would leave its accepted price nowhere.
  IF to_regclass('app.tao_usd_oracle') IS NOT NULL THEN
    SELECT count(*) INTO unmatched FROM app.tao_usd_oracle o
     WHERE NOT EXISTS (SELECT 1 FROM market.tao_usd_feeds f WHERE f.fed_at = o.block_number);
    IF unmatched > 0 THEN
      RAISE EXCEPTION 'app.tao_usd_oracle holds % fed block(s) with no market.tao_usd_feeds row: their accepted prices would be lost',
        unmatched
        USING ERRCODE = '55000';
    END IF;
  END IF;
END $$;

DROP TABLE IF EXISTS app.subnet_gamma;
DROP TABLE IF EXISTS app.gamma_deposits;
DROP TABLE IF EXISTS app.subnet_services;
DROP TABLE IF EXISTS app.tao_usd_oracle;
DROP TABLE IF EXISTS app.swap_balancer;
DROP TABLE IF EXISTS app.alpha_assets;

