-- The stake routes read each subnet at one block (src/db/state-stake-reads.ts):
-- its newest hotkey-alpha epoch row's, with the AlphaV2 shares as they stood
-- there. Those are the current rows begun by then, which the partial indexes
-- 0070 made answer, and the rows closed since, which no index answered: a
-- holder, nominator or position read scanned every closed share row the
-- table has kept. This index answers that arm by subnet and closing block, so
-- each read visits only the rows its subnet closed after its epoch. Additive
-- and idempotent; it covers the closed rows only, written once each when a
-- pass closes them.
SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS stake_shares_closed
    ON state.stake_shares (netuid, valid_to) WHERE valid_to IS NOT NULL;
