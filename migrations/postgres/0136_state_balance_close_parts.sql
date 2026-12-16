-- Historical daily balances arrive newest first. A sparse change list is
-- meaningful only after an older full seed and all intervening closes land.
-- The writer holds the balances lock and accepts adjacent account ranges in
-- order, so only the last part is evidence for a whole close. Existing rows
-- in balance_days do not prove any such pass.
CREATE TABLE state.balance_close_parts (
    day date NOT NULL,
    block_number bigint NOT NULL CHECK (block_number > 0),
    block_hash bytea NOT NULL CHECK (octet_length(block_hash) = 32),
    seed boolean NOT NULL,
    part integer NOT NULL CHECK (part >= 0),
    parts integer NOT NULL CHECK (parts BETWEEN 1 AND 4096 AND part < parts),
    -- The next range starts one bytewise step after this inclusive bound.
    -- Numeric holds the full unsigned 256-bit account key without rounding.
    last_key numeric(78,0) CHECK (last_key >= 0),
    entries integer NOT NULL CHECK (entries BETWEEN 0 AND 100000),
    payload_hash bytea NOT NULL CHECK (octet_length(payload_hash) = 32),
    PRIMARY KEY (day, part),
    CHECK ((last_key IS NULL) = (part + 1 = parts)),
    CHECK (entries > 0 OR (NOT seed AND parts = 1))
);

-- A page proof reads just the last part of each day, at most one per day.
CREATE UNIQUE INDEX balance_close_terminal ON state.balance_close_parts (day)
    INCLUDE (seed) WHERE part + 1 = parts;
