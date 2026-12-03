-- The per-subnet basket read (/api/v1/subnets/{netuid}/baskets, #12021):
-- market.basket_holdings_latest is keyed (hotkey, netuid), so one subnet's
-- funds, ordered as the route serves them (largest spot value first, hotkey
-- as the tie-break), scanned the whole table per request. This index answers
-- that read and its ordering from the index alone, and the block_number one
-- answers the capture's max(block_number) without a scan. Additive and
-- idempotent; the table is replaced whole per capture and stays small, so a
-- plain build holds its lock briefly.
SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS basket_holdings_latest_netuid
    ON market.basket_holdings_latest (netuid, spot_tao DESC, hotkey);
CREATE INDEX IF NOT EXISTS basket_holdings_latest_block
    ON market.basket_holdings_latest (block_number);
