-- The child-key detail's four application tables (migration 0054) and the
-- conviction locks' (0045), dropped (ADR 0029 phase 3): app.childkey_takes,
-- app.pending_child_keys, app.childkey_thresholds, app.child_keys_history
-- and app.stake_locks. Their successors are the state schema's
-- state.childkey_takes, state.pending_child_keys, state.childkey_thresholds,
-- state.child_keys (0070, 0073) and state.stake_locks (0073), which the
-- child-key and locks routes read once the producer has observed each
-- family, answering no rows before it. Nothing ever wrote the app tables, and
-- their last readers, the fallback stores, are deleted.
--
-- Emptiness is checked here, at apply, by the database itself rather than by
-- an earlier reading: a table holding a row refuses the whole file, which
-- rolls back with nothing dropped, and the bootstrap names it. Dropping stored
-- data is a different change with its own approval.
SET LOCAL lock_timeout = '10s';

DO $$
DECLARE
  name text;
  held boolean;
BEGIN
  FOREACH name IN ARRAY ARRAY[
    'childkey_takes', 'pending_child_keys', 'childkey_thresholds',
    'child_keys_history', 'stake_locks'
  ] LOOP
    EXECUTE format('SELECT EXISTS (SELECT FROM app.%I)', name) INTO held;
    IF held THEN
      RAISE EXCEPTION 'app.% holds rows: only empty tables are dropped', name
        USING ERRCODE = '55000';
    END IF;
  END LOOP;
END $$;

DROP TABLE app.childkey_takes;
DROP TABLE app.pending_child_keys;
DROP TABLE app.childkey_thresholds;
DROP TABLE app.child_keys_history;
DROP TABLE app.stake_locks;
