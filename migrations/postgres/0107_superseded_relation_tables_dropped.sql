-- The relation tables the state schema superseded, dropped while empty:
-- app.limit_orders and app.limit_order_events (0050), app.evm_associations
-- (0051) and app.multisigs (0055). Their engine writers never landed, and
-- their readers answer from the chain-derived state relations (0095):
-- state.evm_associations, and the LimitOrders and Multisig relation events
-- the chain core's trigger derives. Nothing writes them (the state-snapshots
-- route keeps evm-associations as state ranges, src/pg-state-snapshot.ts),
-- no code, view, function or trigger names them, and no native source
-- declares them. app.proxies, which 0055 also created, is still written by
-- the state-snapshots lane and stays.
--
-- Emptiness is checked here, at apply, by the database itself rather than by
-- an earlier reading: a table holding a row refuses the whole file, which
-- rolls back with nothing dropped, and the bootstrap names it. Dropping stored
-- data is a different change with its own approval. Idempotent: a table
-- already gone is skipped. A dependent object this file does not know about
-- refuses the whole file too, since nothing here cascades.
SET LOCAL lock_timeout = '10s';

DO $$
DECLARE
  name text;
  held boolean;
BEGIN
  FOREACH name IN ARRAY ARRAY['evm_associations', 'limit_order_events', 'limit_orders', 'multisigs'] LOOP
    IF to_regclass(format('app.%I', name)) IS NOT NULL THEN
      EXECUTE format('SELECT EXISTS (SELECT FROM app.%I)', name) INTO held;
      IF held THEN
        RAISE EXCEPTION 'app.% holds rows: only empty tables are dropped', name
          USING ERRCODE = '55000';
      END IF;
    END IF;
  END LOOP;
END $$;

DROP TABLE IF EXISTS app.evm_associations;
DROP TABLE IF EXISTS app.limit_order_events;
DROP TABLE IF EXISTS app.limit_orders;
DROP TABLE IF EXISTS app.multisigs;
