-- Block zero has no Timestamp.Now. Keep its System.Account balance
-- payload apart from the first UTC close. A single verified transaction
-- inserts the entire key set, including accounts with all four fields zero.
CREATE TABLE state.genesis_balances (
    account bytea PRIMARY KEY CHECK (octet_length(account) = 32),
    -- Four little-endian u64 values: free, reserved, misc_frozen, fee_frozen.
    balance_data bytea NOT NULL CHECK (octet_length(balance_data) = 32)
);
