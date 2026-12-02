-- ADR 0029 phases 2-4, the last step of the daily subnet snapshot's move to
-- typed tables: app.subnet_snapshots becomes a view of them, under the same
-- name and with the same columns and types, so every reader answers as it
-- did. One row per day the registry measured a subnet:
--
--   app.subnet_registry_days    completeness and the surface counts (0082)
--   state.subnet_days           counts, stake, flags, the pipeline block (0082)
--   market.pool_days            the pool and emission half (0080)
--
-- Stake and pool amounts are published in whole units as before, from their
-- rao; a value copied from the old table may differ from it below one rao. A
-- day with a pool sample publishes the sample's reading, which replaced the
-- sync's own (0080).
--
-- Apply only once the serving image skips the old table's write and exports
-- the family from these three tables. An older image fails both against the
-- view.
SET LOCAL lock_timeout = '10s';

LOCK TABLE app.subnet_snapshots, app.subnet_registry_days, state.subnet_days,
    market.pool_days IN SHARE ROW EXCLUSIVE MODE;

-- An image older than the typed write kept writing only the old table after
-- 0080 and 0082 copied it. Each half takes the old table's reading of a day
-- where it holds none or an older one; a pool sample is never replaced.
CREATE FUNCTION app.subnet_snapshot_atomic(value double precision) RETURNS bigint
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog AS $$
    SELECT CASE WHEN value >= 0 AND value < 9.2e9
        THEN round(value::numeric * 1000000000)::bigint END
$$;

CREATE TEMPORARY TABLE subnet_snapshot_catch_up ON COMMIT DROP AS
SELECT s.*, s.snapshot_date::date AS day,
    CASE WHEN s.captured_at > 0
        THEN to_timestamp(s.captured_at::double precision / 1000) END AS observed_at,
    CASE WHEN s.pipeline_block >= 0 AND s.pipeline_block_hash ~ '^0x[0-9a-f]{64}$'
        THEN true ELSE false END AS pipeline_valid
FROM app.subnet_snapshots s
WHERE s.netuid BETWEEN 0 AND 65535
  AND s.snapshot_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
  AND pg_input_is_valid(s.snapshot_date, 'date');

INSERT INTO app.subnet_registry_days AS r (netuid, day, captured_at,
    completeness_score, surface_count, endpoint_count, monitored_count,
    candidate_count)
SELECT netuid, day, observed_at, completeness_score,
    CASE WHEN surface_count >= 0 THEN surface_count END,
    CASE WHEN endpoint_count >= 0 THEN endpoint_count END,
    CASE WHEN monitored_count >= 0 THEN monitored_count END,
    CASE WHEN candidate_count >= 0 THEN candidate_count END
FROM subnet_snapshot_catch_up
ON CONFLICT (netuid, day) DO UPDATE SET
    captured_at = EXCLUDED.captured_at,
    completeness_score = EXCLUDED.completeness_score,
    surface_count = EXCLUDED.surface_count,
    endpoint_count = EXCLUDED.endpoint_count,
    monitored_count = EXCLUDED.monitored_count,
    candidate_count = EXCLUDED.candidate_count
WHERE EXCLUDED.captured_at > r.captured_at
   OR (r.captured_at IS NULL AND EXCLUDED.captured_at IS NOT NULL);

INSERT INTO state.subnet_days AS d (netuid, day, observed_at, validator_count,
    miner_count, total_stake, miner_burned_fraction, emission_enabled,
    subtoken_enabled, first_emission_block, pipeline_block, pipeline_block_hash)
SELECT netuid, day, observed_at,
    CASE WHEN validator_count BETWEEN 0 AND 2147483647 THEN validator_count END,
    CASE WHEN miner_count BETWEEN 0 AND 2147483647 THEN miner_count END,
    app.subnet_snapshot_atomic(total_stake_tao),
    CASE WHEN miner_burned_fraction BETWEEN 0 AND 1 THEN miner_burned_fraction END,
    emission_enabled,
    subtoken_enabled,
    CASE WHEN first_emission_block >= 0 THEN first_emission_block END,
    CASE WHEN pipeline_valid THEN pipeline_block END,
    CASE WHEN pipeline_valid THEN pipeline_block_hash END
FROM subnet_snapshot_catch_up
ON CONFLICT (netuid, day) DO UPDATE SET
    observed_at = EXCLUDED.observed_at,
    validator_count = EXCLUDED.validator_count,
    miner_count = EXCLUDED.miner_count,
    total_stake = EXCLUDED.total_stake,
    miner_burned_fraction = EXCLUDED.miner_burned_fraction,
    emission_enabled = EXCLUDED.emission_enabled,
    subtoken_enabled = EXCLUDED.subtoken_enabled,
    first_emission_block = EXCLUDED.first_emission_block,
    pipeline_block = EXCLUDED.pipeline_block,
    pipeline_block_hash = EXCLUDED.pipeline_block_hash
WHERE EXCLUDED.observed_at > d.observed_at
   OR (d.observed_at IS NULL AND EXCLUDED.observed_at IS NOT NULL);

INSERT INTO market.pool_days AS p (netuid, day, block_number, sampled,
    observed_at, alpha_price, emission_share, tao_in, alpha_in, alpha_out,
    volume, tao_in_emission, excess_tao, alpha_in_emission, alpha_out_emission)
SELECT netuid, day,
    CASE WHEN pipeline_block >= 0 THEN pipeline_block END,
    false,
    coalesce(observed_at, day::timestamp AT TIME ZONE 'UTC'),
    CASE WHEN alpha_price_tao >= 0
        AND alpha_price_tao < 'Infinity'::double precision
        THEN alpha_price_tao END,
    CASE WHEN emission_share BETWEEN 0 AND 1 THEN emission_share END,
    app.subnet_snapshot_atomic(tao_in_pool_tao),
    app.subnet_snapshot_atomic(alpha_in_pool),
    app.subnet_snapshot_atomic(alpha_out_pool),
    app.subnet_snapshot_atomic(subnet_volume_tao),
    app.subnet_snapshot_atomic(tao_in_emission_tao),
    app.subnet_snapshot_atomic(excess_tao),
    app.subnet_snapshot_atomic(alpha_in_emission),
    app.subnet_snapshot_atomic(alpha_out_emission)
FROM subnet_snapshot_catch_up
WHERE num_nonnulls(alpha_price_tao, emission_share, tao_in_pool_tao,
    alpha_in_pool, alpha_out_pool, subnet_volume_tao, tao_in_emission_tao,
    excess_tao, alpha_in_emission, alpha_out_emission) > 0
ON CONFLICT (netuid, day) DO UPDATE SET
    block_number = EXCLUDED.block_number,
    observed_at = EXCLUDED.observed_at,
    alpha_price = EXCLUDED.alpha_price,
    emission_share = EXCLUDED.emission_share,
    tao_in = EXCLUDED.tao_in,
    alpha_in = EXCLUDED.alpha_in,
    alpha_out = EXCLUDED.alpha_out,
    volume = EXCLUDED.volume,
    tao_in_emission = EXCLUDED.tao_in_emission,
    excess_tao = EXCLUDED.excess_tao,
    alpha_in_emission = EXCLUDED.alpha_in_emission,
    alpha_out_emission = EXCLUDED.alpha_out_emission
WHERE NOT p.sampled AND EXCLUDED.observed_at > p.observed_at;

DROP FUNCTION app.subnet_snapshot_atomic(double precision);

-- The old table's revision triggers go with it.
DROP TABLE app.subnet_snapshots;

-- security_invoker: a reader needs its own SELECT on each typed table, which
-- the serving role holds, rather than the app owner's on state and market.
CREATE VIEW app.subnet_snapshots WITH (security_invoker = true) AS
SELECT
    r.netuid::bigint AS netuid,
    to_char(r.day, 'YYYY-MM-DD') COLLATE "C" AS snapshot_date,
    r.completeness_score,
    r.surface_count,
    r.endpoint_count,
    r.monitored_count,
    r.candidate_count,
    round(extract(epoch FROM r.captured_at) * 1000)::bigint AS captured_at,
    s.validator_count::bigint AS validator_count,
    s.miner_count::bigint AS miner_count,
    s.total_stake::double precision / 1e9::double precision AS total_stake_tao,
    p.alpha_price AS alpha_price_tao,
    p.emission_share,
    p.tao_in::double precision / 1e9::double precision AS tao_in_pool_tao,
    p.alpha_in::double precision / 1e9::double precision AS alpha_in_pool,
    p.alpha_out::double precision / 1e9::double precision AS alpha_out_pool,
    p.volume::double precision / 1e9::double precision AS subnet_volume_tao,
    p.tao_in_emission::double precision / 1e9::double precision
        AS tao_in_emission_tao,
    p.excess_tao::double precision / 1e9::double precision AS excess_tao,
    p.alpha_in_emission::double precision / 1e9::double precision
        AS alpha_in_emission,
    p.alpha_out_emission::double precision / 1e9::double precision
        AS alpha_out_emission,
    s.miner_burned_fraction,
    s.emission_enabled,
    s.subtoken_enabled,
    s.first_emission_block,
    s.pipeline_block,
    s.pipeline_block_hash::text AS pipeline_block_hash
FROM app.subnet_registry_days r
LEFT JOIN state.subnet_days s ON s.netuid = r.netuid AND s.day = r.day
LEFT JOIN market.pool_days p ON p.netuid = r.netuid AND p.day = r.day;

-- The export's revision owner moves to the tables the view reads: any write
-- to one bumps the family, and a closed day's write bumps that day.
CREATE TRIGGER native_export_revision
    BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON app.subnet_registry_days
    FOR EACH STATEMENT EXECUTE FUNCTION app.native_export_bump('subnet_snapshots');
CREATE TRIGGER native_export_closed_day
    AFTER INSERT OR UPDATE OR DELETE ON app.subnet_registry_days
    FOR EACH ROW EXECUTE FUNCTION app.native_export_day_bump('subnet_snapshots', 'day');
CREATE TRIGGER native_export_revision
    BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON state.subnet_days
    FOR EACH STATEMENT EXECUTE FUNCTION app.native_export_bump('subnet_snapshots');
CREATE TRIGGER native_export_closed_day
    AFTER INSERT OR UPDATE OR DELETE ON state.subnet_days
    FOR EACH ROW EXECUTE FUNCTION app.native_export_day_bump('subnet_snapshots', 'day');
CREATE TRIGGER native_export_revision
    BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON market.pool_days
    FOR EACH STATEMENT EXECUTE FUNCTION app.native_export_bump('subnet_snapshots');
CREATE TRIGGER native_export_closed_day
    AFTER INSERT OR UPDATE OR DELETE ON market.pool_days
    FOR EACH ROW EXECUTE FUNCTION app.native_export_day_bump('subnet_snapshots', 'day');

-- What the family publishes changed under every day (sampled pool readings,
-- whole units from rao), so the family and each closed day it publishes move
-- to a new revision.
UPDATE app.native_export_revisions SET revision = revision + 1
WHERE family = 'subnet_snapshots';
INSERT INTO app.native_export_revisions (family, revision)
SELECT 'subnet_snapshots/' || to_char(r.day, 'YYYY-MM-DD'), f.revision
FROM (SELECT DISTINCT day FROM app.subnet_registry_days) r
CROSS JOIN app.native_export_revisions f
WHERE f.family = 'subnet_snapshots'
  AND r.day < (statement_timestamp() AT TIME ZONE 'UTC')::date
ON CONFLICT (family) DO UPDATE SET revision = EXCLUDED.revision;
