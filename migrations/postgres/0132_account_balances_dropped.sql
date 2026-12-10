-- The retired account balance copy (migration 0014): app.account_balances
-- and its pass ledger app.account_balances_passes, dropped with their rows.
-- Its sync lane retired, and the balance route and the holder ranking answer
-- from the chain-derived state tables (state.balances, state.balance_days);
-- no code, view, function or trigger outside these tables' own names them,
-- and no native source declares them.
--
-- The rows are dropped only where the typed state already holds what they
-- served: every account with a positive balance in the copy's newest pass
-- (its newest completed pass, else its newest capture) has a row in
-- state.balances, or a newest day in state.balance_days closed at zero on or
-- after that pass, for an account the chain has since reaped (a positive
-- day is history and vouches for nothing). The copy keys accounts by SS58
-- text and the state tables by the 32-byte public key, so each address is
-- decoded here (base58, the generic Substrate prefix 42, 35 bytes); one that
-- does not decode counts as uncovered. Anything the guard cannot vouch for aborts the whole file
-- with nothing dropped. A database whose copy is empty, or already gone, has
-- nothing to vouch for.
--
-- Each table's own triggers (0041's export revision owner) go with it, and
-- the export family's revision row is removed so the ledger names no family
-- that has no table; ops.export_revisions follows by its own trigger (0086).
-- Idempotent: a table already gone is skipped. A dependent object this file
-- does not know about refuses the whole file, since nothing here cascades.
SET LOCAL lock_timeout = '10s';

DO $$
DECLARE
  alphabet constant text :=
    '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  newest bigint;
  address text;
  value numeric;
  digit integer;
  raw bytea;
  n integer;
  uncovered bigint := 0;
  first_uncovered text;
BEGIN
  IF to_regclass('app.account_balances') IS NULL THEN
    RETURN;
  END IF;
  -- No writer may add a row between the check and the drop.
  LOCK TABLE app.account_balances IN ACCESS EXCLUSIVE MODE;
  IF to_regclass('app.account_balances_passes') IS NOT NULL THEN
    LOCK TABLE app.account_balances_passes IN ACCESS EXCLUSIVE MODE;
    SELECT max(captured_at) INTO newest
    FROM app.account_balances_passes
    WHERE completed_at IS NOT NULL;
  END IF;
  IF newest IS NULL THEN
    SELECT max(captured_at) INTO newest FROM app.account_balances;
  END IF;
  IF newest IS NULL OR NOT EXISTS (
    SELECT 1 FROM app.account_balances
    WHERE captured_at = newest AND free_tao + reserved_tao > 0
  ) THEN
    RETURN;
  END IF;
  IF to_regclass('state.balances') IS NULL
     OR to_regclass('state.balance_days') IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = format(
      'the newest account balance pass (captured_at %s) holds balances, but '
      'the typed balance state is absent; nothing is dropped', newest);
  END IF;
  FOR address IN
    SELECT ss58 FROM app.account_balances
    WHERE captured_at = newest AND free_tao + reserved_tao > 0
    ORDER BY ss58
  LOOP
    raw := NULL;
    IF length(address) = 48 THEN
      value := 0;
      FOR n IN 1..48 LOOP
        digit := strpos(alphabet, substr(address, n, 1)) - 1;
        EXIT WHEN digit < 0;
        value := value * 58 + digit;
      END LOOP;
      IF digit >= 0 THEN
        raw := decode(repeat('00', 35), 'hex');
        FOR n IN REVERSE 34..0 LOOP
          raw := set_byte(raw, n, mod(value, 256)::integer);
          value := div(value, 256);
        END LOOP;
        -- Prefix 42, then the key, then a two-byte checksum.
        IF value <> 0 OR get_byte(raw, 0) <> 42 THEN
          raw := NULL;
        ELSE
          raw := substring(raw FROM 2 FOR 32);
        END IF;
      END IF;
    END IF;
    IF raw IS NULL
       OR NOT (
         EXISTS (SELECT 1 FROM state.balances WHERE account = raw)
         -- A reaped account: its newest day closed at zero, on or after the
         -- pass that saw it funded. A positive newest day is history, not a
         -- reap, and vouches for nothing.
         OR EXISTS (
           SELECT 1 FROM (
             SELECT d.day, d.free, d.reserved FROM state.balance_days d
             WHERE d.account = raw
             ORDER BY d.day DESC
             LIMIT 1
           ) newest_day
           WHERE newest_day.free = 0 AND newest_day.reserved = 0
             AND newest_day.day >= (to_timestamp(newest / 1000.0) AT TIME ZONE 'UTC')::date
         )
       ) THEN
      uncovered := uncovered + 1;
      first_uncovered := coalesce(first_uncovered, address);
    END IF;
  END LOOP;
  IF uncovered > 0 THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = format(
      '%s accounts of the newest account balance pass (captured_at %s) have '
      'no typed balance, first %s; nothing is dropped',
      uncovered, newest, first_uncovered);
  END IF;
END $$;

DROP TABLE IF EXISTS app.account_balances;
DROP TABLE IF EXISTS app.account_balances_passes;

DO $$
BEGIN
  IF to_regclass('app.native_export_revisions') IS NOT NULL THEN
    DELETE FROM app.native_export_revisions WHERE family = 'account_balances';
  END IF;
END $$;
