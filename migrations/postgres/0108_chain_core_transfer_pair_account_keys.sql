-- The chain core's transfer spans (migration 0105) by sender and by recipient,
-- newest span first, for one account's counterparties.
--
-- GET /api/v1/accounts/{ss58}/counterparties folds the account's newest 5,000
-- Transfer events, either side. Read through the account feed, that opened
-- every span the account had any event in (0068's keys hold no kind), each in
-- turn, and rendered its rows before picking a Transfer out: 9.9 s, and 17.3 s
-- over 165 core statements for one account of 20 counterparties
-- (2026-12-03). chain.transfer_pair_spans already holds that fold per
-- 1,000-block span, but its one key leads with the span, so an account's rows
-- in it were a walk of every span.
--
--   transfer_pair_spans_sender     the account's spans as sender, newest first
--   transfer_pair_spans_recipient  the account's spans as recipient
--
-- Each carries every column the counterparties read takes from a span row, so
-- the read is the account's index entries and stops at the 5,000 the card can
-- fold (src/chain-core-counterparties.ts). No table and no trigger: the spans'
-- own upserts keep both, in the key order 0105 locks in.
--
-- The build reads the table once and holds writes to it until it is done:
-- every core insert's trigger upserts its spans, so the writer waits that long
-- and resumes (lock_timeout bounds only the wait for the lock itself).
SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS transfer_pair_spans_sender
    ON chain.transfer_pair_spans (network_id, sender, span DESC)
    INCLUDE (recipient, valued, transfers, amount_rao, last_block);
CREATE INDEX IF NOT EXISTS transfer_pair_spans_recipient
    ON chain.transfer_pair_spans (network_id, recipient, span DESC)
    INCLUDE (sender, valued, transfers, amount_rao, last_block);
