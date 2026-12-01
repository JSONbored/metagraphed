-- Markets and economics (ADR 0029 phase 4): the `market` schema, and the
-- gamma state the `state` schema did not hold yet (runtime spec 497).
--
-- Every table here is filled from the chain:
--
--   market.candles        each subnet's hourly OHLC and its buy and sell legs,
--                         built in the database from the chain core's
--                         StakeAdded and StakeRemoved rows;
--   market.pool_samples   each subnet's pool, swap balancer, alpha ledger and
--                         gamma price, read from one finalized block's storage
--                         on the burn tick's cadence;
--   market.tao_usd        the TAO/USD index of ADR 0025, one row a reading,
--                         keyed by the Ethereum block it was pinned to;
--   market.tao_usd_feeds  the chain's own TAO/USD oracle, one row a feed,
--                         from the TaoUsdPriceFed events the chain core holds;
--   state.gamma_*         gamma's switch, deposits and spends, and
--   state.subnet_services each subnet's on-chain service registry, as
--                         validity ranges on the capture's observation blocks
--                         (ADR 0029 section 2).
--
-- Mainnet-only, like every table without a network column. Accounts are their
-- 32-byte public keys, as in state.commitments. u64 values that are not
-- bounded by the TAO supply (gamma balances, the oracle's units, U64F64 raw
-- bits) are numeric, never a float.

CREATE SCHEMA IF NOT EXISTS market;

-- One subnet's trades in one UTC hour: every StakeAdded (a buy of alpha with
-- TAO) and StakeRemoved (a sale) the chain core's account index holds for the
-- hour's blocks, each priced at its own amount_tao / alpha_amount, the
-- definition the OHLC route has always used. An hour with no trade has no row.
-- A block belongs to the hour its Timestamp.set names (chain.blocks
-- produced_at). Longer intervals are rollups of whole hours, so they are exact:
-- the first hour's open, the last hour's close, the extremes and the sums.
CREATE TABLE market.candles (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    bucket timestamptz NOT NULL
        CHECK (extract(epoch FROM bucket)::numeric % 3600 = 0),
    first_block bigint NOT NULL CHECK (first_block >= 0),
    last_block bigint NOT NULL CHECK (last_block >= first_block),
    open numeric NOT NULL CHECK (open >= 0),
    high numeric NOT NULL,
    low numeric NOT NULL CHECK (low >= 0),
    close numeric NOT NULL,
    CHECK (low <= open AND open <= high AND low <= close AND close <= high),
    -- Rao and alpha-rao: an hour's sums sit far inside a bigint.
    buy_tao bigint NOT NULL CHECK (buy_tao >= 0),
    buy_alpha bigint NOT NULL CHECK (buy_alpha >= 0),
    sell_tao bigint NOT NULL CHECK (sell_tao >= 0),
    sell_alpha bigint NOT NULL CHECK (sell_alpha >= 0),
    buys integer NOT NULL CHECK (buys >= 0),
    sells integer NOT NULL CHECK (sells >= 0),
    CHECK (buys + sells > 0),
    PRIMARY KEY (netuid, bucket)
);
CREATE INDEX candles_bucket ON market.candles (bucket);

-- What a derived family holds whole: the block range, and for the candles the
-- hours those blocks make up ([from_time, until_time)). A reader states its
-- completeness from this row, never from max(bucket).
CREATE TABLE market.coverage (
    family text COLLATE "C" PRIMARY KEY
        CHECK (family IN ('candles', 'tao_usd_feeds')),
    complete_from bigint NOT NULL CHECK (complete_from >= 0),
    complete_through bigint NOT NULL CHECK (complete_through >= complete_from),
    from_time timestamptz,
    until_time timestamptz CHECK (until_time IS NULL OR until_time > from_time),
    CHECK ((from_time IS NULL) = (until_time IS NULL)),
    updated_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);

-- One subnet's market state at one finalized block. Rao and alpha-rao are
-- bigints (bounded by supply); everything is the runtime's own value:
--
--   tao_in, alpha_in, alpha_out   SubnetTAO, SubnetAlphaIn, SubnetAlphaOut
--   price                         SwapRuntimeApi.current_alpha_price: rao per
--                                 alpha, the pool's spot price times 10^9
--   moving_price                  SubnetMovingPrice, an I96F32, exact
--   balancer_tao, balancer_alpha  Swap.BalancerTaoReservoir and
--                                 BalancerAlphaReservoir
--   fee_rate                      Swap.FeeRate, parts of u16::MAX
--   alpha_issuance, alpha_burned, AlphaAssets.TotalAlphaIssuance, AlphaBurned
--   alpha_recycled                and AlphaRecycled
--   gamma_*                       SubnetGammaEnabled, SubnetGammaPrice (a
--                                 U64F64's raw bits: TAO per alpha times
--                                 2^64), PendingGammaEmission, the subnet's
--                                 UnconvertedGammaEmission summed over its
--                                 targets, and SubnetGammaEmissionWhitelisted
--
-- A NULL is a value that did not read whole at that block, never a default:
-- the ValueQuery maps read as their runtime defaults where a key is absent.
-- Bounded by its cadence: about 130 subnets every fifteen minutes.
CREATE TABLE market.pool_samples (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    block_number bigint NOT NULL CHECK (block_number >= 0),
    -- When the capture read the block: the series' capture stamp.
    observed_at timestamptz NOT NULL,
    tao_in bigint CHECK (tao_in >= 0),
    alpha_in bigint CHECK (alpha_in >= 0),
    alpha_out bigint CHECK (alpha_out >= 0),
    price bigint CHECK (price >= 0),
    moving_price numeric,
    balancer_tao bigint CHECK (balancer_tao >= 0),
    balancer_alpha bigint CHECK (balancer_alpha >= 0),
    fee_rate integer CHECK (fee_rate BETWEEN 0 AND 65535),
    alpha_issuance bigint CHECK (alpha_issuance >= 0),
    alpha_burned bigint CHECK (alpha_burned >= 0),
    alpha_recycled bigint CHECK (alpha_recycled >= 0),
    gamma_enabled boolean,
    gamma_price numeric(39, 0)
        CHECK (gamma_price BETWEEN 0 AND 340282366920938463463374607431768211455),
    gamma_pending bigint CHECK (gamma_pending >= 0),
    gamma_unconverted bigint CHECK (gamma_unconverted >= 0),
    gamma_whitelisted boolean,
    PRIMARY KEY (netuid, block_number)
);
CREATE INDEX pool_samples_block ON market.pool_samples (block_number);

-- ADR 0025's TAO/USD index: one reading of the wrapped-TAO pools on Ethereum,
-- pinned to the Ethereum block it was read at.
CREATE TABLE market.tao_usd (
    eth_block bigint PRIMARY KEY CHECK (eth_block >= 0),
    observed_at timestamptz NOT NULL,
    usd_per_tao numeric CHECK (usd_per_tao > 0),
    price_basis text COLLATE "C" NOT NULL
        CHECK (price_basis IN ('wrapped_onchain_median', 'insufficient_pools')),
    eth_usd numeric CHECK (eth_usd > 0),
    pool_count smallint NOT NULL CHECK (pool_count >= 0),
    pools jsonb NOT NULL CHECK (jsonb_typeof(pools) = 'array'),
    CHECK ((price_basis = 'insufficient_pools') = (usd_per_tao IS NULL))
);
CREATE INDEX tao_usd_observed ON market.tao_usd (observed_at DESC);

-- The chain's TAO/USD oracle, one row a feed (TaoUsdPriceFed), in gamma units
-- (10^9 per US dollar) per TAO. `accepted` is the price the runtime settled at
-- that block: the feed itself where it fell, else the previous accepted price
-- raised by TAO_USD_PRICE_MAX_STEP of itself a block, never above the feed.
-- It is folded forward from a feed whose accepted price the chain's own
-- TaoUsdPrice storage names, so it is NULL only before the first such anchor.
CREATE TABLE market.tao_usd_feeds (
    fed_at bigint PRIMARY KEY CHECK (fed_at >= 0),
    feed numeric(20, 0) NOT NULL CHECK (feed BETWEEN 1 AND 18446744073709551615),
    accepted numeric(20, 0) CHECK (accepted BETWEEN 1 AND feed)
);

-- GammaEnabled and TaoUsdPriceOracle: whether gamma can be minted at all, and
-- the account that feeds the oracle (NULL while none is set).
CREATE TABLE state.gamma_network (
    valid_from bigint PRIMARY KEY CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    enabled boolean NOT NULL,
    oracle bytea CHECK (octet_length(oracle) = 32)
);
CREATE UNIQUE INDEX gamma_network_current
    ON state.gamma_network ((true)) WHERE valid_to IS NULL;

-- GammaDeposits: the gamma a hotkey holds on a subnet, the coldkey that owns
-- it, and its daily spend cap (NULL for none). A closed deposit's row closes.
CREATE TABLE state.gamma_deposits (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    coldkey bytea NOT NULL CHECK (octet_length(coldkey) = 32),
    balance numeric(20, 0) NOT NULL
        CHECK (balance BETWEEN 0 AND 18446744073709551615),
    daily_cap numeric(20, 0)
        CHECK (daily_cap BETWEEN 0 AND 18446744073709551615),
    PRIMARY KEY (netuid, hotkey, valid_from)
);
CREATE UNIQUE INDEX gamma_deposits_current
    ON state.gamma_deposits (netuid, hotkey) WHERE valid_to IS NULL;
CREATE INDEX gamma_deposits_coldkey
    ON state.gamma_deposits (coldkey, netuid) WHERE valid_to IS NULL;

-- GammaSpent: the gamma a hotkey has spent at a service on a subnet, in
-- total. Each spend itself is a GammaSpent event in the chain core.
CREATE TABLE state.gamma_spent (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    service bytea NOT NULL CHECK (octet_length(service) = 32),
    hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    amount numeric(20, 0) NOT NULL
        CHECK (amount BETWEEN 0 AND 18446744073709551615),
    PRIMARY KEY (netuid, service, hotkey, valid_from)
);
CREATE UNIQUE INDEX gamma_spent_current
    ON state.gamma_spent (netuid, service, hotkey) WHERE valid_to IS NULL;
CREATE INDEX gamma_spent_hotkey
    ON state.gamma_spent (hotkey) WHERE valid_to IS NULL;

-- Services: a hotkey's service URL on a subnet, the subnet's own endpoint
-- registry. The URL is the chain's bytes as UTF-8 text.
CREATE TABLE state.subnet_services (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    url text NOT NULL CHECK (length(url) BETWEEN 1 AND 2048),
    PRIMARY KEY (netuid, hotkey, valid_from)
);
CREATE UNIQUE INDEX subnet_services_current
    ON state.subnet_services (netuid, hotkey) WHERE valid_to IS NULL;

ALTER TABLE state.observations DROP CONSTRAINT observations_family_check;
ALTER TABLE state.observations ADD CONSTRAINT observations_family_check CHECK (
    family IN (
        'subnet_emission_splits', 'subnet_lifecycle_states', 'commitments',
        'subnets', 'subnet_identities', 'subnet_hyperparams', 'chain_params',
        'metagraph', 'stake_shares', 'hotkey_alpha', 'balances', 'child_keys',
        'takes', 'subnet_values', 'chain_values', 'subnet_accounts',
        'account_subnets', 'stake_locks', 'weights', 'bonds', 'axon_extras',
        'weight_commits', 'childkey_thresholds', 'hotkey_owners',
        'gamma_network', 'gamma_deposits', 'gamma_spent', 'subnet_services'
    )
);
