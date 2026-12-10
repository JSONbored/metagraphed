-- The retained block copy (migrations 0001-0003), dropped with its rows and
-- its schema (owner approval, 2026-12-10): the seven retained.history_block_*
-- tables and the retained.history_block_rows view over them. Their reader
-- and sync route retired (#13852) and every block route answers from the
-- chain core, which holds every block from genesis; no code, view, function
-- or trigger outside the schema names them, and no native source declares
-- them.
--
-- GUARDED. The copy is dropped only when the chain core already holds
-- everything it served: for each network the view answered (network 0 is
-- finney, 1 is testnet), the chain core's `blocks` coverage must start at or
-- below the copy's lowest height, and the view must hold no row without a
-- height (which no coverage range can vouch for). Anything else raises and
-- the whole file aborts, dropping nothing.
--
-- Each table's identity sequence, indexes and grants go with it. Idempotent:
-- a schema already gone skips the guard and every drop. A dependent object
-- this file does not know about refuses the whole file, since nothing here
-- cascades, and so does the schema holding anything but these relations.
SET LOCAL lock_timeout = '10s';

DO $$
DECLARE
  held record;
  floor_block bigint;
BEGIN
  IF to_regclass('retained.history_block_rows') IS NULL THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM retained.history_block_rows WHERE block_number IS NULL) THEN
    RAISE EXCEPTION 'retained.history_block_rows holds rows with no block height; the chain core cannot be shown to hold them, so nothing is dropped'
      USING ERRCODE = '55000';
  END IF;
  FOR held IN
    SELECT network, min(block_number) AS lowest
    FROM retained.history_block_rows
    GROUP BY network
  LOOP
    floor_block := NULL;
    IF to_regclass('chain.coverage') IS NOT NULL THEN
      SELECT complete_from INTO floor_block
      FROM chain.coverage
      WHERE family = 'blocks'
        AND network_id = CASE held.network WHEN 0 THEN 'finney' ELSE 'testnet' END;
    END IF;
    IF floor_block IS NULL OR floor_block > held.lowest THEN
      RAISE EXCEPTION 'retained blocks for network % reach block %, below the chain core''s blocks coverage (%); nothing is dropped',
        held.network, held.lowest, coalesce(floor_block::text, 'none')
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
