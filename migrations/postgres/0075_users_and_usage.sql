-- Users, their usage, quotas and blocks on typed tables (ADR 0029 phase 6).
--
-- The account state came over from D1 in its shape: epoch milliseconds in
-- bigint, days as text, counters and ids as numeric (SQLite's INTEGER and
-- REAL), two sign-in tables whose ids share one range, and usage rows ordered
-- by a preserved D1 rowid. This file moves every row in place onto typed
-- tables, and the application reads and writes only these from here on:
--
--   users                 one row a user, keyed (kind, id): `rpc` for a wallet
--                         sign-in (app.rpc_accounts), `github` for a GitHub
--                         one (app.github_accounts). Every existing id is
--                         kept, and the two kinds keep their own id sequences,
--                         so an OAuth grant, a session or a key that names
--                         (kind, id) names the same user as before.
--   user_blocks           the block ledger (app.api_key_blocks), same ids.
--   usage_daily           requests per user, day and route
--                         (app.api_key_usage_daily).
--   quota_daily           cost units spent per user and day
--                         (app.api_quota_daily). Every cost is a whole number
--                         of units (src/route-cost-weights.ts), so bigint.
--   route_usage_daily     requests per day, route family and cost shape
--                         (app.api_usage_rollup).
--   route_usage_receipts  the rollup writer's batch receipts
--                         (app.api_usage_rollup_batches), the digest as bytes.
--
-- app.account_api_keys stays, and its owner reference moves from
-- app.rpc_accounts to app.users (a key belongs to a wallet user).
--
-- THE ROLLOUT. This file is applied while the previous image still serves and
-- writes the old tables, and that image can be restored after the new one
-- runs. So nothing old is dropped or renamed here, and the two shapes are kept
-- equal both ways until a later change drops the old one:
--
--   * Each old table has a row trigger that applies its change to its new
--     table, and each new table one that applies its change back. A change
--     made by either image is in both shapes when its statement ends. The
--     functions are SECURITY DEFINER, owned by this file's role like every
--     table here, so a writer needs no grant on the other shape at any point
--     of the rollout (grants arrive only after every file has run), and no
--     role but the owner may execute them directly. A mirror write fires the
--     other side's trigger one level down, which returns at once, so a change
--     is applied once in each shape and never echoes back.
--   * Both shapes allocate ids from one sequence per kind: the old tables'
--     own identity sequences, which the serving login already holds, so
--     neither image can hand out an id the other has used.
--   * Both images take the same advisory lock for a usage, quota or rollup
--     row, so while both serve, the two never write one row in opposite
--     orders.
--
-- A usage, quota or block row whose user does not exist (rows imported from
-- the retired Worker database name ids of its own accounts) has nothing to
-- reference, so it stays in its old table only, where the later drop change
-- finds it; this file names how many with a NOTICE. The id sequences are
-- moved past every such id, so no future user inherits one.
SET LOCAL lock_timeout = '10s';

-- No old writer may change a row between the copy below and the triggers
-- that follow it. Readers wait only on the two tables whose key constraint
-- moves, and only for this file's few statements; they are taken first, so
-- no lock is ever upgraded behind a reader.
LOCK TABLE app.account_api_keys, app.rpc_accounts IN ACCESS EXCLUSIVE MODE;
LOCK TABLE app.github_accounts, app.api_key_blocks, app.api_key_usage_daily,
    app.api_quota_daily, app.api_usage_rollup, app.api_usage_rollup_batches
    IN SHARE ROW EXCLUSIVE MODE;

-- The application names these sequences when it allocates an id; refuse a
-- database where they are named otherwise rather than fail every sign-in.
DO $$
BEGIN
  IF pg_catalog.pg_get_serial_sequence('app.rpc_accounts', 'id') IS DISTINCT FROM 'app.rpc_accounts_id_seq'
     OR pg_catalog.pg_get_serial_sequence('app.github_accounts', 'id') IS DISTINCT FROM 'app.github_accounts_id_seq'
     OR pg_catalog.pg_get_serial_sequence('app.api_key_blocks', 'id') IS DISTINCT FROM 'app.api_key_blocks_id_seq' THEN
    RAISE EXCEPTION 'the account id sequences are not the ones this file allocates from'
      USING ERRCODE = '55000';
  END IF;
END;
$$;

CREATE TABLE app.users (
  kind text COLLATE "C" NOT NULL CHECK (kind IN ('rpc', 'github')),
  id bigint NOT NULL CHECK (id > 0),
  ss58 text COLLATE "C" UNIQUE,
  github_user_id bigint UNIQUE CHECK (github_user_id > 0),
  github_login text,
  -- src/api-tiers.ts API_TIERS.
  tier text COLLATE "C" NOT NULL DEFAULT 'free' CHECK (tier IN ('free', 'community', 'paid')),
  created_at timestamptz NOT NULL,
  last_login_at timestamptz,
  PRIMARY KEY (kind, id),
  CHECK (CASE kind
    WHEN 'rpc' THEN ss58 IS NOT NULL AND github_user_id IS NULL AND github_login IS NULL
    ELSE ss58 IS NULL AND github_user_id IS NOT NULL AND github_login IS NOT NULL
  END)
);

CREATE TABLE app.user_blocks (
  id bigint PRIMARY KEY DEFAULT nextval('app.api_key_blocks_id_seq'),
  user_kind text COLLATE "C" NOT NULL,
  user_id bigint NOT NULL,
  -- src/api-key-abuse.ts BLOCK_REASON_CODES.
  reason_code text COLLATE "C" NOT NULL CHECK (reason_code IN (
    'abuse_sustained_ceiling', 'abuse_scraping', 'abuse_key_sharing',
    'abuse_manual', 'billing_unpaid')),
  note text,
  blocked_at timestamptz NOT NULL,
  blocked_by text,
  unblocked_at timestamptz,
  unblocked_note text,
  FOREIGN KEY (user_kind, user_id) REFERENCES app.users (kind, id) ON DELETE CASCADE
);
-- One active block a user; the gate's and the dashboard's lookup, and the
-- list of active blocks the cached blocklist is built from.
CREATE UNIQUE INDEX user_blocks_active ON app.user_blocks (user_kind, user_id)
  WHERE unblocked_at IS NULL;

CREATE TABLE app.usage_daily (
  user_kind text COLLATE "C" NOT NULL,
  user_id bigint NOT NULL,
  day date NOT NULL,
  route text COLLATE "C" NOT NULL,
  request_count bigint NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  rejected_count bigint NOT NULL DEFAULT 0 CHECK (rejected_count >= 0),
  -- A user's own days (the dashboard) lead the key.
  PRIMARY KEY (user_kind, user_id, day, route),
  FOREIGN KEY (user_kind, user_id) REFERENCES app.users (kind, id) ON DELETE CASCADE
);
-- Every user's recent days (the abuse review queue).
CREATE INDEX usage_daily_by_day ON app.usage_daily (day);

CREATE TABLE app.quota_daily (
  user_kind text COLLATE "C" NOT NULL,
  user_id bigint NOT NULL,
  day date NOT NULL,
  units_spent bigint NOT NULL DEFAULT 0 CHECK (units_spent >= 0),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (user_kind, user_id, day),
  FOREIGN KEY (user_kind, user_id) REFERENCES app.users (kind, id) ON DELETE CASCADE
);

CREATE TABLE app.route_usage_daily (
  day date NOT NULL,
  route_family text COLLATE "C" NOT NULL,
  cost_shape text COLLATE "C" NOT NULL,
  request_count bigint NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  keyed_count bigint NOT NULL DEFAULT 0 CHECK (keyed_count >= 0),
  -- The readout sums every family and shape from a day on.
  PRIMARY KEY (day, route_family, cost_shape)
);

CREATE TABLE app.route_usage_receipts (
  batch_id text COLLATE "C" PRIMARY KEY,
  digest bytea NOT NULL CHECK (octet_length(digest) = 32),
  expires_at timestamptz NOT NULL,
  applied boolean NOT NULL DEFAULT false
);
CREATE INDEX route_usage_receipts_expiry ON app.route_usage_receipts (expires_at);

-- THE COPY. Times are exact: a millisecond count is a whole interval of
-- milliseconds from the epoch. A row that moves and cannot be held exactly is
-- refused rather than rounded or guessed, each one named: a count or id that is
-- not a whole number, a tier outside the vocabulary, an unknown block reason, a
-- day that is not a calendar date, or a receipt digest that is not hex.
DO $$
DECLARE
  total bigint;
  listed text[];
BEGIN
  WITH old_row(kind, id, row_label, holds) AS (
    -- Every usage, quota and block row, whether its id is a user's (it
    -- moves), and whether its counts and day can be held exactly.
    SELECT o.account_kind, o.account_id,
           format('app.api_key_usage_daily %s/%s %L %L: request_count %s, rejected_count %s',
                  o.account_kind, o.account_id, o.day, o.route, o.request_count, o.rejected_count),
           o.request_count = trunc(o.request_count)
             AND o.request_count BETWEEN 0 AND 9223372036854775807
             AND o.rejected_count = trunc(o.rejected_count)
             AND o.rejected_count BETWEEN 0 AND 9223372036854775807
             AND CASE WHEN o.day ~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
                   THEN substr(o.day, 9, 2)::int <= extract(day FROM
                     (substr(o.day, 1, 8) || '01')::date + interval '1 month' - interval '1 day')
                   ELSE false END
      FROM app.api_key_usage_daily o
    UNION ALL
    SELECT o.account_kind, o.account_id,
           format('app.api_quota_daily %s/%s %L: units_spent %s',
                  o.account_kind, o.account_id, o.day, o.units_spent),
           o.units_spent = trunc(o.units_spent)
             AND o.units_spent BETWEEN 0 AND 9223372036854775807
             AND CASE WHEN o.day ~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
                   THEN substr(o.day, 9, 2)::int <= extract(day FROM
                     (substr(o.day, 1, 8) || '01')::date + interval '1 month' - interval '1 day')
                   ELSE false END
      FROM app.api_quota_daily o
    UNION ALL
    SELECT o.account_kind, o.account_id,
           format('app.api_key_blocks id %s: reason_code %L', o.id, o.reason_code),
           o.reason_code IN ('abuse_sustained_ceiling', 'abuse_scraping', 'abuse_key_sharing',
                             'abuse_manual', 'billing_unpaid')
      FROM app.api_key_blocks o
  ), held(what) AS (
    SELECT format('app.rpc_accounts id %s: tier %L', id, tier) FROM app.rpc_accounts
     WHERE tier NOT IN ('free', 'community', 'paid')
    UNION ALL
    SELECT format('app.github_accounts id %s: tier %L, github_user_id %s', id, tier, github_user_id)
      FROM app.github_accounts
     WHERE tier NOT IN ('free', 'community', 'paid')
        OR NOT (github_user_id = trunc(github_user_id)
                AND github_user_id BETWEEN 1 AND 9223372036854775807)
    UNION ALL
    SELECT row_label FROM old_row o
     WHERE NOT holds
       AND (EXISTS (SELECT 1 FROM app.rpc_accounts r WHERE o.kind = 'rpc' AND r.id = o.id)
            OR EXISTS (SELECT 1 FROM app.github_accounts g WHERE o.kind = 'github' AND g.id = o.id))
    UNION ALL
    SELECT format('app.api_usage_rollup %L %L %L: request_count %s, keyed_count %s',
                  day, route_family, cost_shape, request_count, keyed_count)
      FROM app.api_usage_rollup
     WHERE NOT (request_count = trunc(request_count)
                AND request_count BETWEEN 0 AND 9223372036854775807
                AND keyed_count = trunc(keyed_count)
                AND keyed_count BETWEEN 0 AND 9223372036854775807
                AND CASE WHEN day ~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
                   THEN substr(day, 9, 2)::int <= extract(day FROM
                     (substr(day, 1, 8) || '01')::date + interval '1 month' - interval '1 day')
                   ELSE false END)
    UNION ALL
    SELECT format('app.api_usage_rollup_batches %L: sha256 %L', batch_id, sha256)
      FROM app.api_usage_rollup_batches
     WHERE sha256 !~ '^[0-9a-fA-F]{64}$'
  )
  SELECT count(*), (array_agg(what ORDER BY what))[1:20] INTO total, listed FROM held;
  IF total > 0 THEN
    RAISE EXCEPTION 'account rows the typed tables cannot hold (%): %', total,
      array_to_string(listed, '; ')
        || CASE WHEN total > 20 THEN format('; and %s more', total - 20) ELSE '' END
      USING ERRCODE = '23514';
  END IF;
END;
$$;

INSERT INTO app.users (kind, id, ss58, tier, created_at, last_login_at)
SELECT 'rpc', id, ss58, tier,
       timestamptz 'epoch' + created_at * interval '1 millisecond',
       timestamptz 'epoch' + last_login_at * interval '1 millisecond'
  FROM app.rpc_accounts;

INSERT INTO app.users (kind, id, github_user_id, github_login, tier, created_at, last_login_at)
SELECT 'github', id, github_user_id::bigint, github_login, tier,
       timestamptz 'epoch' + created_at * interval '1 millisecond',
       timestamptz 'epoch' + last_login_at * interval '1 millisecond'
  FROM app.github_accounts;

-- A usage, quota or block row moves when its id is a user's; the rest stay.
INSERT INTO app.user_blocks (id, user_kind, user_id, reason_code, note, blocked_at,
    blocked_by, unblocked_at, unblocked_note)
SELECT b.id, u.kind, u.id, b.reason_code, b.note,
       timestamptz 'epoch' + b.blocked_at * interval '1 millisecond',
       b.blocked_by,
       timestamptz 'epoch' + b.unblocked_at * interval '1 millisecond',
       b.unblocked_note
  FROM app.api_key_blocks b
  JOIN app.users u ON u.kind = b.account_kind AND u.id = b.account_id;

INSERT INTO app.usage_daily (user_kind, user_id, day, route, request_count, rejected_count)
SELECT u.kind, u.id, o.day::date, o.route, o.request_count::bigint, o.rejected_count::bigint
  FROM app.api_key_usage_daily o
  JOIN app.users u ON u.kind = o.account_kind AND u.id = o.account_id;

INSERT INTO app.quota_daily (user_kind, user_id, day, units_spent, updated_at)
SELECT u.kind, u.id, o.day::date, o.units_spent::bigint,
       timestamptz 'epoch' + o.updated_at * interval '1 millisecond'
  FROM app.api_quota_daily o
  JOIN app.users u ON u.kind = o.account_kind AND u.id = o.account_id;

INSERT INTO app.route_usage_daily (day, route_family, cost_shape, request_count, keyed_count)
SELECT day::date, route_family, cost_shape, request_count::bigint, keyed_count::bigint
  FROM app.api_usage_rollup;

INSERT INTO app.route_usage_receipts (batch_id, digest, expires_at, applied)
SELECT batch_id, decode(sha256, 'hex'),
       timestamptz 'epoch' + expires_at * interval '1 millisecond', applied
  FROM app.api_usage_rollup_batches;

DO $$
DECLARE
  stayed bigint;
BEGIN
  SELECT (SELECT count(*) FROM app.api_key_blocks) - (SELECT count(*) FROM app.user_blocks)
       + (SELECT count(*) FROM app.api_key_usage_daily) - (SELECT count(*) FROM app.usage_daily)
       + (SELECT count(*) FROM app.api_quota_daily) - (SELECT count(*) FROM app.quota_daily)
    INTO stayed;
  IF stayed > 0 THEN
    RAISE NOTICE '% block, usage and quota rows name no user and stay in their old tables', stayed;
  END IF;
END;
$$;

-- A key belongs to a wallet user.
ALTER TABLE app.account_api_keys
  ADD COLUMN account_kind text COLLATE "C" NOT NULL DEFAULT 'rpc' CHECK (account_kind = 'rpc');
ALTER TABLE app.account_api_keys DROP CONSTRAINT account_api_keys_account_id_fkey;
ALTER TABLE app.account_api_keys ADD CONSTRAINT account_api_keys_user_fkey
  FOREIGN KEY (account_kind, account_id) REFERENCES app.users (kind, id) ON DELETE CASCADE;

-- No future user may take an id a row left behind above still names.
DO $$
DECLARE
  account_kind_name text;
  held bigint;
  allocated bigint;
BEGIN
  FOREACH account_kind_name IN ARRAY ARRAY['rpc', 'github'] LOOP
    SELECT max(trunc(account_id))::bigint INTO held FROM (
      SELECT account_id FROM app.api_key_blocks WHERE account_kind = account_kind_name
      UNION ALL
      SELECT account_id FROM app.api_key_usage_daily WHERE account_kind = account_kind_name
      UNION ALL
      SELECT account_id FROM app.api_quota_daily WHERE account_kind = account_kind_name
    ) named
    WHERE account_id BETWEEN 1 AND 9223372036854775806;
    SELECT last_value INTO allocated FROM pg_catalog.pg_sequences
     WHERE schemaname = 'app' AND sequencename = account_kind_name || '_accounts_id_seq';
    IF held > coalesce(allocated, 0) THEN
      PERFORM pg_catalog.setval(
        format('app.%I', account_kind_name || '_accounts_id_seq')::regclass, held, true);
    END IF;
  END LOOP;
END;
$$;

-- THE MIRRORS. An id an old row holds as numeric is a user's only when it is
-- a whole number in bigint's range; any other matches no user.

CREATE FUNCTION app.rpc_accounts_to_users() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.id <> NEW.id) THEN
    DELETE FROM app.users WHERE kind = 'rpc' AND id = OLD.id;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
  INSERT INTO app.users (kind, id, ss58, tier, created_at, last_login_at)
  VALUES ('rpc', NEW.id, NEW.ss58, NEW.tier,
          timestamptz 'epoch' + NEW.created_at * interval '1 millisecond',
          timestamptz 'epoch' + NEW.last_login_at * interval '1 millisecond')
  ON CONFLICT (kind, id) DO UPDATE
    SET ss58 = EXCLUDED.ss58, tier = EXCLUDED.tier,
        created_at = EXCLUDED.created_at, last_login_at = EXCLUDED.last_login_at;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.rpc_accounts_to_users() FROM PUBLIC;
CREATE TRIGGER rpc_accounts_to_users AFTER INSERT OR UPDATE OR DELETE ON app.rpc_accounts
  FOR EACH ROW EXECUTE FUNCTION app.rpc_accounts_to_users();

CREATE FUNCTION app.github_accounts_to_users() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.id <> NEW.id) THEN
    DELETE FROM app.users WHERE kind = 'github' AND id = OLD.id;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
  INSERT INTO app.users (kind, id, github_user_id, github_login, tier, created_at, last_login_at)
  VALUES ('github', NEW.id, NEW.github_user_id::bigint, NEW.github_login, NEW.tier,
          timestamptz 'epoch' + NEW.created_at * interval '1 millisecond',
          timestamptz 'epoch' + NEW.last_login_at * interval '1 millisecond')
  ON CONFLICT (kind, id) DO UPDATE
    SET github_user_id = EXCLUDED.github_user_id, github_login = EXCLUDED.github_login,
        tier = EXCLUDED.tier, created_at = EXCLUDED.created_at,
        last_login_at = EXCLUDED.last_login_at;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.github_accounts_to_users() FROM PUBLIC;
CREATE TRIGGER github_accounts_to_users AFTER INSERT OR UPDATE OR DELETE ON app.github_accounts
  FOR EACH ROW EXECUTE FUNCTION app.github_accounts_to_users();

CREATE FUNCTION app.users_to_accounts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND (OLD.kind, OLD.id) <> (NEW.kind, NEW.id)) THEN
    IF OLD.kind = 'rpc' THEN
      DELETE FROM app.rpc_accounts WHERE id = OLD.id;
    ELSE
      DELETE FROM app.github_accounts WHERE id = OLD.id;
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
  IF NEW.kind = 'rpc' THEN
    INSERT INTO app.rpc_accounts (id, ss58, tier, created_at, last_login_at)
    VALUES (NEW.id, NEW.ss58, NEW.tier,
            floor(extract(epoch FROM NEW.created_at) * 1000)::bigint,
            floor(extract(epoch FROM NEW.last_login_at) * 1000)::bigint)
    ON CONFLICT (id) DO UPDATE
      SET ss58 = EXCLUDED.ss58, tier = EXCLUDED.tier,
          created_at = EXCLUDED.created_at, last_login_at = EXCLUDED.last_login_at;
  ELSE
    INSERT INTO app.github_accounts (id, github_user_id, github_login, tier, created_at, last_login_at)
    VALUES (NEW.id, NEW.github_user_id, NEW.github_login, NEW.tier,
            floor(extract(epoch FROM NEW.created_at) * 1000)::bigint,
            floor(extract(epoch FROM NEW.last_login_at) * 1000)::bigint)
    ON CONFLICT (id) DO UPDATE
      SET github_user_id = EXCLUDED.github_user_id, github_login = EXCLUDED.github_login,
          tier = EXCLUDED.tier, created_at = EXCLUDED.created_at,
          last_login_at = EXCLUDED.last_login_at;
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.users_to_accounts() FROM PUBLIC;
CREATE TRIGGER users_to_accounts AFTER INSERT OR UPDATE OR DELETE ON app.users
  FOR EACH ROW EXECUTE FUNCTION app.users_to_accounts();

CREATE FUNCTION app.api_key_blocks_to_user_blocks() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.id <> NEW.id) THEN
    DELETE FROM app.user_blocks WHERE id = OLD.id;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
  INSERT INTO app.user_blocks (id, user_kind, user_id, reason_code, note, blocked_at,
      blocked_by, unblocked_at, unblocked_note)
  SELECT NEW.id, u.kind, u.id, NEW.reason_code, NEW.note,
         timestamptz 'epoch' + NEW.blocked_at * interval '1 millisecond',
         NEW.blocked_by,
         timestamptz 'epoch' + NEW.unblocked_at * interval '1 millisecond',
         NEW.unblocked_note
    FROM app.users u
   WHERE u.kind = NEW.account_kind
     AND u.id = CASE WHEN NEW.account_id = trunc(NEW.account_id)
                      AND NEW.account_id BETWEEN 1 AND 9223372036854775807
                     THEN NEW.account_id::bigint END
  ON CONFLICT (id) DO UPDATE
    SET user_kind = EXCLUDED.user_kind, user_id = EXCLUDED.user_id,
        reason_code = EXCLUDED.reason_code, note = EXCLUDED.note,
        blocked_at = EXCLUDED.blocked_at, blocked_by = EXCLUDED.blocked_by,
        unblocked_at = EXCLUDED.unblocked_at, unblocked_note = EXCLUDED.unblocked_note;
  -- A row whose user is gone (an update moving it to an id that is no user's)
  -- leaves no stale copy behind.
  IF NOT FOUND THEN
    DELETE FROM app.user_blocks WHERE id = NEW.id;
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.api_key_blocks_to_user_blocks() FROM PUBLIC;
CREATE TRIGGER api_key_blocks_to_user_blocks AFTER INSERT OR UPDATE OR DELETE ON app.api_key_blocks
  FOR EACH ROW EXECUTE FUNCTION app.api_key_blocks_to_user_blocks();

CREATE FUNCTION app.user_blocks_to_api_key_blocks() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.id <> NEW.id) THEN
    DELETE FROM app.api_key_blocks WHERE id = OLD.id;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
  INSERT INTO app.api_key_blocks (id, account_kind, account_id, reason_code, note, blocked_at,
      blocked_by, unblocked_at, unblocked_note)
  VALUES (NEW.id, NEW.user_kind, NEW.user_id, NEW.reason_code, NEW.note,
          floor(extract(epoch FROM NEW.blocked_at) * 1000)::bigint, NEW.blocked_by,
          floor(extract(epoch FROM NEW.unblocked_at) * 1000)::bigint, NEW.unblocked_note)
  ON CONFLICT (id) DO UPDATE
    SET account_kind = EXCLUDED.account_kind, account_id = EXCLUDED.account_id,
        reason_code = EXCLUDED.reason_code, note = EXCLUDED.note,
        blocked_at = EXCLUDED.blocked_at, blocked_by = EXCLUDED.blocked_by,
        unblocked_at = EXCLUDED.unblocked_at, unblocked_note = EXCLUDED.unblocked_note;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.user_blocks_to_api_key_blocks() FROM PUBLIC;
CREATE TRIGGER user_blocks_to_api_key_blocks AFTER INSERT OR UPDATE OR DELETE ON app.user_blocks
  FOR EACH ROW EXECUTE FUNCTION app.user_blocks_to_api_key_blocks();

CREATE FUNCTION app.api_key_usage_daily_to_usage_daily() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  IF TG_OP <> 'INSERT' THEN
    DELETE FROM app.usage_daily
     WHERE user_kind = OLD.account_kind
       AND user_id = CASE WHEN OLD.account_id = trunc(OLD.account_id)
                           AND OLD.account_id BETWEEN 1 AND 9223372036854775807
                          THEN OLD.account_id::bigint END
       AND day = OLD.day::date AND route = OLD.route
       AND (TG_OP = 'DELETE'
            OR (OLD.account_kind, OLD.account_id, OLD.day, OLD.route)
               IS DISTINCT FROM (NEW.account_kind, NEW.account_id, NEW.day, NEW.route));
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
  INSERT INTO app.usage_daily (user_kind, user_id, day, route, request_count, rejected_count)
  SELECT u.kind, u.id, NEW.day::date, NEW.route, NEW.request_count::bigint, NEW.rejected_count::bigint
    FROM app.users u
   WHERE u.kind = NEW.account_kind
     AND u.id = CASE WHEN NEW.account_id = trunc(NEW.account_id)
                      AND NEW.account_id BETWEEN 1 AND 9223372036854775807
                     THEN NEW.account_id::bigint END
  ON CONFLICT (user_kind, user_id, day, route) DO UPDATE
    SET request_count = EXCLUDED.request_count, rejected_count = EXCLUDED.rejected_count;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.api_key_usage_daily_to_usage_daily() FROM PUBLIC;
CREATE TRIGGER api_key_usage_daily_to_usage_daily AFTER INSERT OR UPDATE OR DELETE ON app.api_key_usage_daily
  FOR EACH ROW EXECUTE FUNCTION app.api_key_usage_daily_to_usage_daily();

CREATE FUNCTION app.usage_daily_to_api_key_usage_daily() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE'
     OR (TG_OP = 'UPDATE' AND (OLD.user_kind, OLD.user_id, OLD.day, OLD.route)
                              <> (NEW.user_kind, NEW.user_id, NEW.day, NEW.route)) THEN
    DELETE FROM app.api_key_usage_daily
     WHERE account_kind = OLD.user_kind AND account_id = OLD.user_id
       AND day = to_char(OLD.day, 'YYYY-MM-DD') AND route = OLD.route;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
  INSERT INTO app.api_key_usage_daily (account_kind, account_id, day, route, request_count, rejected_count)
  VALUES (NEW.user_kind, NEW.user_id, to_char(NEW.day, 'YYYY-MM-DD'), NEW.route,
          NEW.request_count, NEW.rejected_count)
  ON CONFLICT (account_kind, account_id, day, route) DO UPDATE
    SET request_count = EXCLUDED.request_count, rejected_count = EXCLUDED.rejected_count;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.usage_daily_to_api_key_usage_daily() FROM PUBLIC;
CREATE TRIGGER usage_daily_to_api_key_usage_daily AFTER INSERT OR UPDATE OR DELETE ON app.usage_daily
  FOR EACH ROW EXECUTE FUNCTION app.usage_daily_to_api_key_usage_daily();

CREATE FUNCTION app.api_quota_daily_to_quota_daily() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  IF TG_OP <> 'INSERT' THEN
    DELETE FROM app.quota_daily
     WHERE user_kind = OLD.account_kind
       AND user_id = CASE WHEN OLD.account_id = trunc(OLD.account_id)
                           AND OLD.account_id BETWEEN 1 AND 9223372036854775807
                          THEN OLD.account_id::bigint END
       AND day = OLD.day::date
       AND (TG_OP = 'DELETE'
            OR (OLD.account_kind, OLD.account_id, OLD.day)
               IS DISTINCT FROM (NEW.account_kind, NEW.account_id, NEW.day));
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
  INSERT INTO app.quota_daily (user_kind, user_id, day, units_spent, updated_at)
  SELECT u.kind, u.id, NEW.day::date, NEW.units_spent::bigint,
         timestamptz 'epoch' + NEW.updated_at * interval '1 millisecond'
    FROM app.users u
   WHERE u.kind = NEW.account_kind
     AND u.id = CASE WHEN NEW.account_id = trunc(NEW.account_id)
                      AND NEW.account_id BETWEEN 1 AND 9223372036854775807
                     THEN NEW.account_id::bigint END
  ON CONFLICT (user_kind, user_id, day) DO UPDATE
    SET units_spent = EXCLUDED.units_spent, updated_at = EXCLUDED.updated_at;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.api_quota_daily_to_quota_daily() FROM PUBLIC;
CREATE TRIGGER api_quota_daily_to_quota_daily AFTER INSERT OR UPDATE OR DELETE ON app.api_quota_daily
  FOR EACH ROW EXECUTE FUNCTION app.api_quota_daily_to_quota_daily();

CREATE FUNCTION app.quota_daily_to_api_quota_daily() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE'
     OR (TG_OP = 'UPDATE' AND (OLD.user_kind, OLD.user_id, OLD.day)
                              <> (NEW.user_kind, NEW.user_id, NEW.day)) THEN
    DELETE FROM app.api_quota_daily
     WHERE account_kind = OLD.user_kind AND account_id = OLD.user_id
       AND day = to_char(OLD.day, 'YYYY-MM-DD');
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
  INSERT INTO app.api_quota_daily (account_kind, account_id, day, units_spent, updated_at)
  VALUES (NEW.user_kind, NEW.user_id, to_char(NEW.day, 'YYYY-MM-DD'), NEW.units_spent,
          floor(extract(epoch FROM NEW.updated_at) * 1000)::bigint)
  ON CONFLICT (account_kind, account_id, day) DO UPDATE
    SET units_spent = EXCLUDED.units_spent, updated_at = EXCLUDED.updated_at;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.quota_daily_to_api_quota_daily() FROM PUBLIC;
CREATE TRIGGER quota_daily_to_api_quota_daily AFTER INSERT OR UPDATE OR DELETE ON app.quota_daily
  FOR EACH ROW EXECUTE FUNCTION app.quota_daily_to_api_quota_daily();

CREATE FUNCTION app.api_usage_rollup_to_route_usage_daily() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE'
     OR (TG_OP = 'UPDATE' AND (OLD.day, OLD.route_family, OLD.cost_shape)
                              <> (NEW.day, NEW.route_family, NEW.cost_shape)) THEN
    DELETE FROM app.route_usage_daily
     WHERE day = OLD.day::date AND route_family = OLD.route_family AND cost_shape = OLD.cost_shape;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
  INSERT INTO app.route_usage_daily (day, route_family, cost_shape, request_count, keyed_count)
  VALUES (NEW.day::date, NEW.route_family, NEW.cost_shape,
          NEW.request_count::bigint, NEW.keyed_count::bigint)
  ON CONFLICT (day, route_family, cost_shape) DO UPDATE
    SET request_count = EXCLUDED.request_count, keyed_count = EXCLUDED.keyed_count;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.api_usage_rollup_to_route_usage_daily() FROM PUBLIC;
CREATE TRIGGER api_usage_rollup_to_route_usage_daily AFTER INSERT OR UPDATE OR DELETE ON app.api_usage_rollup
  FOR EACH ROW EXECUTE FUNCTION app.api_usage_rollup_to_route_usage_daily();

CREATE FUNCTION app.route_usage_daily_to_api_usage_rollup() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE'
     OR (TG_OP = 'UPDATE' AND (OLD.day, OLD.route_family, OLD.cost_shape)
                              <> (NEW.day, NEW.route_family, NEW.cost_shape)) THEN
    DELETE FROM app.api_usage_rollup
     WHERE day = to_char(OLD.day, 'YYYY-MM-DD') AND route_family = OLD.route_family
       AND cost_shape = OLD.cost_shape;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
  INSERT INTO app.api_usage_rollup (day, route_family, cost_shape, request_count, keyed_count)
  VALUES (to_char(NEW.day, 'YYYY-MM-DD'), NEW.route_family, NEW.cost_shape,
          NEW.request_count, NEW.keyed_count)
  ON CONFLICT (day, route_family, cost_shape) DO UPDATE
    SET request_count = EXCLUDED.request_count, keyed_count = EXCLUDED.keyed_count;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.route_usage_daily_to_api_usage_rollup() FROM PUBLIC;
CREATE TRIGGER route_usage_daily_to_api_usage_rollup AFTER INSERT OR UPDATE OR DELETE ON app.route_usage_daily
  FOR EACH ROW EXECUTE FUNCTION app.route_usage_daily_to_api_usage_rollup();

CREATE FUNCTION app.api_usage_rollup_batches_to_route_usage_receipts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.batch_id <> NEW.batch_id) THEN
    DELETE FROM app.route_usage_receipts WHERE batch_id = OLD.batch_id;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
  INSERT INTO app.route_usage_receipts (batch_id, digest, expires_at, applied)
  VALUES (NEW.batch_id, decode(NEW.sha256, 'hex'),
          timestamptz 'epoch' + NEW.expires_at * interval '1 millisecond', NEW.applied)
  ON CONFLICT (batch_id) DO UPDATE
    SET digest = EXCLUDED.digest, expires_at = EXCLUDED.expires_at, applied = EXCLUDED.applied;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.api_usage_rollup_batches_to_route_usage_receipts() FROM PUBLIC;
CREATE TRIGGER api_usage_rollup_batches_to_route_usage_receipts
  AFTER INSERT OR UPDATE OR DELETE ON app.api_usage_rollup_batches
  FOR EACH ROW EXECUTE FUNCTION app.api_usage_rollup_batches_to_route_usage_receipts();

CREATE FUNCTION app.route_usage_receipts_to_api_usage_rollup_batches() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.batch_id <> NEW.batch_id) THEN
    DELETE FROM app.api_usage_rollup_batches WHERE batch_id = OLD.batch_id;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
  INSERT INTO app.api_usage_rollup_batches (batch_id, sha256, expires_at, applied)
  VALUES (NEW.batch_id, encode(NEW.digest, 'hex'),
          floor(extract(epoch FROM NEW.expires_at) * 1000)::bigint, NEW.applied)
  ON CONFLICT (batch_id) DO UPDATE
    SET sha256 = EXCLUDED.sha256, expires_at = EXCLUDED.expires_at, applied = EXCLUDED.applied;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.route_usage_receipts_to_api_usage_rollup_batches() FROM PUBLIC;
CREATE TRIGGER route_usage_receipts_to_api_usage_rollup_batches
  AFTER INSERT OR UPDATE OR DELETE ON app.route_usage_receipts
  FOR EACH ROW EXECUTE FUNCTION app.route_usage_receipts_to_api_usage_rollup_batches();
