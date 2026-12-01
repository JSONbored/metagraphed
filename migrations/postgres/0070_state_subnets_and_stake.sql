-- Subnets, the metagraph, stake and balances as decoded chain state over time
-- (ADR 0029 phases 2 and 3): the typed tables the subnet, neuron, validator,
-- account, nominator and holder routes move to, filled by the private
-- producer's state lanes through POST /api/v1/internal/state-sync/{family}.
--
-- Every table follows the state schema's conventions (0060):
--
--   - Keys are the chain's 32-byte public keys (`bytea`), rendered as SS58 by
--     the reader. Amounts in rao and alpha-rao are `bigint` (supply is bounded
--     at 21 x 10^15); u64 parts and fixed-point shares are `numeric`.
--   - Slowly-changing state is a validity range, `valid_from` to `valid_to`
--     (exclusive, NULL while current), on the producer's finalized
--     observation blocks: a change happened somewhere in (the previous
--     observation, valid_from]. A partial unique index finds the current row,
--     and the primary key `(key, valid_from)` answers "as of block N".
--   - The metagraph and each hotkey's alpha are stored per epoch, as one row
--     per (netuid, observation block) whose arrays are indexed by UID or by
--     the row's own hotkey list.
--   - Balances change on every fee: the current row is updated in place, and
--     history is one closing row per changed account per UTC day.
--
-- Mainnet-only, like every table without a network column.
--
-- A producer's pass at one block may arrive in several requests, each
-- covering a declared key range of its family; `state.walks` records which
-- of a pass's chunks have landed, and `state.observations` (0060) receives
-- the family's block once all of them have.

-- One family's newest pass: its block, the chunks it declared and the ones
-- applied. A chunk for an older block than the family's pass is refused, so
-- two passes never interleave.
CREATE TABLE state.walks (
    family text COLLATE "C" PRIMARY KEY CHECK (family IN (
        'subnets', 'subnet_identities', 'subnet_hyperparams', 'chain_params',
        'metagraph', 'stake_shares', 'hotkey_alpha', 'balances', 'child_keys',
        'takes'
    )),
    block_number bigint NOT NULL CHECK (block_number >= 0),
    block_hash bytea NOT NULL CHECK (octet_length(block_hash) = 32),
    chunks integer NOT NULL CHECK (chunks BETWEEN 1 AND 4096),
    received integer[] NOT NULL DEFAULT '{}' CHECK (cardinality(received) <= chunks),
    started_at timestamptz NOT NULL,
    completed_at timestamptz
);

ALTER TABLE state.observations DROP CONSTRAINT observations_family_check;
ALTER TABLE state.observations ADD CONSTRAINT observations_family_check CHECK (
    family IN (
        'subnet_emission_splits', 'subnet_lifecycle_states', 'commitments',
        'subnets', 'subnet_identities', 'subnet_hyperparams', 'chain_params',
        'metagraph', 'stake_shares', 'hotkey_alpha', 'balances', 'child_keys',
        'takes'
    )
);

-- ---------------------------------------------------------------------------
-- Phase 2: subnets and the metagraph
-- ---------------------------------------------------------------------------

-- A registered subnet: when its netuid was registered (NetworkRegisteredAt),
-- its owner's keys (SubnetOwnerHotkey, SubnetOwner) and its token's name and
-- symbol (TokenSymbol and the subnet name the metagraph carries). A netuid
-- the chain no longer holds closes and opens no row until it is registered
-- again.
CREATE TABLE state.subnets (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    registered_at_block bigint NOT NULL CHECK (registered_at_block >= 0),
    owner_hotkey bytea NOT NULL CHECK (octet_length(owner_hotkey) = 32),
    owner_coldkey bytea NOT NULL CHECK (octet_length(owner_coldkey) = 32),
    token_name text CHECK (octet_length(token_name) <= 1024),
    token_symbol text CHECK (octet_length(token_symbol) <= 1024),
    PRIMARY KEY (netuid, valid_from)
);
CREATE UNIQUE INDEX subnets_current ON state.subnets (netuid) WHERE valid_to IS NULL;
CREATE INDEX subnets_owner_coldkey ON state.subnets (owner_coldkey, netuid);

-- SubtensorModule.SubnetIdentitiesV3: what a subnet's owner declares about
-- it. A subnet with no identity holds no current row.
CREATE TABLE state.subnet_identities (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    subnet_name text CHECK (octet_length(subnet_name) <= 4096),
    github_repo text CHECK (octet_length(github_repo) <= 4096),
    subnet_contact text CHECK (octet_length(subnet_contact) <= 4096),
    subnet_url text CHECK (octet_length(subnet_url) <= 4096),
    discord text CHECK (octet_length(discord) <= 4096),
    description text CHECK (octet_length(description) <= 4096),
    logo_url text CHECK (octet_length(logo_url) <= 4096),
    additional text CHECK (octet_length(additional) <= 4096),
    PRIMARY KEY (netuid, valid_from)
);
CREATE UNIQUE INDEX subnet_identities_current
    ON state.subnet_identities (netuid) WHERE valid_to IS NULL;
-- The chain-wide identity log reads changes newest first.
CREATE INDEX subnet_identities_changes ON state.subnet_identities (valid_from DESC);

-- The hyperparameter dimension: the names SubnetInfoRuntimeApi's
-- get_subnet_hyperparams_v3 answers, each with the value variant it carries.
-- `value` in the change log is the variant's raw integer: u16..u128 as they
-- are, a TaoBalance in rao, U64F64 and I32F32 as their bits, a bool as 0/1.
CREATE TABLE state.hyperparams (
    id smallint PRIMARY KEY CHECK (id > 0),
    name text COLLATE "C" NOT NULL UNIQUE CHECK (name ~ '^[a-z][a-z0-9_]{0,63}$'),
    kind text COLLATE "C" NOT NULL CHECK (
        kind IN ('u16', 'u32', 'u64', 'u128', 'tao', 'u64f64', 'i32f32', 'bool')
    )
);

-- One row per (netuid, hyperparameter) and change. `changed_after` is the
-- previous observation of the family, so the change happened in
-- (changed_after, valid_from]; it is NULL on a parameter's first row, which
-- records a value rather than a change. A reader names the extrinsic behind
-- a change from the chain core's events in that window.
CREATE TABLE state.subnet_hyperparams (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    param smallint NOT NULL REFERENCES state.hyperparams (id),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    changed_after bigint CHECK (changed_after IS NULL OR changed_after < valid_from),
    value numeric(40, 0) NOT NULL CHECK (
        value BETWEEN -170141183460469231731687303715884105728
            AND 340282366920938463463374607431768211455
    ),
    PRIMARY KEY (netuid, param, valid_from)
);
CREATE UNIQUE INDEX subnet_hyperparams_current
    ON state.subnet_hyperparams (netuid, param) WHERE valid_to IS NULL;
CREATE INDEX subnet_hyperparams_changes
    ON state.subnet_hyperparams (valid_from DESC) WHERE changed_after IS NOT NULL;

-- Chain-wide parameters over time (the emission gate's bar, quantile and
-- exponent, the halving count, network-wide registration and immunity
-- settings), named and typed by the same dimension. Like the per-subnet log,
-- `changed_after` bounds each change.
CREATE TABLE state.chain_params (
    param smallint NOT NULL REFERENCES state.hyperparams (id),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    changed_after bigint CHECK (changed_after IS NULL OR changed_after < valid_from),
    value numeric(40, 0) NOT NULL CHECK (
        value BETWEEN -170141183460469231731687303715884105728
            AND 340282366920938463463374607431768211455
    ),
    PRIMARY KEY (param, valid_from)
);
CREATE UNIQUE INDEX chain_params_current ON state.chain_params (param) WHERE valid_to IS NULL;
CREATE INDEX chain_params_changes
    ON state.chain_params (valid_from DESC) WHERE changed_after IS NOT NULL;

-- Who holds each UID: the hotkey, the coldkey that owns it, and the block
-- the chain stamped its registration with (BlockAtRegistration). A UID that
-- is re-registered closes and opens a row.
CREATE TABLE state.neuron_registrations (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    uid integer NOT NULL CHECK (uid BETWEEN 0 AND 65535),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
    coldkey bytea NOT NULL CHECK (octet_length(coldkey) = 32),
    registered_at_block bigint NOT NULL CHECK (registered_at_block >= 0),
    PRIMARY KEY (netuid, uid, valid_from)
);
CREATE UNIQUE INDEX neuron_registrations_current
    ON state.neuron_registrations (netuid, uid) WHERE valid_to IS NULL;
CREATE INDEX neuron_registrations_current_hotkey
    ON state.neuron_registrations (hotkey, netuid) WHERE valid_to IS NULL;
CREATE INDEX neuron_registrations_current_coldkey
    ON state.neuron_registrations (coldkey, netuid) WHERE valid_to IS NULL;
CREATE INDEX neuron_registrations_hotkey_history
    ON state.neuron_registrations (hotkey, valid_from DESC);

-- Each served axon (SubtensorModule.Axons): where a registered hotkey says it
-- answers on a subnet. A hotkey that never served, or whose UID left the
-- metagraph, holds no current row.
CREATE TABLE state.axons (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    ip inet NOT NULL,
    port integer NOT NULL CHECK (port BETWEEN 0 AND 65535),
    ip_type smallint NOT NULL CHECK (ip_type IN (4, 6)),
    protocol smallint NOT NULL CHECK (protocol BETWEEN 0 AND 255),
    version bigint NOT NULL CHECK (version BETWEEN 0 AND 4294967295),
    -- AxonInfo.block: the block the axon was served at.
    served_block bigint NOT NULL CHECK (served_block >= 0),
    PRIMARY KEY (netuid, hotkey, valid_from)
);
CREATE UNIQUE INDEX axons_current ON state.axons (netuid, hotkey) WHERE valid_to IS NULL;
CREATE INDEX axons_changes ON state.axons (netuid, valid_from DESC);

-- The metagraph per epoch: one row per subnet and epoch, written at the first
-- observation after the epoch ran (`epoch_block`, the metagraph's last_step).
-- Each array is indexed by UID (element 1 is UID 0) and holds `uids`
-- elements; the hotkey at a UID is state.neuron_registrations' row valid at
-- `block_number`. Consensus, incentive, dividends and validator trust are the
-- chain's u16 parts of 65535; emission is alpha-rao for the epoch; stakes are
-- rao. `burn` is the subnet's registration cost in rao and `moving_price` its
-- SubnetMovingPrice (an I96F32, exact), both as observed with the epoch.
CREATE TABLE state.metagraph_epochs (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    block_number bigint NOT NULL CHECK (block_number >= 0),
    block_time timestamptz NOT NULL,
    epoch_block bigint NOT NULL CHECK (epoch_block >= 0 AND epoch_block <= block_number),
    uids integer NOT NULL CHECK (uids BETWEEN 0 AND 65535),
    burn bigint NOT NULL CHECK (burn >= 0),
    moving_price numeric NOT NULL,
    active boolean[] NOT NULL,
    validator_permit boolean[] NOT NULL,
    consensus integer[] NOT NULL,
    incentive integer[] NOT NULL,
    dividends integer[] NOT NULL,
    validator_trust integer[] NOT NULL,
    emission bigint[] NOT NULL,
    alpha_stake bigint[] NOT NULL,
    tao_stake bigint[] NOT NULL,
    total_stake bigint[] NOT NULL,
    last_update bigint[] NOT NULL,
    CHECK (
        cardinality(active) = uids AND cardinality(validator_permit) = uids
            AND cardinality(consensus) = uids AND cardinality(incentive) = uids
            AND cardinality(dividends) = uids AND cardinality(validator_trust) = uids
            AND cardinality(emission) = uids AND cardinality(alpha_stake) = uids
            AND cardinality(tao_stake) = uids AND cardinality(total_stake) = uids
            AND cardinality(last_update) = uids
    ),
    PRIMARY KEY (netuid, block_number),
    UNIQUE (netuid, epoch_block)
);
-- A day's last epoch per subnet (the daily history routes).
CREATE INDEX metagraph_epochs_time ON state.metagraph_epochs (netuid, block_time DESC);

-- Each subnet's metagraph as the newest pass observed it, between epochs too:
-- stake moves with every stake and unstake, and the current routes serve it
-- as fresh as the pass. One row a subnet, rewritten only when a value
-- changed (`block_number` is that pass); a subnet the chain no longer holds
-- has no row. The epoch rows above are the history.
CREATE TABLE state.metagraph_current (LIKE state.metagraph_epochs INCLUDING CONSTRAINTS);
ALTER TABLE state.metagraph_current ADD PRIMARY KEY (netuid);

-- ---------------------------------------------------------------------------
-- Phase 3: stake and balances
-- ---------------------------------------------------------------------------

-- A coldkey's shares of a hotkey's alpha on a subnet (SubtensorModule.AlphaV2,
-- a SafeFloat, stored exactly as mantissa x 10^exponent). Shares change only
-- on stake and unstake; a position's value at an epoch is
-- shares x total_alpha / total_shares from state.hotkey_alpha_epochs.
CREATE TABLE state.stake_shares (
    coldkey bytea NOT NULL CHECK (octet_length(coldkey) = 32),
    hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    shares numeric NOT NULL CHECK (shares > 0),
    PRIMARY KEY (coldkey, hotkey, netuid, valid_from)
);
CREATE UNIQUE INDEX stake_shares_current
    ON state.stake_shares (coldkey, hotkey, netuid) WHERE valid_to IS NULL;
-- A validator's nominators, and a subnet's holders.
CREATE INDEX stake_shares_current_hotkey
    ON state.stake_shares (hotkey, netuid) WHERE valid_to IS NULL;
CREATE INDEX stake_shares_current_netuid
    ON state.stake_shares (netuid) WHERE valid_to IS NULL;

-- Each hotkey's alpha and total shares on a subnet (TotalHotkeyAlpha,
-- TotalHotkeySharesV2), one row per subnet and epoch, written at the first
-- observation after the epoch. `hotkeys` ascends bytewise and the other
-- arrays align with it.
CREATE TABLE state.hotkey_alpha_epochs (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    block_number bigint NOT NULL CHECK (block_number >= 0),
    block_time timestamptz NOT NULL,
    epoch_block bigint NOT NULL CHECK (epoch_block >= 0 AND epoch_block <= block_number),
    hotkeys bytea[] NOT NULL,
    total_alpha bigint[] NOT NULL,
    total_shares numeric[] NOT NULL,
    CHECK (
        cardinality(total_alpha) = cardinality(hotkeys)
            AND cardinality(total_shares) = cardinality(hotkeys)
    ),
    PRIMARY KEY (netuid, block_number),
    UNIQUE (netuid, epoch_block)
);
CREATE INDEX hotkey_alpha_epochs_time ON state.hotkey_alpha_epochs (netuid, block_time DESC);

-- Each account's balance now (System.Account: free, reserved and frozen, in
-- rao), updated in place when it changes; `block_number` is the observation
-- it was last changed at. An account the chain reaped has no row.
CREATE TABLE state.balances (
    account bytea PRIMARY KEY CHECK (octet_length(account) = 32),
    free bigint NOT NULL CHECK (free >= 0),
    reserved bigint NOT NULL CHECK (reserved >= 0),
    frozen bigint NOT NULL CHECK (frozen >= 0),
    block_number bigint NOT NULL CHECK (block_number >= 0)
);
-- The holder ranking reads the largest balances.
CREATE INDEX balances_total ON state.balances ((free + reserved) DESC);

-- An account's balance at the end of each UTC day it changed: the last value
-- observed that day. A reaped account's day closes at zero. The balance on
-- any day is the newest row at or before it.
CREATE TABLE state.balance_days (
    account bytea NOT NULL CHECK (octet_length(account) = 32),
    day date NOT NULL,
    free bigint NOT NULL CHECK (free >= 0),
    reserved bigint NOT NULL CHECK (reserved >= 0),
    frozen bigint NOT NULL CHECK (frozen >= 0),
    block_number bigint NOT NULL CHECK (block_number >= 0),
    PRIMARY KEY (account, day)
);

-- A parent hotkey's children on a subnet (SubtensorModule.ChildKeys), each
-- with its u64 proportion of the parent's stake.
CREATE TABLE state.child_keys (
    parent bytea NOT NULL CHECK (octet_length(parent) = 32),
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    child bytea NOT NULL CHECK (octet_length(child) = 32),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    proportion numeric(20, 0) NOT NULL CHECK (proportion BETWEEN 0 AND 18446744073709551615),
    PRIMARY KEY (parent, netuid, child, valid_from)
);
CREATE UNIQUE INDEX child_keys_current
    ON state.child_keys (parent, netuid, child) WHERE valid_to IS NULL;
CREATE INDEX child_keys_current_child
    ON state.child_keys (child, netuid) WHERE valid_to IS NULL;
CREATE INDEX child_keys_child_history ON state.child_keys (child, valid_from DESC);

-- Children a parent has scheduled but the chain has not applied
-- (PendingChildKeys), with the block their cool-down ends.
CREATE TABLE state.pending_child_keys (
    parent bytea NOT NULL CHECK (octet_length(parent) = 32),
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    child bytea NOT NULL CHECK (octet_length(child) = 32),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    proportion numeric(20, 0) NOT NULL CHECK (proportion BETWEEN 0 AND 18446744073709551615),
    cool_down_block bigint NOT NULL CHECK (cool_down_block >= 0),
    PRIMARY KEY (parent, netuid, child, valid_from)
);
CREATE UNIQUE INDEX pending_child_keys_current
    ON state.pending_child_keys (parent, netuid, child) WHERE valid_to IS NULL;
CREATE INDEX pending_child_keys_current_child
    ON state.pending_child_keys (child, netuid) WHERE valid_to IS NULL;

-- A delegate's take (SubtensorModule.Delegates), in u16 parts of 65535,
-- chain-wide.
CREATE TABLE state.delegate_takes (
    hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    take integer NOT NULL CHECK (take BETWEEN 0 AND 65535),
    PRIMARY KEY (hotkey, valid_from)
);
CREATE UNIQUE INDEX delegate_takes_current ON state.delegate_takes (hotkey) WHERE valid_to IS NULL;

-- The take a child hotkey charges on a subnet (SubtensorModule.ChildkeyTake),
-- in u16 parts of 65535.
CREATE TABLE state.childkey_takes (
    hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    take integer NOT NULL CHECK (take BETWEEN 0 AND 65535),
    PRIMARY KEY (hotkey, netuid, valid_from)
);
CREATE UNIQUE INDEX childkey_takes_current
    ON state.childkey_takes (hotkey, netuid) WHERE valid_to IS NULL;
