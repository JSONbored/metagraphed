-- The rest of each subnet's economics, chain-wide economics, validator beta
-- baskets and mechanism weight delegates (ADR 0029 phase 4, runtime spec
-- 497), so every storage item of the phase's pallets has a typed home. Every
-- column is the runtime's own value read at the capture's finalized block;
-- NULL is a value that did not read whole, or an OptionQuery the chain holds
-- no value for, never a default made up here.

-- The subnet storage 0071 did not sample yet (pallets/subtensor/src/lib.rs):
--
--   volume                     SubnetVolume: TAO bought and sold since the
--                              subnet started, in rao (a u128)
--   tao_in_emission,           SubnetTaoInEmission, SubnetAlphaInEmission and
--   alpha_in_emission,         SubnetAlphaOutEmission: this block's injection
--   alpha_out_emission         into the pool and to the subnet, in rao
--   excess_tao                 SubnetExcessTao: TAO the chain bought alpha with
--   root_sell_tao              SubnetRootSellTao: TAO from root dividend sales
--   protocol_alpha             SubnetProtocolAlpha: protocol-owned alpha
--   tao_flow, protocol_flow    SubnetTaoFlow and SubnetProtocolFlow (i64 rao)
--   ema_tao_flow(_block),      SubnetEmaTaoFlow and SubnetEmaProtocolFlow:
--   ema_protocol_flow(_block)  (the block, an I64F64), exact
--   pending_server_emission,   PendingServerEmission, PendingValidatorEmission,
--   pending_validator_emission PendingRootAlphaDivs and PendingOwnerCut: alpha
--   pending_root_alpha_divs,   accrued for the next epoch
--   pending_owner_cut
--   owner_cut_accrued          SubnetOwnerCutAccrued: alpha accrued to the owner
--                              slot since the subnet registered
--   miner_burned               MinerBurned (a U96F32), exact
--   root_prop                  RootProp (a U96F32), exact
--   fast_moving_price          SubnetFastMovingPrice (a U64F64), exact
--   locked                     SubnetLocked: TAO locked at registration
--   recycled_for_registration  RAORecycledForRegistration
--   balancer_quote             Swap.SwapBalancer's quote weight, in parts of
--                              10^18 (a Perquintill)
--   scrap_alpha                Swap.ScrapReservoirAlpha
SET LOCAL lock_timeout = '10s';
ALTER TABLE market.pool_samples
    ADD COLUMN volume numeric(39, 0)
        CHECK (volume BETWEEN 0 AND 340282366920938463463374607431768211455),
    ADD COLUMN tao_in_emission bigint CHECK (tao_in_emission >= 0),
    ADD COLUMN alpha_in_emission bigint CHECK (alpha_in_emission >= 0),
    ADD COLUMN alpha_out_emission bigint CHECK (alpha_out_emission >= 0),
    ADD COLUMN excess_tao bigint CHECK (excess_tao >= 0),
    ADD COLUMN root_sell_tao bigint CHECK (root_sell_tao >= 0),
    ADD COLUMN protocol_alpha bigint CHECK (protocol_alpha >= 0),
    ADD COLUMN tao_flow bigint,
    ADD COLUMN protocol_flow bigint,
    ADD COLUMN ema_tao_flow numeric,
    ADD COLUMN ema_tao_flow_block bigint CHECK (ema_tao_flow_block >= 0),
    ADD COLUMN ema_protocol_flow numeric,
    ADD COLUMN ema_protocol_flow_block bigint CHECK (ema_protocol_flow_block >= 0),
    ADD COLUMN pending_server_emission bigint CHECK (pending_server_emission >= 0),
    ADD COLUMN pending_validator_emission bigint
        CHECK (pending_validator_emission >= 0),
    ADD COLUMN pending_root_alpha_divs bigint CHECK (pending_root_alpha_divs >= 0),
    ADD COLUMN pending_owner_cut bigint CHECK (pending_owner_cut >= 0),
    ADD COLUMN owner_cut_accrued bigint CHECK (owner_cut_accrued >= 0),
    ADD COLUMN miner_burned numeric CHECK (miner_burned >= 0),
    ADD COLUMN root_prop numeric CHECK (root_prop >= 0),
    ADD COLUMN fast_moving_price numeric CHECK (fast_moving_price >= 0),
    ADD COLUMN locked bigint CHECK (locked >= 0),
    ADD COLUMN recycled_for_registration bigint
        CHECK (recycled_for_registration >= 0),
    ADD COLUMN balancer_quote bigint
        CHECK (balancer_quote BETWEEN 0 AND 1000000000000000000),
    ADD COLUMN scrap_alpha bigint CHECK (scrap_alpha >= 0);

-- The chain's economics at the same block, with the block's hash and runtime
-- spec, which date every sample of the capture: TotalIssuance and TotalStake (rao),
-- BlockEmission (rao a block), TaoWeight (u64 parts of u64::MAX), the
-- SubnetMovingAlpha EMA factor (an I96F32), and beta baskets' chain-wide
-- marks from BetaBasketRuntimeApi: the root basket's total NAV (rao) and the
-- bag and stake index levels (U64F64), with BasketTradingEnabled.
CREATE TABLE market.chain_samples (
    block_number bigint PRIMARY KEY CHECK (block_number >= 0),
    block_hash bytea NOT NULL CHECK (octet_length(block_hash) = 32),
    spec_version integer CHECK (spec_version >= 0),
    observed_at timestamptz NOT NULL,
    total_issuance bigint CHECK (total_issuance >= 0),
    total_stake bigint CHECK (total_stake >= 0),
    block_emission bigint CHECK (block_emission >= 0),
    tao_weight numeric(20, 0) CHECK (tao_weight BETWEEN 0 AND 18446744073709551615),
    moving_alpha numeric,
    root_basket_nav bigint CHECK (root_basket_nav >= 0),
    bag_index numeric CHECK (bag_index >= 0),
    stake_index numeric CHECK (stake_index >= 0),
    basket_trading_enabled boolean
);

-- Each validator's beta basket at a capture block, from
-- BetaBasketRuntimeApi.get_all_validator_baskets and get_all_beta_pricing:
-- the fund's realizable and spot NAV, shares, lifetime deposits and
-- redemptions (rao), its standardized pricing (U64F64 marks, exact),
-- baseline block and provisional flag, and whether BasketTradingFrozen holds
-- it. Hourly: a basket's value moves with every pool, so it is sampled,
-- never kept as a range.
CREATE TABLE market.basket_samples (
    hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
    block_number bigint NOT NULL CHECK (block_number >= 0),
    observed_at timestamptz NOT NULL,
    nav_tao bigint NOT NULL CHECK (nav_tao >= 0),
    spot_nav_tao bigint NOT NULL CHECK (spot_nav_tao >= 0),
    shares numeric(20, 0) NOT NULL CHECK (shares BETWEEN 0 AND 18446744073709551615),
    deposited_tao bigint NOT NULL CHECK (deposited_tao >= 0),
    redeemed_tao bigint NOT NULL CHECK (redeemed_tao >= 0),
    holdings_count integer NOT NULL CHECK (holdings_count >= 0),
    spot_price numeric,
    display_price numeric,
    stake_price numeric,
    staker_yield numeric,
    staker_twr numeric,
    display_shares numeric,
    first_block bigint CHECK (first_block >= 0),
    provisional boolean,
    trading_frozen boolean NOT NULL,
    PRIMARY KEY (hotkey, block_number)
);
CREATE INDEX basket_samples_block ON market.basket_samples (block_number);

-- Each basket's holdings, as validity ranges on the capture's blocks: the
-- alpha a validator's fund holds on each subnet (netuid 0 is its TAO slot).
-- The holdings change only when the fund trades, deposits or pays a claim;
-- their value at any block is the alpha at that block's pool price.
CREATE TABLE state.basket_holdings (
    hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    alpha bigint NOT NULL CHECK (alpha >= 0),
    PRIMARY KEY (hotkey, netuid, valid_from)
);
CREATE UNIQUE INDEX basket_holdings_current
    ON state.basket_holdings (hotkey, netuid) WHERE valid_to IS NULL;

-- Each basket holding's value at the newest capture: its alpha, the TAO it is
-- worth at the pool's spot price, and what a redemption would realize now
-- (both rao, BetaBasketRuntimeApi's own). Replaced whole by each capture: the
-- values move with every pool, and their history is the holdings' ranges at
-- the pool samples' prices.
CREATE TABLE market.basket_holdings_latest (
    hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    block_number bigint NOT NULL CHECK (block_number >= 0),
    alpha bigint NOT NULL CHECK (alpha >= 0),
    spot_tao bigint NOT NULL CHECK (spot_tao >= 0),
    realizable_tao bigint NOT NULL CHECK (realizable_tao >= 0),
    PRIMARY KEY (hotkey, netuid)
);

-- MechWeightDelegate: the account a validator authorized to submit its
-- weights on one mechanism. The key is the mechanism's storage index
-- (netuid + mechanism * 4096, GLOBAL_MAX_SUBNET_COUNT) and the validator.
CREATE TABLE state.mech_weight_delegates (
    mechanism_index integer NOT NULL CHECK (mechanism_index BETWEEN 0 AND 65535),
    hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    delegate bytea NOT NULL CHECK (octet_length(delegate) = 32),
    PRIMARY KEY (mechanism_index, hotkey, valid_from)
);
CREATE UNIQUE INDEX mech_weight_delegates_current
    ON state.mech_weight_delegates (mechanism_index, hotkey) WHERE valid_to IS NULL;

-- The two new state families join the observation watermark. The check is
-- extended, not restated: each migration adds its own families to whatever the
-- check admits when it runs, so the order migrations land in cannot drop
-- another's. The check may read back as a list of literals
-- (ARRAY['a'::text, ...]) or as one array literal ('{a,...}'::text[]), so
-- both are read, and it is written back as a list of literals, which both
-- readings parse.
DO $$
DECLARE
    definition text;
    families text;
BEGIN
    SELECT pg_get_constraintdef(c.oid) INTO definition
    FROM pg_constraint c
    WHERE c.conname = 'observations_family_check'
      AND c.conrelid = 'state.observations'::regclass;
    SELECT string_agg(quote_literal(f), ', ' ORDER BY f) INTO families
    FROM (
        SELECT m[1] AS f FROM regexp_matches(definition, '''([a-z_]+)''', 'g') AS m
        UNION
        SELECT unnest(string_to_array(m[1], ','))
        FROM regexp_matches(definition, '''\{([a-z_,]+)\}''', 'g') AS m
        UNION
        SELECT unnest(ARRAY['basket_holdings', 'mech_weight_delegates'])
    ) AS admitted;
    ALTER TABLE state.observations DROP CONSTRAINT observations_family_check;
    EXECUTE format(
        'ALTER TABLE state.observations ADD CONSTRAINT observations_family_check '
        'CHECK (family IN (%s))',
        families
    );
END $$;
