-- ADR 0029 phase 4, the last step of the TAO/USD index's move to its typed
-- series: app.tao_usd_index becomes a view of market.tao_usd (migration
-- 0074), under the same name and with the same columns and types, so every
-- reader that still asks the app schema for it answers as it did.
--
-- Prices and the ETH/USD rate are published as double precision from their
-- numeric, the stamp in epoch milliseconds from its timestamp, the pools as
-- JSON text from their jsonb. One row per Ethereum block: the old table's key
-- was the block and the stamp, and a block it held twice is published once.
--
-- Apply only once the serving image skips the old table's write when the name
-- is a view and exports the family from market.tao_usd. An older image fails
-- both against the view.
SET LOCAL lock_timeout = '10s';

LOCK TABLE app.tao_usd_index, market.tao_usd IN SHARE ROW EXCLUSIVE MODE;

-- An image older than the typed write kept writing only the old table after
-- 0079 copied it. Anything only the old table holds is copied the way 0079
-- copied it; a block the typed series already holds keeps its reading.
INSERT INTO market.tao_usd (eth_block, observed_at, usd_per_tao, price_basis,
    eth_usd, pool_count, pools)
SELECT
    i.block_number,
    to_timestamp(i.observed_at::double precision / 1000),
    i.usd_per_tao::numeric,
    i.price_basis,
    CASE WHEN i.eth_usd > 0 AND i.eth_usd < 'Infinity'::double precision
        THEN i.eth_usd::numeric END,
    i.pool_count,
    CASE WHEN pg_input_is_valid(i.pools, 'jsonb')
        THEN CASE WHEN jsonb_typeof(i.pools::jsonb) = 'array'
            THEN i.pools::jsonb ELSE '[]'::jsonb END
        ELSE '[]'::jsonb END
FROM app.tao_usd_index i
WHERE i.block_number >= 0
  AND i.pool_count <= 32767
  AND (i.usd_per_tao IS NULL
       OR (i.usd_per_tao > 0 AND i.usd_per_tao < 'Infinity'::double precision))
ORDER BY i.block_number, i.observed_at
ON CONFLICT (eth_block) DO NOTHING;

-- The old table's revision trigger and its index go with it.
DROP TABLE app.tao_usd_index;

-- security_invoker: a reader needs its own SELECT on market.tao_usd, which
-- the serving role holds, rather than the app owner's.
CREATE VIEW app.tao_usd_index WITH (security_invoker = true) AS
SELECT
    eth_block AS block_number,
    (extract(epoch FROM observed_at - timestamptz 'epoch') * 1000)::bigint
        AS observed_at,
    usd_per_tao::double precision AS usd_per_tao,
    price_basis::text AS price_basis,
    eth_usd::double precision AS eth_usd,
    pool_count::bigint AS pool_count,
    pools::text AS pools
FROM market.tao_usd;

-- The export's revision owner moves to the table the view reads: any write
-- to it bumps the family.
CREATE TRIGGER native_export_revision
    BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON market.tao_usd
    FOR EACH STATEMENT EXECUTE FUNCTION app.native_export_bump('tao_usd_index');

-- What the family publishes changed (one row a block, values from their
-- typed columns), so it moves to a new revision.
UPDATE app.native_export_revisions SET revision = revision + 1
WHERE family = 'tao_usd_index';
