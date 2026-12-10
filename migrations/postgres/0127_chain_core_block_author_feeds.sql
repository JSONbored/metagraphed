-- migrate:up transaction:false
-- Seek an author's finalized headers by height. The same index can seek
-- the NULL author key to detect unknown authors without walking previously
-- repaired blocks. Genesis has no Aura author and is outside the index.
--
-- Build without locking out the chain writer. An interrupted concurrent
-- build leaves an invalid index; remove only those before a retry (see 0111).
SET lock_timeout = '10s';
SET statement_timeout = 0;

DO $$
BEGIN
  IF EXISTS (
    SELECT c.relname FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'chain' AND NOT i.indisvalid
      AND c.relname = 'blocks_by_author'
  ) THEN
    DROP INDEX chain.blocks_by_author;
  END IF;
END $$;

SET lock_timeout = '10min';

CREATE INDEX CONCURRENTLY IF NOT EXISTS blocks_by_author
    ON chain.blocks (network_id, author, block_number DESC)
    WHERE block_number > 0;

RESET lock_timeout;
RESET statement_timeout;
