-- Each Root basket capture's receipt (#12019), on the chain-wide sample that
-- is the capture's identity (market.chain_samples, migration 0078): what the
-- capture read beside what its transaction wrote.
--
--   basket_funds_expected     funds BetaBasketRuntimeApi.get_all_validator_baskets listed
--   basket_funds_received     market.basket_samples rows the capture wrote
--   basket_funds_priced       funds get_all_beta_pricing's pages carried a mark for
--   basket_holdings_expected  holdings the fund summaries listed
--   basket_holdings_received  market.basket_holdings_latest rows the capture wrote
--   basket_pricing_pages      get_all_beta_pricing pages followed to the end
--
-- Written in the same transaction as the samples and holdings, so a receipt
-- exists only for a capture that committed whole. NULL on a chain sample no
-- basket capture was taken at, and on every sample before this migration:
-- none of them recorded what it read, and nothing here reconstructs it.
-- Additive: the columns are nullable and the table is not rewritten.
SET LOCAL lock_timeout = '10s';
ALTER TABLE market.chain_samples
    ADD COLUMN IF NOT EXISTS basket_funds_expected integer
        CHECK (basket_funds_expected >= 0),
    ADD COLUMN IF NOT EXISTS basket_funds_received integer
        CHECK (basket_funds_received >= 0),
    ADD COLUMN IF NOT EXISTS basket_funds_priced integer
        CHECK (basket_funds_priced >= 0),
    ADD COLUMN IF NOT EXISTS basket_holdings_expected integer
        CHECK (basket_holdings_expected >= 0),
    ADD COLUMN IF NOT EXISTS basket_holdings_received integer
        CHECK (basket_holdings_received >= 0),
    ADD COLUMN IF NOT EXISTS basket_pricing_pages integer
        CHECK (basket_pricing_pages >= 0);
