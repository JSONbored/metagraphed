-- The retained block copy (migrations 0001-0003), dropped with its rows and
-- its schema (owner approval, 2026-12-10): the seven retained.history_block_*
-- tables and the retained.history_block_rows view over them. Their reader
-- and sync route retired (#13852) and every block route answers from the
-- chain core, which holds every block from genesis; no code, view, function
-- or trigger outside the schema names them, and no native source declares
-- them. Its import bookkeeping in source_meta (the retained D1 migration
-- ledger and sqlite_sequence rows, read only by 0002) goes with it.
--
-- GUARDED. The copy is dropped only when the chain core already holds
-- everything it served: for each network the view answered (network 0 is
-- finney, 1 is testnet), the chain core's `blocks` coverage must exist and
-- span the copy's whole height range: start at or below its lowest height
-- and end at or above its highest. The coverage record keeps one contiguous
-- run, so a low start alone does not show the top is held. The view must
-- also hold no row without a height (which no coverage range can vouch for).
-- Anything else raises and the whole file aborts, dropping nothing.
--
-- Each table's identity sequence, indexes and grants go with it. Idempotent:
-- a schema already gone skips the guard and every drop. A dependent object
-- this file does not know about refuses the whole file, since nothing here
-- cascades, and so does the schema holding anything but these relations.
SET LOCAL lock_timeout = '10s';

DO $$
DECLARE
  held record;
  covered_from bigint;
  covered_through bigint;
BEGIN
  IF to_regclass('retained.history_block_rows') IS NULL THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM retained.history_block_rows WHERE block_number IS NULL) THEN
    RAISE EXCEPTION 'retained.history_block_rows holds rows with no block height; the chain core cannot be shown to hold them, so nothing is dropped'
      USING ERRCODE = '55000';
  END IF;
  FOR held IN
    SELECT network, min(block_number) AS lowest, max(block_number) AS highest
    FROM retained.history_block_rows
    GROUP BY network
  LOOP
    covered_from := NULL;
    covered_through := NULL;
    IF to_regclass('chain.coverage') IS NOT NULL THEN
      SELECT complete_from, complete_through INTO covered_from, covered_through
      FROM chain.coverage
      WHERE family = 'blocks'
        AND network_id = CASE held.network WHEN 0 THEN 'finney' ELSE 'testnet' END;
    END IF;
    IF covered_from IS NULL THEN
      RAISE EXCEPTION 'retained blocks for network % span blocks % to %, but the chain core holds no blocks coverage for it; nothing is dropped',
        held.network, held.lowest, held.highest
        USING ERRCODE = '55000';
    END IF;
    IF covered_from > held.lowest THEN
      RAISE EXCEPTION 'retained blocks for network % reach block %, below the chain core''s blocks coverage (% to %); nothing is dropped',
        held.network, held.lowest, covered_from, covered_through
        USING ERRCODE = '55000';
    END IF;
    IF covered_through < held.highest THEN
      RAISE EXCEPTION 'retained blocks for network % reach block %, above the chain core''s blocks coverage (% to %); nothing is dropped',
        held.network, held.highest, covered_from, covered_through
        USING ERRCODE = '55000';
    END IF;
  END LOOP;
END $$;

DROP VIEW IF EXISTS retained.history_block_rows;
DROP TABLE IF EXISTS retained.history_blocks;
DROP TABLE IF EXISTS retained.history_block_authors;
DROP TABLE IF EXISTS retained.history_block_chunks;
DROP TABLE IF EXISTS retained.history_block_counts;
DROP TABLE IF EXISTS retained.history_block_source_counts;
DROP TABLE IF EXISTS retained.history_block_sources;
DROP TABLE IF EXISTS retained.history_block_state;
DROP SCHEMA IF EXISTS retained;

-- The copy's import bookkeeping (0000): its source D1 migration ledger and
-- sqlite_sequence rows, which only 0002's one-time sequence floor read.
DROP TABLE IF EXISTS source_meta.retained_d1_migrations;
DROP TABLE IF EXISTS source_meta.retained_sqlite_sequence;
