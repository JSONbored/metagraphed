-- The Gamma subsystem's event table (migration 0047), dropped (ADR 0029
-- phase 4): app.gamma_events was to hold a structured decode of the Gamma
-- events (GammaMinted, GammaMoved, GammaDepositClosed and the rest) that no
-- producer ever wrote. Its successor is the chain core: chain.events and
-- chain.account_events (0057) hold every event the chain emits, Gamma's among
-- them, and the events and account-events feeds read them there by kind.
-- Nothing reads or writes the app table.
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
  FOREACH name IN ARRAY ARRAY['gamma_events'] LOOP
    EXECUTE format('SELECT EXISTS (SELECT FROM app.%I)', name) INTO held;
    IF held THEN
      RAISE EXCEPTION 'app.% holds rows: only empty tables are dropped', name
        USING ERRCODE = '55000';
    END IF;
  END LOOP;
END $$;

DROP TABLE app.gamma_events;
