-- How each history row was read, and the state the live tables have no place
-- for (0145).
--
-- sample_interval marks a row a walk read at sampled blocks: the blocks
-- between two readings. The value was first seen at valid_from and first not
-- seen at valid_to, so each change is known to the blocks between that reading
-- and the one before it. NULL is a live or an exact row. A sampled row is
-- never a current one.
--
-- Adding a nullable column and a NOT VALID check changes the catalogue alone:
-- no row is read or rewritten, and every row written from here on is checked.
SET LOCAL lock_timeout = '10s';

DO $$
DECLARE
    relation text;
BEGIN
    FOREACH relation IN ARRAY ARRAY[
        'stake_shares', 'subnet_hyperparams', 'chain_params', 'weights',
        'neuron_registrations', 'axons', 'hotkey_owners', 'account_info',
        'child_keys', 'pending_child_keys', 'delegate_takes', 'childkey_takes',
        'stake_locks', 'hotkey_locks', 'decaying_locks', 'prometheus',
        'neuron_certificates', 'weight_commits', 'epoch_weight_commits',
        'childkey_thresholds', 'storage_values', 'storage_entries', 'identities',
        'proxies', 'coldkey_swap_announcements', 'coldkey_swap_policy',
        'coldkey_successors', 'hotkey_successors', 'evm_associations'
    ] LOOP
        EXECUTE format(
            'ALTER TABLE state.%1$I ADD COLUMN sample_interval integer, '
            'ADD CONSTRAINT %2$I CHECK (sample_interval IS NULL OR '
            '(sample_interval > 0 AND valid_to IS NOT NULL)) NOT VALID',
            relation, relation || '_sample_interval_check'
        );
    END LOOP;
END $$;

-- A chain-wide record holds from its block to the next one's. A sampled one
-- also says where it was last known to hold.
ALTER TABLE state.chain_values
    ADD COLUMN valid_to bigint,
    ADD COLUMN sample_interval integer,
    ADD CONSTRAINT chain_values_sample_interval_check CHECK (
        (sample_interval IS NULL AND valid_to IS NULL)
        OR (sample_interval > 0 AND valid_to IS NOT NULL AND valid_to > block_number)
    ) NOT VALID;

-- A field an older runtime does not keep is NULL on a sampled row, never a
-- zero, and still required of every other row.
DO $$
DECLARE
    relation text;
    fields text[];
    field text;
BEGIN
    FOR relation, fields IN VALUES
        ('neuron_registrations', ARRAY['registered_at_block']),
        ('axons', ARRAY['ip_type', 'protocol', 'version', 'served_block']),
        ('prometheus', ARRAY['ip_type', 'version', 'served_block']),
        ('account_info', ARRAY['nonce', 'consumers', 'providers', 'sufficients', 'flags']),
        ('identities', ARRAY['name', 'url', 'github_repo', 'image', 'discord', 'description', 'additional'])
    LOOP
        FOREACH field IN ARRAY fields LOOP
            EXECUTE format('ALTER TABLE state.%I ALTER COLUMN %I DROP NOT NULL', relation, field);
        END LOOP;
        EXECUTE format(
            'ALTER TABLE state.%I ADD CONSTRAINT %I CHECK (sample_interval IS NOT NULL OR (%s)) NOT VALID',
            relation, relation || '_live_fields_check',
            (SELECT string_agg(format('%I IS NOT NULL', f), ' AND ') FROM unnest(fields) AS f)
        );
    END LOOP;
END $$;
-- The epoch tables have no such mark: a row below the family's floor (0145)
-- is a walk's, and the live lane's own contract requires both arrays.
ALTER TABLE state.mechanism_epochs
    ALTER COLUMN incentive DROP NOT NULL,
    ALTER COLUMN last_update DROP NOT NULL;

-- Stake before subnet pools existed: a coldkey's TAO behind a hotkey, one
-- amount for the whole network (SubtensorModule.Stake), through block
-- 4,920,350. From the next block on stake is shares of a subnet's pool, which
-- state.stake_shares holds.
CREATE TABLE state.legacy_stake (
    coldkey bytea NOT NULL CHECK (octet_length(coldkey) = 32),
    hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint NOT NULL CHECK (valid_to > valid_from AND valid_to <= 4920351),
    -- In rao.
    stake bigint NOT NULL CHECK (stake >= 0),
    sample_interval integer NOT NULL CHECK (sample_interval > 0),
    PRIMARY KEY (coldkey, hotkey, valid_from)
);
CREATE INDEX legacy_stake_hotkey ON state.legacy_stake (hotkey, valid_from DESC);
INSERT INTO state.history_floors (family, floor, complete_from)
VALUES ('legacy-stake', 4920351, 4920351);

-- Each block header's state and extrinsics roots, matched on the block hash
-- the chain core holds.
CREATE TABLE state.block_roots (
    block_number bigint PRIMARY KEY CHECK (block_number >= 0),
    state_root bytea NOT NULL CHECK (octet_length(state_root) = 32),
    extrinsics_root bytea NOT NULL CHECK (octet_length(extrinsics_root) = 32)
);
