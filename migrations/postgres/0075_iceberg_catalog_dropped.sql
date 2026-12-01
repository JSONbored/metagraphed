-- The lakehouse's Iceberg catalog tables, dropped (ADR 0029 phase 8):
-- app.iceberg_catalog_tables and app.iceberg_catalog_namespaces held the
-- decoder's R2 catalog, which retired with the lakehouse; their last reader,
-- the D1 metadata snapshot script, is deleted. Neither has a successor.
--
-- Phase 8 drops only empty tables, and emptiness is checked here, at apply,
-- by the database itself rather than by an earlier reading: a table holding
-- a row refuses the whole file, which rolls back with nothing dropped, and
-- the bootstrap names it. Dropping stored data is a different change with its
-- own approval.
SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
  IF EXISTS (SELECT FROM app.iceberg_catalog_tables) THEN
    RAISE EXCEPTION 'app.iceberg_catalog_tables holds rows: phase 8 drops only empty tables'
      USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT FROM app.iceberg_catalog_namespaces) THEN
    RAISE EXCEPTION 'app.iceberg_catalog_namespaces holds rows: phase 8 drops only empty tables'
      USING ERRCODE = '55000';
  END IF;
END $$;

-- The tables' foreign key names the namespaces, so they go first.
DROP TABLE app.iceberg_catalog_tables;
DROP TABLE app.iceberg_catalog_namespaces;
