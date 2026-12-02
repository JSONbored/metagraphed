-- Every storage item no other table holds, so the state schema keeps all the
-- chain stores (ADR 0029 phases 2 and 3, after 0070 and 0073): the rest of
-- SubtensorModule's maps, which fit none of the census's shapes, and the
-- explorer's pallets around it (System's runtime-upgrade marks, Balances'
-- issuance, locks, reserves, holds and freezes, Aura's and Grandpa's
-- authorities, Drand's pulses, MevShield, AdminUtils, the EVM's whitelist and
-- nonces, Commitments' purge queues and cursors, TransactionPayment, the
-- pallets' migration marks), and each account's nonce and reference counts.
-- The producer's storage pass fills them through
-- POST /api/v1/internal/state-sync/{family} (0070's walk protocol).
--
-- What the producer leaves out, and why, is its own list (the item and the
-- table that holds it): what 0060-0074 and the accounts and markets phases
-- hold, the per-block values the chain core holds (events, the digest, the
-- block's weight, the EVM's current block and receipts), and the maps too
-- large to copy (contract storage), which the archive serves at any block.
--
-- Conventions as 0070 and 0073: validity ranges on finalized observation
-- blocks, accounts as their 32-byte public keys, values decoded losslessly to
-- JSON (integers as decimal strings, byte strings and accounts as 0x-hex,
-- enums as their variant names).
SET LOCAL lock_timeout = '10s';

-- Several migrations in flight widen the walk and observation families; this
-- one adds its own to whatever each check admits when it runs, so the order
-- they land in cannot drop another's.
DO $$
DECLARE
    check_name text;
    relation regclass;
    families text[];
BEGIN
    FOR check_name, relation IN
        VALUES ('walks_family_check', 'state.walks'::regclass),
               ('observations_family_check', 'state.observations'::regclass)
    LOOP
        SELECT array_agg(DISTINCT m[1] ORDER BY m[1]) INTO families
        FROM pg_constraint c,
             regexp_matches(pg_get_constraintdef(c.oid), '''([a-z_]+)''', 'g') AS m
        WHERE c.conname = check_name AND c.conrelid = relation;
        families := ARRAY(
            SELECT DISTINCT f FROM unnest(families || ARRAY['storage_values', 'account_info']) AS f
            ORDER BY f
        );
        EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', relation, check_name);
        EXECUTE format(
            'ALTER TABLE %s ADD CONSTRAINT %I CHECK (family = ANY (%L::text[]))',
            relation, check_name, families
        );
    END LOOP;
END $$;

-- The item dimension: each storage item the storage pass holds, by pallet and
-- runtime name, with the newest pass that read it whole and the entries it
-- held then. An item a runtime upgrade removed keeps its row, and a pass
-- that no longer reads it closes its entries.
CREATE TABLE state.storage_items (
    id smallint PRIMARY KEY CHECK (id > 0),
    pallet text COLLATE "C" NOT NULL CHECK (pallet ~ '^[A-Z][A-Za-z0-9]{0,63}$'),
    item text COLLATE "C" NOT NULL CHECK (item ~ '^[A-Z][A-Za-z0-9]{0,95}$'),
    block_number bigint NOT NULL CHECK (block_number >= 0),
    entries integer NOT NULL CHECK (entries >= 0),
    UNIQUE (pallet, item)
);

-- One row per storage entry and change. `key` is the entry's storage key
-- past its 32-byte pallet and item prefix (empty for a plain value): the
-- chain's own bytes, unique per entry, and the order a pass cuts an item's
-- keyspace in. `key_parts` is the key decoded part by part (a part an
-- opaque hasher keeps only the hash of is {"hash": ...}); `accounts` are the
-- parts that are accounts, in key order, and `netuid` the first part that is
-- a subnet (a mechanism's storage index modulo 4096), so a reader finds an
-- account's or a subnet's entries without decoding them.
CREATE TABLE state.storage_values (
    item smallint NOT NULL REFERENCES state.storage_items (id),
    key bytea NOT NULL CHECK (octet_length(key) <= 1024),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    netuid integer CHECK (netuid BETWEEN 0 AND 65535),
    accounts bytea[] NOT NULL CHECK (cardinality(accounts) <= 8),
    key_parts jsonb NOT NULL CHECK (jsonb_typeof(key_parts) = 'array'),
    value jsonb NOT NULL,
    PRIMARY KEY (item, key, valid_from)
);
CREATE UNIQUE INDEX storage_values_current
    ON state.storage_values (item, key) WHERE valid_to IS NULL;
CREATE INDEX storage_values_accounts ON state.storage_values USING gin (accounts);
CREATE INDEX storage_values_netuid
    ON state.storage_values (netuid, item) WHERE netuid IS NOT NULL AND valid_to IS NULL;

-- System.Account beside the balances state.balances keeps: the account's
-- nonce, its reference counts and its AccountData flags. An account the
-- chain reaped closes and opens nothing.
CREATE TABLE state.account_info (
    account bytea NOT NULL CHECK (octet_length(account) = 32),
    valid_from bigint NOT NULL CHECK (valid_from >= 0),
    valid_to bigint CHECK (valid_to IS NULL OR valid_to > valid_from),
    nonce bigint NOT NULL CHECK (nonce BETWEEN 0 AND 4294967295),
    consumers bigint NOT NULL CHECK (consumers BETWEEN 0 AND 4294967295),
    providers bigint NOT NULL CHECK (providers BETWEEN 0 AND 4294967295),
    sufficients bigint NOT NULL CHECK (sufficients BETWEEN 0 AND 4294967295),
    flags numeric(39, 0) NOT NULL
        CHECK (flags BETWEEN 0 AND 340282366920938463463374607431768211455),
    PRIMARY KEY (account, valid_from)
);
CREATE UNIQUE INDEX account_info_current ON state.account_info (account) WHERE valid_to IS NULL;
