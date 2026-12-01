-- The rest of SubtensorModule's storage as decoded state over time (ADR 0029
-- phases 2 and 3, after 0070): every per-subnet item, every chain-wide item,
-- the per-(subnet, account) values each epoch, stake locks, weights, bonds,
-- prometheus endpoints, neuron certificates, weight commits, childkey
-- threshold flags and hotkey owners, filled by the producer's state passes
-- through POST /api/v1/internal/state-sync/{family} (0070's walk protocol).
--
-- Conventions as 0070: keys are 32-byte public keys, raw integers are
-- `numeric` or `bigint`, fixed-point values are their bits, validity ranges
-- on finalized observation blocks, per-epoch rows written at the first
-- observation after the epoch. Generic records hold a storage item by its
-- runtime name, decoded losslessly to JSON (u128 and i128 as strings).
--
-- The per-UID vectors the metagraph arrays already hold (Active, Emission,
-- LastUpdate, ValidatorPermit, Consensus, Dividends, Incentive,
-- ValidatorTrust) are not repeated in the per-subnet record.

-- The parameter dimension names storage items too, so its kinds widen to
-- every scalar variant the runtime stores: alpha-rao, the u8 and signed
-- integers, PerU16 parts, and the U96F32, I96F32 and I64F64 bits. Values stay
-- raw integers: a fixed-point value is its bits.
ALTER TABLE state.hyperparams DROP CONSTRAINT hyperparams_kind_check;
ALTER TABLE state.hyperparams ADD CONSTRAINT hyperparams_kind_check CHECK (
    kind IN (
        'u8', 'u16', 'u32', 'u64', 'u128', 'i16', 'i32', 'i64', 'tao', 'alpha',
        'peru16', 'u64f64', 'u96f32', 'i32f32', 'i64f64', 'i96f32', 'bool'
    )
);

ALTER TABLE state.walks DROP CONSTRAINT walks_family_check;
ALTER TABLE state.walks ADD CONSTRAINT walks_family_check CHECK (family IN (
    'subnets', 'subnet_identities', 'subnet_hyperparams', 'chain_params',
    'metagraph', 'stake_shares', 'hotkey_alpha', 'balances', 'child_keys',
    'takes', 'subnet_values', 'chain_values', 'subnet_accounts',
    'account_subnets', 'stake_locks', 'weights', 'bonds', 'axon_extras',
    'weight_commits', 'childkey_thresholds', 'hotkey_owners'
));
ALTER TABLE state.observations DROP CONSTRAINT observations_family_check;
ALTER TABLE state.observations ADD CONSTRAINT observations_family_check CHECK (family IN (
    'subnet_emission_splits', 'subnet_lifecycle_states', 'commitments',
    'subnets', 'subnet_identities', 'subnet_hyperparams', 'chain_params',
    'metagraph', 'stake_shares', 'hotkey_alpha', 'balances', 'child_keys',
    'takes', 'subnet_values', 'chain_values', 'subnet_accounts',
    'account_subnets', 'stake_locks', 'weights', 'bonds', 'axon_extras',
    'weight_commits', 'childkey_thresholds', 'hotkey_owners'
));

-- Every SubtensorModule item keyed by one subnet, by runtime name: the newest
-- pass's record (rewritten only when a value changed) and one record per
-- subnet and epoch.
CREATE TABLE state.subnet_values_current (
    netuid integer PRIMARY KEY CHECK (netuid BETWEEN 0 AND 65535),
    block_number bigint NOT NULL CHECK (block_number >= 0),
    block_time timestamptz NOT NULL,
    epoch_block bigint NOT NULL CHECK (epoch_block >= 0 AND epoch_block <= block_number),
    "values" jsonb NOT NULL CHECK (jsonb_typeof("values") = 'object')
);
CREATE TABLE state.subnet_value_epochs (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    block_number bigint NOT NULL CHECK (block_number >= 0),
    block_time timestamptz NOT NULL,
    epoch_block bigint NOT NULL CHECK (epoch_block >= 0 AND epoch_block <= block_number),
    "values" jsonb NOT NULL CHECK (jsonb_typeof("values") = 'object'),
    PRIMARY KEY (netuid, block_number),
    UNIQUE (netuid, epoch_block)
);
CREATE INDEX subnet_value_epochs_time ON state.subnet_value_epochs (netuid, block_time DESC);

-- Every chain-wide SubtensorModule item that is not a scalar (the scalars are
-- state.chain_params' change log), by runtime name: one row per pass whose
-- record differed from the one before it.
CREATE TABLE state.chain_values (
    block_number bigint PRIMARY KEY CHECK (block_number >= 0),
    block_time timestamptz NOT NULL,
    "values" jsonb NOT NULL CHECK (jsonb_typeof("values") = 'object')
);

-- A storage item keyed by (subnet, account) or (account, subnet), per subnet
-- and epoch: the accounts holding a value, ascending bytewise, and each one's
-- raw value (a bool as 0/1). `item` names the storage item in
-- state.hyperparams. Alpha and root dividends, voting power, miner
-- collateral, share-pool epochs, network membership and the rest.
CREATE TABLE state.subnet_account_epochs (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    item smallint NOT NULL REFERENCES state.hyperparams (id),
    block_number bigint NOT NULL CHECK (block_number >= 0),
    block_time timestamptz NOT NULL,
    epoch_block bigint NOT NULL CHECK (epoch_block >= 0 AND epoch_block <= block_number),
    accounts bytea[] NOT NULL,
    "values" numeric[] NOT NULL CHECK (cardinality("values") = cardinality(accounts)),
    PRIMARY KEY (netuid, item, block_number),
    UNIQUE (netuid, item, epoch_block)
);

-- Conviction locks (SubtensorModule.Lock, HotkeyLock, DecayingHotkeyLock):
-- the locked alpha-rao, the conviction (FixedU128 bits) and the block the
-- lock was last updated at. A coldkey's lock is per (coldkey, subnet,
-- hotkey); a hotkey's total is per (subnet, hotkey), merged or decaying.
CREATE TABLE state.stake_locks (
    coldkey bytea NOT NULL CHECK (octet_length(coldkey) = 32),
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    locked_mass bigint NOT NULL CHECK (locked_mass >= 0),
    conviction numeric(39, 0) NOT NULL CHECK (conviction >= 0),
    last_update bigint NOT NULL CHECK (last_update >= 0),
    PRIMARY KEY (coldkey, netuid, hotkey, valid_from)
);
CREATE UNIQUE INDEX stake_locks_current
    ON state.stake_locks (coldkey, netuid, hotkey) WHERE valid_to IS NULL;
CREATE INDEX stake_locks_current_hotkey
    ON state.stake_locks (hotkey, netuid) WHERE valid_to IS NULL;
CREATE TABLE state.hotkey_locks (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
    decaying boolean NOT NULL,
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    locked_mass bigint NOT NULL CHECK (locked_mass >= 0),
    conviction numeric(39, 0) NOT NULL CHECK (conviction >= 0),
    last_update bigint NOT NULL CHECK (last_update >= 0),
    PRIMARY KEY (netuid, hotkey, decaying, valid_from)
);
CREATE UNIQUE INDEX hotkey_locks_current
    ON state.hotkey_locks (netuid, hotkey, decaying) WHERE valid_to IS NULL;
-- SubtensorModule.DecayingLock: present for a (coldkey, subnet) that chose;
-- false is a perpetual lock, and an absent row decays by default.
CREATE TABLE state.decaying_locks (
    coldkey bytea NOT NULL CHECK (octet_length(coldkey) = 32),
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    decaying boolean NOT NULL,
    PRIMARY KEY (coldkey, netuid, valid_from)
);
CREATE UNIQUE INDEX decaying_locks_current
    ON state.decaying_locks (coldkey, netuid) WHERE valid_to IS NULL;

-- Weights (SubtensorModule.Weights): what each UID set, as target UIDs and
-- u16 weights, keyed by the runtime's storage index (the netuid for
-- mechanism 0) and UID; validity ranges.
CREATE TABLE state.weights (
    netuid_index integer NOT NULL CHECK (netuid_index BETWEEN 0 AND 65535),
    uid integer NOT NULL CHECK (uid BETWEEN 0 AND 65535),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    targets integer[] NOT NULL,
    weights integer[] NOT NULL CHECK (cardinality(weights) = cardinality(targets)),
    PRIMARY KEY (netuid_index, uid, valid_from)
);
CREATE UNIQUE INDEX weights_current ON state.weights (netuid_index, uid) WHERE valid_to IS NULL;

-- Bonds (SubtensorModule.Bonds), per storage index and epoch, as sparse
-- (uid, target, bond) triplets in UID order.
CREATE TABLE state.bond_epochs (
    netuid_index integer NOT NULL CHECK (netuid_index BETWEEN 0 AND 65535),
    block_number bigint NOT NULL CHECK (block_number >= 0),
    block_time timestamptz NOT NULL,
    epoch_block bigint NOT NULL CHECK (epoch_block >= 0 AND epoch_block <= block_number),
    uids integer[] NOT NULL,
    targets integer[] NOT NULL,
    bonds integer[] NOT NULL,
    CHECK (cardinality(targets) = cardinality(uids) AND cardinality(bonds) = cardinality(uids)),
    PRIMARY KEY (netuid_index, block_number),
    UNIQUE (netuid_index, epoch_block)
);

-- Prometheus endpoints (SubtensorModule.Prometheus) and neuron certificates
-- (SubtensorModule.NeuronCertificates) per (subnet, hotkey); validity ranges.
CREATE TABLE state.prometheus (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    ip inet NOT NULL,
    port integer NOT NULL CHECK (port BETWEEN 0 AND 65535),
    ip_type smallint NOT NULL CHECK (ip_type IN (4, 6)),
    version bigint NOT NULL CHECK (version BETWEEN 0 AND 4294967295),
    served_block bigint NOT NULL CHECK (served_block >= 0),
    PRIMARY KEY (netuid, hotkey, valid_from)
);
CREATE UNIQUE INDEX prometheus_current ON state.prometheus (netuid, hotkey) WHERE valid_to IS NULL;
CREATE TABLE state.neuron_certificates (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    algorithm smallint NOT NULL CHECK (algorithm BETWEEN 0 AND 255),
    public_key bytea NOT NULL CHECK (octet_length(public_key) <= 1024),
    PRIMARY KEY (netuid, hotkey, valid_from)
);
CREATE UNIQUE INDEX neuron_certificates_current
    ON state.neuron_certificates (netuid, hotkey) WHERE valid_to IS NULL;

-- Weight commits awaiting reveal: per (storage index, hotkey) the hash
-- commits (WeightCommits), and per (storage index, reveal epoch) the
-- encrypted ones (CRV3WeightCommits, CRV3WeightCommitsV2,
-- TimelockedWeightCommits), each list decoded to JSON; validity ranges.
CREATE TABLE state.weight_commits (
    netuid_index integer NOT NULL CHECK (netuid_index BETWEEN 0 AND 65535),
    hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    commits jsonb NOT NULL CHECK (jsonb_typeof(commits) = 'array'),
    PRIMARY KEY (netuid_index, hotkey, valid_from)
);
CREATE UNIQUE INDEX weight_commits_current
    ON state.weight_commits (netuid_index, hotkey) WHERE valid_to IS NULL;
CREATE TABLE state.epoch_weight_commits (
    netuid_index integer NOT NULL CHECK (netuid_index BETWEEN 0 AND 65535),
    epoch bigint NOT NULL CHECK (epoch >= 0),
    item text COLLATE "C" NOT NULL CHECK (
        item IN ('crv3', 'crv3_v2', 'timelocked')
    ),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    commits jsonb NOT NULL CHECK (jsonb_typeof(commits) = 'array'),
    PRIMARY KEY (netuid_index, epoch, item, valid_from)
);
CREATE UNIQUE INDEX epoch_weight_commits_current
    ON state.epoch_weight_commits (netuid_index, epoch, item) WHERE valid_to IS NULL;

-- ChildkeyThresholdChecks (a re-check queued after the parent's stake moved)
-- and ChildkeyThresholdSuspended (below StakeThreshold: relations held but
-- inert), per parent; a parent in neither holds no row.
CREATE TABLE state.childkey_thresholds (
    parent bytea NOT NULL CHECK (octet_length(parent) = 32),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    pending_check boolean NOT NULL,
    suspended boolean NOT NULL,
    CHECK (pending_check OR suspended),
    PRIMARY KEY (parent, valid_from)
);
CREATE UNIQUE INDEX childkey_thresholds_current
    ON state.childkey_thresholds (parent) WHERE valid_to IS NULL;

-- Each hotkey's owning coldkey (SubtensorModule.Owner); validity ranges, so a
-- hotkey swap or ownership move keeps its history.
CREATE TABLE state.hotkey_owners (
    hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    coldkey bytea NOT NULL CHECK (octet_length(coldkey) = 32),
    PRIMARY KEY (hotkey, valid_from)
);
CREATE UNIQUE INDEX hotkey_owners_current ON state.hotkey_owners (hotkey) WHERE valid_to IS NULL;
CREATE INDEX hotkey_owners_current_coldkey
    ON state.hotkey_owners (coldkey) WHERE valid_to IS NULL;
