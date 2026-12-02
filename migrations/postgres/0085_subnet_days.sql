-- ADR 0029 phases 2-4: the rest of app.subnet_snapshots in typed tables,
-- beside the pool half migration 0080 moved to market.pool_days. One row a
-- subnet a UTC day, each the day's newest reading.
--
--   state.subnet_days            the chain-derived half: the subnet's
--                                validator and miner counts, its total stake
--                                (alpha-rao), MinerBurned's fraction,
--                                SubnetEmissionEnabled, SubtokenEnabled,
--                                FirstEmissionBlockNumber, and the block the
--                                emission pipeline inputs were read at
--   app.subnet_registry_days     the registry's own measurement of the
--                                subnet: completeness and its surface,
--                                endpoint, monitored and candidate counts.
--                                Registry product state, which stays in `app`
--                                with the rest of the registry until phase 7
--                                moves it
--
-- Both are copied here from app.subnet_snapshots; the snapshot sync writes
-- them from now on, with the pool half going to market.pool_days as a day's
-- unsampled row, which a pool sample of the day always replaces. The app
-- table keeps being written beside them until a later migration replaces it
-- with a view of the three, once the serving image writes these.
--
-- The copied total stake was published in whole alpha as a double, so it is
-- carried to alpha-rao by rounding; every other value is copied as it was.
SET LOCAL lock_timeout = '10s';

CREATE TABLE state.subnet_days (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    day date NOT NULL,
    observed_at timestamptz,
    validator_count integer CHECK (validator_count >= 0),
    miner_count integer CHECK (miner_count >= 0),
    total_stake bigint CHECK (total_stake >= 0),
    miner_burned_fraction double precision
        CHECK (miner_burned_fraction BETWEEN 0 AND 1),
    emission_enabled boolean,
    subtoken_enabled boolean,
    first_emission_block bigint CHECK (first_emission_block >= 0),
    pipeline_block bigint CHECK (pipeline_block >= 0),
    pipeline_block_hash text COLLATE "C"
        CHECK (pipeline_block_hash ~ '^0x[0-9a-f]{64}$'),
    PRIMARY KEY (netuid, day),
    CHECK ((pipeline_block IS NULL) = (pipeline_block_hash IS NULL))
);
CREATE INDEX subnet_days_day ON state.subnet_days (day, netuid);

CREATE TABLE app.subnet_registry_days (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    day date NOT NULL,
    captured_at timestamptz,
    completeness_score bigint,
    surface_count bigint CHECK (surface_count >= 0),
    endpoint_count bigint CHECK (endpoint_count >= 0),
    monitored_count bigint CHECK (monitored_count >= 0),
    candidate_count bigint CHECK (candidate_count >= 0),
    PRIMARY KEY (netuid, day)
);
CREATE INDEX subnet_registry_days_day ON app.subnet_registry_days (day, netuid);

INSERT INTO state.subnet_days (netuid, day, observed_at, validator_count,
    miner_count, total_stake, miner_burned_fraction, emission_enabled,
    subtoken_enabled, first_emission_block, pipeline_block, pipeline_block_hash)
SELECT
    s.netuid,
    s.snapshot_date::date,
    CASE WHEN s.captured_at > 0
        THEN to_timestamp(s.captured_at::double precision / 1000) END,
    CASE WHEN s.validator_count BETWEEN 0 AND 2147483647 THEN s.validator_count END,
    CASE WHEN s.miner_count BETWEEN 0 AND 2147483647 THEN s.miner_count END,
    CASE WHEN s.total_stake_tao >= 0 AND s.total_stake_tao < 9.2e9
        THEN round(s.total_stake_tao::numeric * 1000000000)::bigint END,
    CASE WHEN s.miner_burned_fraction BETWEEN 0 AND 1 THEN s.miner_burned_fraction END,
    s.emission_enabled,
    s.subtoken_enabled,
    CASE WHEN s.first_emission_block >= 0 THEN s.first_emission_block END,
    CASE WHEN s.pipeline_block >= 0 AND s.pipeline_block_hash ~ '^0x[0-9a-f]{64}$'
        THEN s.pipeline_block END,
    CASE WHEN s.pipeline_block >= 0 AND s.pipeline_block_hash ~ '^0x[0-9a-f]{64}$'
        THEN s.pipeline_block_hash END
FROM app.subnet_snapshots s
WHERE s.netuid BETWEEN 0 AND 65535
  AND s.snapshot_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
  AND pg_input_is_valid(s.snapshot_date, 'date');

INSERT INTO app.subnet_registry_days (netuid, day, captured_at,
    completeness_score, surface_count, endpoint_count, monitored_count,
    candidate_count)
SELECT
    s.netuid,
    s.snapshot_date::date,
    CASE WHEN s.captured_at > 0
        THEN to_timestamp(s.captured_at::double precision / 1000) END,
    s.completeness_score,
    CASE WHEN s.surface_count >= 0 THEN s.surface_count END,
    CASE WHEN s.endpoint_count >= 0 THEN s.endpoint_count END,
    CASE WHEN s.monitored_count >= 0 THEN s.monitored_count END,
    CASE WHEN s.candidate_count >= 0 THEN s.candidate_count END
FROM app.subnet_snapshots s
WHERE s.netuid BETWEEN 0 AND 65535
  AND s.snapshot_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
  AND pg_input_is_valid(s.snapshot_date, 'date');
