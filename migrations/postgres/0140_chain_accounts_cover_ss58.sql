-- The extrinsic-row render resolves every signer's address through a
-- lateral on chain.accounts by its identity key (src/chain-core-read.ts),
-- selecting ss58, which the primary-key index does not hold: each lookup
-- was an index scan plus a heap fetch, 3 pages a key on the tsdb fixture
-- (tests/chain-core-columnstore.tsdb.ts). This covering index answers the
-- lookup from the index alone once the visibility map is current; accounts
-- are insert-once rows, so the extra index costs the writer nothing to
-- speak of. Additive and idempotent; the table is small beside the chain
-- tables, so a plain build holds its lock briefly.
SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS accounts_account_ss58
    ON chain.accounts (account) INCLUDE (ss58);
