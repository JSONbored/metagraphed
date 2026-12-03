-- migrate:up transaction:false
--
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
-- NOT IN A TRANSACTION (the header above). Every core insert's trigger
-- upserts its spans, and a plain CREATE INDEX holds those upserts for the
-- whole build (estimated at 10-60 s on the fleet's table, which no telemetry
-- measures). CONCURRENTLY lets them run through it, and PostgreSQL refuses it
-- inside a transaction, so the file is applied statement by statement, each
-- committing on its own: the fleet's runner applies a file with this header
-- outside a transaction, and so do the tests (tests/helpers/migration-sql.ts).
--
-- A concurrent build that fails leaves its index behind, INVALID, and IF NOT
-- EXISTS would then keep the broken one; so a re-run first drops an invalid
-- one of these two. That drop is a plain DROP INDEX (PostgreSQL refuses
-- CONCURRENTLY inside the DO block that has to look first): it holds the
-- table's lock for an instant, the index having no data a reader uses, and
-- waits at most 10 s for it. A valid index is kept, and its build skipped.
--
-- With no transaction there is no SET LOCAL: the bounds are the session's,
-- and the file resets them when it ends. A build takes a lock no upsert
-- waits on, then waits for every transaction whose snapshot predates it, so
-- its waits hold up no one: they are bounded at 10 minutes (an older
-- transaction fails the build, and a re-run drops and repeats it), and no
-- statement timeout is left to cut a build off part way.
--
-- Rollback, also outside a transaction:
--   DROP INDEX CONCURRENTLY IF EXISTS chain.transfer_pair_spans_sender;
--   DROP INDEX CONCURRENTLY IF EXISTS chain.transfer_pair_spans_recipient;
SET lock_timeout = '10s';
SET statement_timeout = 0;

DO $$
DECLARE
  broken text;
BEGIN
  FOR broken IN
    SELECT c.relname FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'chain' AND NOT i.indisvalid
      AND c.relname IN ('transfer_pair_spans_sender', 'transfer_pair_spans_recipient')
    ORDER BY 1
  LOOP
    EXECUTE pg_catalog.format('DROP INDEX chain.%I', broken);
  END LOOP;
END $$;

SET lock_timeout = '10min';

CREATE INDEX CONCURRENTLY IF NOT EXISTS transfer_pair_spans_sender
    ON chain.transfer_pair_spans (network_id, sender, span DESC)
    INCLUDE (recipient, valued, transfers, amount_rao, last_block);

CREATE INDEX CONCURRENTLY IF NOT EXISTS transfer_pair_spans_recipient
    ON chain.transfer_pair_spans (network_id, recipient, span DESC)
    INCLUDE (sender, valued, transfers, amount_rao, last_block);

RESET lock_timeout;
RESET statement_timeout;
