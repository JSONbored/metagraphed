SET LOCAL lock_timeout = '10s';

CREATE TABLE state.contract_codes (
    code_hash bytea PRIMARY KEY CHECK (octet_length(code_hash) = 32),
    code bytea NOT NULL CHECK (octet_length(code) <= 131072),
    first_block bigint NOT NULL CHECK (first_block >= 0)
);

CREATE TABLE state.contract_code_changes (
    account bytea NOT NULL CHECK (octet_length(account) = 20),
    code_hash bytea REFERENCES state.contract_codes (code_hash),
    block_number bigint NOT NULL CHECK (block_number >= 0),
    PRIMARY KEY (account, block_number)
);
CREATE INDEX contract_code_changes_hash
    ON state.contract_code_changes (code_hash, account, block_number);

CREATE VIEW state.contract_code_ranges AS
SELECT c.account, c.code_hash, k.code, c.block_number AS valid_from,
       lead(c.block_number) OVER (PARTITION BY c.account ORDER BY c.block_number) AS valid_to
FROM state.contract_code_changes c
LEFT JOIN state.contract_codes k USING (code_hash);

CREATE TABLE state.contract_storage_changes (
    account bytea NOT NULL CHECK (octet_length(account) = 20),
    slot bytea NOT NULL CHECK (octet_length(slot) = 32),
    block_number bigint NOT NULL CHECK (block_number >= 0),
    value bytea NOT NULL CHECK (octet_length(value) <= 32),
    PRIMARY KEY (account, slot, block_number)
);
CREATE INDEX contract_storage_changes_account_block
    ON state.contract_storage_changes (account, block_number);