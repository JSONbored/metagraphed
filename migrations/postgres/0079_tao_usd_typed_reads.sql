-- ADR 0029 phase 4: the TAO/USD index's readers move from app.tao_usd_index
-- to market.tao_usd (migration 0074).
--
-- 1. Every reading the app table holds is copied into market.tao_usd, so the
--    typed series is at least as long as the series it replaces from this
--    migration on; the index tick has written both since 0074, so nothing
--    after it is missing. A row the typed constraints refuse (a non-positive
--    or non-finite price, pools that are not a JSON array) is copied with what
--    the constraint admits, or not at all for a price, which no reader could
--    have served either.
-- 2. market.tao_usd_index is the series in the row shape every reader already
--    queries (Ethereum block, epoch milliseconds, double-precision prices,
--    pools as JSON text), so the readers' statements are unchanged and only
--    the store they are sent to moves.
-- 3. The view's observed_at is an expression over the timestamp, so it gets an
--    index on exactly that expression: the series reads (`observed_at >= ?`,
--    newest first) stay index scans rather than walking the whole series.
--
-- app.tao_usd_index and its writer leave in a later migration, once the
-- serving image reads the typed series.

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

CREATE INDEX tao_usd_observed_ms ON market.tao_usd
    (((extract(epoch FROM observed_at - timestamptz 'epoch') * 1000)::bigint) DESC);

CREATE VIEW market.tao_usd_index AS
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
