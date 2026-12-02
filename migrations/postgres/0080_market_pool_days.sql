-- ADR 0029 phase 4: the pool and price half of app.subnet_snapshots as a
-- typed daily series, market.pool_days -- one row a subnet a UTC day, the
-- day's newest pool sample.
--
--   alpha_price          SubnetMovingPrice, TAO per alpha (the published
--                        alpha_price_tao)
--   emission_share       the subnet's moving price over the sum of every
--                        sampled subnet's at the same block, a priced root
--                        included (the published emission_share)
--   tao_in, alpha_in,    SubnetTAO, SubnetAlphaIn, SubnetAlphaOut, in rao and
--   alpha_out            alpha-rao
--   volume               SubnetVolume, rao
--   tao_in_emission,     SubnetTaoInEmission, SubnetExcessTao,
--   excess_tao,          SubnetAlphaInEmission and SubnetAlphaOutEmission
--   alpha_in_emission,
--   alpha_out_emission
--
-- The pool sample write keeps it: each block's samples replace a day's row
-- when theirs is the newer block, so the capture's quarter-hourly samples
-- leave the day's last and the archive walk's hourly samples fill past days.
--
-- Before the samples, the day's values are app.subnet_snapshots', copied
-- here: those rows were published in whole TAO and alpha as doubles, so they
-- are carried to rao by rounding, and their block_number is the pinned read
-- behind them (pipeline_block) or NULL where none was recorded. A sample of a
-- day always replaces a copied row, since the chain's own value is exact.
SET LOCAL lock_timeout = '10s';

CREATE TABLE market.pool_days (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    day date NOT NULL,
    block_number bigint CHECK (block_number >= 0),
    sampled boolean NOT NULL,
    observed_at timestamptz NOT NULL,
    alpha_price double precision
        CHECK (alpha_price >= 0 AND alpha_price < 'Infinity'::double precision),
    emission_share double precision CHECK (emission_share BETWEEN 0 AND 1),
    tao_in bigint CHECK (tao_in >= 0),
    alpha_in bigint CHECK (alpha_in >= 0),
    alpha_out bigint CHECK (alpha_out >= 0),
    volume numeric(39, 0) CHECK (volume >= 0),
    tao_in_emission bigint CHECK (tao_in_emission >= 0),
    excess_tao bigint CHECK (excess_tao >= 0),
    alpha_in_emission bigint CHECK (alpha_in_emission >= 0),
    alpha_out_emission bigint CHECK (alpha_out_emission >= 0),
    PRIMARY KEY (netuid, day),
    CHECK (NOT sampled OR block_number IS NOT NULL)
);
CREATE INDEX pool_days_day ON market.pool_days (day, netuid);

-- A whole-unit double as atomic units, or NULL where it cannot be one.
CREATE FUNCTION market.atomic_or_null(value double precision) RETURNS bigint
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog AS $$
    SELECT CASE WHEN value >= 0 AND value < 9.2e9
        THEN round(value::numeric * 1000000000)::bigint END
$$;

INSERT INTO market.pool_days (netuid, day, block_number, sampled, observed_at,
    alpha_price, emission_share, tao_in, alpha_in, alpha_out, volume,
    tao_in_emission, excess_tao, alpha_in_emission, alpha_out_emission)
SELECT
    s.netuid,
    s.snapshot_date::date,
    CASE WHEN s.pipeline_block >= 0 THEN s.pipeline_block END,
    false,
    CASE WHEN s.captured_at > 0
        THEN to_timestamp(s.captured_at::double precision / 1000)
        ELSE s.snapshot_date::date::timestamp AT TIME ZONE 'UTC' END,
    CASE WHEN s.alpha_price_tao >= 0
        AND s.alpha_price_tao < 'Infinity'::double precision
        THEN s.alpha_price_tao END,
    CASE WHEN s.emission_share BETWEEN 0 AND 1 THEN s.emission_share END,
    market.atomic_or_null(s.tao_in_pool_tao),
    market.atomic_or_null(s.alpha_in_pool),
    market.atomic_or_null(s.alpha_out_pool),
    market.atomic_or_null(s.subnet_volume_tao),
    market.atomic_or_null(s.tao_in_emission_tao),
    market.atomic_or_null(s.excess_tao),
    market.atomic_or_null(s.alpha_in_emission),
    market.atomic_or_null(s.alpha_out_emission)
FROM app.subnet_snapshots s
WHERE s.netuid BETWEEN 0 AND 65535
  AND s.snapshot_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
  AND num_nonnulls(s.alpha_price_tao, s.emission_share, s.tao_in_pool_tao,
      s.alpha_in_pool, s.alpha_out_pool, s.subnet_volume_tao,
      s.tao_in_emission_tao, s.excess_tao, s.alpha_in_emission,
      s.alpha_out_emission) > 0;

DROP FUNCTION market.atomic_or_null(double precision);

-- The days the samples already held before this migration.
INSERT INTO market.pool_days (netuid, day, block_number, sampled, observed_at,
    alpha_price, emission_share, tao_in, alpha_in, alpha_out, volume,
    tao_in_emission, excess_tao, alpha_in_emission, alpha_out_emission)
SELECT DISTINCT ON (p.netuid, (p.observed_at AT TIME ZONE 'UTC')::date)
    p.netuid, (p.observed_at AT TIME ZONE 'UTC')::date, p.block_number, true,
    p.observed_at,
    p.moving_price::double precision,
    CASE WHEN t.total > 0 AND p.moving_price >= 0
        THEN (p.moving_price / t.total)::double precision END,
    p.tao_in, p.alpha_in, p.alpha_out, p.volume, p.tao_in_emission,
    p.excess_tao, p.alpha_in_emission, p.alpha_out_emission
FROM market.pool_samples p
JOIN (SELECT block_number, sum(moving_price) FILTER (WHERE moving_price >= 0) AS total
      FROM market.pool_samples GROUP BY block_number) t USING (block_number)
WHERE p.moving_price IS NULL OR p.moving_price >= 0
ORDER BY p.netuid, (p.observed_at AT TIME ZONE 'UTC')::date, p.block_number DESC
ON CONFLICT (netuid, day) DO UPDATE SET
    block_number = EXCLUDED.block_number, sampled = true,
    observed_at = EXCLUDED.observed_at, alpha_price = EXCLUDED.alpha_price,
    emission_share = EXCLUDED.emission_share, tao_in = EXCLUDED.tao_in,
    alpha_in = EXCLUDED.alpha_in, alpha_out = EXCLUDED.alpha_out,
    volume = EXCLUDED.volume, tao_in_emission = EXCLUDED.tao_in_emission,
    excess_tao = EXCLUDED.excess_tao,
    alpha_in_emission = EXCLUDED.alpha_in_emission,
    alpha_out_emission = EXCLUDED.alpha_out_emission;
