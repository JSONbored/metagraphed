-- Each basket sample's target count: how many subnets the validator's
-- weight vector deployed its dividends into at the block (BasketSummary's
-- `weights`, a Vec<(NetUid, u16)>). Runtimes up to spec 448 carry that
-- vector in every fund's summary; later ones carry none, so their samples
-- hold NULL, never an invented zero. The archive walk fills it for the
-- blocks whose runtime has it, and the basket routes serve it as
-- `targets_count`, which the Root basket capture once counted.
ALTER TABLE market.basket_samples
    ADD COLUMN IF NOT EXISTS targets_count integer
        CHECK (targets_count >= 0);
