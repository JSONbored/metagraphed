-- Five-minute candles (the 5m and 15m widths of /subnets/{netuid}/ohlc).
--
-- market.candles holds one subnet's trades a UTC hour, so a width under an
-- hour cannot be rolled up from it. This table holds the same trades a five
-- minutes, built in the database from the same chain core rows by the same
-- market lane, and its 15-minute candles are rollups of whole five-minute
-- ones, exact as the hourly rollups are.
--
-- It keeps a recent window only (the build drops what falls below it), since
-- a five-minute candle's use is the recent chart: at the busiest subnet's
-- trade rate a year of them would be twelve times the hourly table for a
-- chart nobody draws at that width. Its own coverage row (family candles_5m)
-- says which five-minute buckets it holds whole; a reader states its
-- completeness from that row, never from max(bucket).

CREATE TABLE market.candles_5m (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    bucket timestamptz NOT NULL
        CHECK (extract(epoch FROM bucket)::numeric % 300 = 0),
    first_block bigint NOT NULL CHECK (first_block >= 0),
    last_block bigint NOT NULL CHECK (last_block >= first_block),
    open numeric NOT NULL CHECK (open >= 0),
    high numeric NOT NULL,
    low numeric NOT NULL CHECK (low >= 0),
    close numeric NOT NULL,
    CHECK (low <= open AND open <= high AND low <= close AND close <= high),
    buy_tao bigint NOT NULL CHECK (buy_tao >= 0),
    buy_alpha bigint NOT NULL CHECK (buy_alpha >= 0),
    sell_tao bigint NOT NULL CHECK (sell_tao >= 0),
    sell_alpha bigint NOT NULL CHECK (sell_alpha >= 0),
    buys integer NOT NULL CHECK (buys >= 0),
    sells integer NOT NULL CHECK (sells >= 0),
    CHECK (buys + sells > 0),
    PRIMARY KEY (netuid, bucket)
);
-- The build's per-slice replace and its retention both select by bucket.
CREATE INDEX candles_5m_bucket ON market.candles_5m (bucket);

ALTER TABLE market.coverage DROP CONSTRAINT coverage_family_check;
ALTER TABLE market.coverage ADD CONSTRAINT coverage_family_check
    CHECK (family IN ('candles', 'candles_5m', 'tao_usd_feeds'));
