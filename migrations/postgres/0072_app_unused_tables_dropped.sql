-- Two application tables no reader or writer names, dropped (ADR 0029 phase
-- 8): app.sync_dead_letters, the D1-era dead-letter custody whose writer was
-- removed for a key-value store, and app.raw_capture_publications, the raw
-- capture lane's publication ledger that nothing on the native path writes.
-- Neither has a successor.
--
-- Phase 8 drops only empty tables, and emptiness is checked here, at apply,
-- by the database itself rather than by an earlier reading: a table holding
-- a row refuses the whole file, which rolls back with nothing dropped, and
-- the bootstrap names it. Dropping stored data is a different change with its
-- own approval.
SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
  IF EXISTS (SELECT FROM app.sync_dead_letters) THEN
    RAISE EXCEPTION 'app.sync_dead_letters holds rows: phase 8 drops only empty tables'
      USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT FROM app.raw_capture_publications) THEN
    RAISE EXCEPTION 'app.raw_capture_publications holds rows: phase 8 drops only empty tables'
      USING ERRCODE = '55000';
  END IF;
END $$;

DROP TABLE app.sync_dead_letters;
DROP TABLE app.raw_capture_publications;
