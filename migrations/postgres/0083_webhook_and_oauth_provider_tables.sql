-- Change-feed webhooks and the OAuth provider's state on typed tables (ADR
-- 0029 phase 6). Both lived in the generic key-value table auth.kv_entries:
--
--   'control'        webhooks:sub:<id>                    a subscription
--   'control'        webhooks:delivery:<id>:<event id>    one delivery outcome
--   'oauth-provider' client:<client id>                   a registered client
--   'oauth-provider' grant:<user id>:<grant id>           a grant
--   'oauth-provider' token:<user id>:<grant id>:<token id> an access token
--
-- Each form moves to its own table here, every row held now is copied in place,
-- and the rows stay where they were: the previous image keeps serving between
-- this file and the pin of the image that reads the new tables, and a revert
-- restores it. Until the later change that drops them, a row trigger on
-- auth.kv_entries applies every write the previous image makes of these forms
-- to the new tables, so they stay complete. The new image writes only the new
-- tables; their deletions alone are applied back to auth.kv_entries, so a
-- revert serves the rows as they stood at the pin less what was deleted since.
-- Every other key -- the provider's replay markers, the dispatch watermark,
-- pending sign-ins -- stays in auth.kv_entries, which both images keep reading.
--
-- Expiry: auth.kv_entries.expires_at is epoch SECONDS (src/pg-kv.ts), a row
-- past it is absent to every reader, and nothing ever deletes one. Here it is
-- `expires_at timestamptz`, read the same way, and a row already past it is not
-- copied.
--
-- The trigger's functions run as this file's role (SECURITY DEFINER), so the
-- previous image's login writes auth.kv_entries exactly as it did and needs no
-- grant on these tables at any point of the rollout. No role but the owner may
-- execute them. The copy below and the trigger convert through the same
-- function; the copy refuses the whole file on a row it cannot convert, so
-- nothing is lost silently, and the trigger never fails the previous image's
-- write -- a row it cannot convert is the one the new image would refuse too,
-- and it is named in a warning instead.
SET LOCAL lock_timeout = '10s';

-- A change-feed subscription (POST /api/v1/webhooks/subscriptions). The secret
-- signs every delivery (HMAC-SHA256 keyed by it) and authenticates the
-- subscription's DELETE, so it is kept as given and is never logged or
-- returned after creation. A facet left out of the filters is NULL; an empty
-- array is a facet that allows nothing. A subscription lapses 180 days after it
-- was created; nothing renews it.
CREATE TABLE app.webhook_subscriptions (
  id uuid PRIMARY KEY,
  url text NOT NULL CHECK (url <> '' AND octet_length(url) <= 8192),
  filter_netuids integer[] CHECK (
    filter_netuids IS NULL OR (
      cardinality(filter_netuids) <= 64
      AND array_position(filter_netuids, NULL) IS NULL
      AND 0 <= ALL (filter_netuids) AND 65535 >= ALL (filter_netuids))),
  filter_kinds text[] CHECK (
    filter_kinds IS NULL OR (
      cardinality(filter_kinds) <= 8
      AND filter_kinds <@ ARRAY['artifacts', 'subnets']::text[])),
  signing_secret text NOT NULL CHECK (
    signing_secret <> '' AND char_length(signing_secret) <= 256),
  created_at timestamptz NOT NULL,
  -- The last delivery that reached the subscriber, stamped by the consumer.
  last_delivered_at timestamptz,
  expires_at timestamptz NOT NULL
);

-- The cleanup deletes lapsed subscriptions oldest first.
CREATE INDEX webhook_subscriptions_by_expiry
  ON app.webhook_subscriptions (expires_at);

-- The newest outcome of one event's delivery to one subscriber: reporting for
-- the subscription's status, never queue state (the queue schedules retries).
-- `state` is the disposition: delivered, pending (scheduled for another
-- attempt, at next_attempt_at) or dead. A record lapses 180 days after it was
-- last written, and goes with its subscription.
CREATE TABLE app.webhook_deliveries (
  subscription_id uuid NOT NULL
    REFERENCES app.webhook_subscriptions (id) ON DELETE CASCADE,
  -- The content-addressed event id: the first 16 bytes of the SHA-256 of the
  -- event body (32 hex characters on the wire).
  event_id bytea NOT NULL CHECK (octet_length(event_id) = 16),
  state text NOT NULL CHECK (state IN ('delivered', 'pending', 'dead')),
  attempts integer NOT NULL CHECK (attempts >= 1),
  reason text,
  status_code smallint,
  last_attempt_at timestamptz NOT NULL,
  next_attempt_at timestamptz CHECK (state = 'pending' OR next_attempt_at IS NULL),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (subscription_id, event_id)
);

-- A subscription's status reads its most recent outcomes.
CREATE INDEX webhook_deliveries_recent
  ON app.webhook_deliveries (subscription_id, last_attempt_at DESC);
-- The cleanup deletes lapsed records oldest first.
CREATE INDEX webhook_deliveries_by_expiry
  ON app.webhook_deliveries (expires_at);

-- The OAuth provider's own records (@cloudflare/workers-oauth-provider, through
-- src/pg-oauth-kv.ts): the key's parts as columns and the provider's JSON value
-- whole, so its crypto, value formats and expiry stay its own. `expires_at` is
-- the expiry the provider asked for, NULL for none. The primary keys answer
-- every list the provider makes -- all clients, all grants, one user's grants,
-- all tokens, one grant's tokens -- in key order. No foreign keys: the provider
-- owns its references, and its purge finds the orphans a foreign key would
-- forbid (a token outliving its grant).
CREATE TABLE app.oauth_provider_clients (
  client_id text COLLATE "C" PRIMARY KEY CHECK (
    client_id <> '' AND octet_length(client_id) <= 505),
  value jsonb NOT NULL CHECK (jsonb_typeof(value) = 'object'),
  expires_at timestamptz
);

CREATE TABLE app.oauth_provider_grants (
  user_id text COLLATE "C" NOT NULL CHECK (
    user_id <> '' AND strpos(user_id, ':') = 0),
  grant_id text COLLATE "C" NOT NULL CHECK (
    grant_id <> '' AND strpos(grant_id, ':') = 0),
  value jsonb NOT NULL CHECK (jsonb_typeof(value) = 'object'),
  expires_at timestamptz,
  PRIMARY KEY (user_id, grant_id),
  CHECK (octet_length(user_id) + octet_length(grant_id) <= 505)
);

CREATE TABLE app.oauth_provider_tokens (
  user_id text COLLATE "C" NOT NULL CHECK (
    user_id <> '' AND strpos(user_id, ':') = 0),
  grant_id text COLLATE "C" NOT NULL CHECK (
    grant_id <> '' AND strpos(grant_id, ':') = 0),
  token_id text COLLATE "C" NOT NULL CHECK (
    token_id <> '' AND strpos(token_id, ':') = 0),
  value jsonb NOT NULL CHECK (jsonb_typeof(value) = 'object'),
  expires_at timestamptz,
  PRIMARY KEY (user_id, grant_id, token_id),
  CHECK (octet_length(user_id) + octet_length(grant_id)
    + octet_length(token_id) <= 504)
);

-- One auth.kv_entries row of a moved form, applied to its table. A key of any
-- other form is left alone. A delivery whose subscription is gone is dropped,
-- as its subscription's own status could no longer be read.
CREATE FUNCTION app.kv_forward_put(
  p_namespace text, p_key bytea, p_value bytea, p_expires_at bigint)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  k text := convert_from(p_key, 'UTF8');
  v jsonb;
  parts text[];
  expiry timestamptz := to_timestamp(p_expires_at);
BEGIN
  IF p_namespace = 'control' THEN
    IF k ~ '^webhooks:sub:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      v := convert_from(p_value, 'UTF8')::jsonb;
      INSERT INTO app.webhook_subscriptions (
        id, url, filter_netuids, filter_kinds, signing_secret, created_at,
        expires_at)
      VALUES (
        substr(k, 14)::uuid,
        v ->> 'url',
        CASE WHEN jsonb_typeof(v -> 'filters' -> 'netuids') = 'array' THEN
          ARRAY(SELECT e::integer FROM jsonb_array_elements_text(
            v -> 'filters' -> 'netuids') WITH ORDINALITY AS t (e, n) ORDER BY n)
        END,
        CASE WHEN jsonb_typeof(v -> 'filters' -> 'kinds') = 'array' THEN
          ARRAY(SELECT e FROM jsonb_array_elements_text(
            v -> 'filters' -> 'kinds') WITH ORDINALITY AS t (e, n) ORDER BY n)
        END,
        v ->> 'secret',
        (v ->> 'created_at')::timestamptz,
        -- Every subscription was written with its lapse; a row without one
        -- lapses as a new one would.
        coalesce(expiry, (v ->> 'created_at')::timestamptz + interval '180 days'))
      ON CONFLICT (id) DO UPDATE SET
        url = excluded.url,
        filter_netuids = excluded.filter_netuids,
        filter_kinds = excluded.filter_kinds,
        signing_secret = excluded.signing_secret,
        created_at = excluded.created_at,
        expires_at = excluded.expires_at;
    ELSIF k ~ '^webhooks:delivery:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{32}$' THEN
      v := convert_from(p_value, 'UTF8')::jsonb;
      INSERT INTO app.webhook_deliveries (
        subscription_id, event_id, state, attempts, reason, status_code,
        last_attempt_at, next_attempt_at, expires_at)
      SELECT
        substr(k, 19, 36)::uuid,
        decode(substr(k, 56), 'hex'),
        v ->> 'state',
        (v ->> 'round')::integer,
        v ->> 'reason',
        (v ->> 'status_code')::smallint,
        (v ->> 'last_attempt_at')::timestamptz,
        (v ->> 'next_attempt_at')::timestamptz,
        coalesce(expiry, (v ->> 'last_attempt_at')::timestamptz + interval '180 days')
      WHERE EXISTS (
        SELECT FROM app.webhook_subscriptions s
        WHERE s.id = substr(k, 19, 36)::uuid)
      ON CONFLICT (subscription_id, event_id) DO UPDATE SET
        state = excluded.state,
        attempts = excluded.attempts,
        reason = excluded.reason,
        status_code = excluded.status_code,
        last_attempt_at = excluded.last_attempt_at,
        next_attempt_at = excluded.next_attempt_at,
        expires_at = excluded.expires_at;
      IF v ->> 'state' = 'delivered' THEN
        UPDATE app.webhook_subscriptions
        SET last_delivered_at = greatest(
          last_delivered_at, (v ->> 'last_attempt_at')::timestamptz)
        WHERE id = substr(k, 19, 36)::uuid;
      END IF;
    END IF;
  ELSIF p_namespace = 'oauth-provider' THEN
    IF k ~ '^client:.' THEN
      INSERT INTO app.oauth_provider_clients (client_id, value, expires_at)
      VALUES (substr(k, 8), convert_from(p_value, 'UTF8')::jsonb, expiry)
      ON CONFLICT (client_id) DO UPDATE SET
        value = excluded.value, expires_at = excluded.expires_at;
    ELSIF k ~ '^grant:[^:]+:[^:]+$' THEN
      parts := string_to_array(k, ':');
      INSERT INTO app.oauth_provider_grants (user_id, grant_id, value, expires_at)
      VALUES (parts[2], parts[3], convert_from(p_value, 'UTF8')::jsonb, expiry)
      ON CONFLICT (user_id, grant_id) DO UPDATE SET
        value = excluded.value, expires_at = excluded.expires_at;
    ELSIF k ~ '^token:[^:]+:[^:]+:[^:]+$' THEN
      parts := string_to_array(k, ':');
      INSERT INTO app.oauth_provider_tokens (
        user_id, grant_id, token_id, value, expires_at)
      VALUES (
        parts[2], parts[3], parts[4], convert_from(p_value, 'UTF8')::jsonb,
        expiry)
      ON CONFLICT (user_id, grant_id, token_id) DO UPDATE SET
        value = excluded.value, expires_at = excluded.expires_at;
    END IF;
  END IF;
END
$$;

-- The deletion of one auth.kv_entries row of a moved form, applied to its
-- table. A subscription takes its delivery records with it, and a grant its
-- tokens: the provider deletes a grant only in revoking it, after its tokens,
-- so a token this image minted for a grant the previous image revoked goes
-- with the grant rather than outliving it.
CREATE FUNCTION app.kv_forward_delete(p_namespace text, p_key bytea)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  k text := convert_from(p_key, 'UTF8');
  parts text[];
BEGIN
  IF p_namespace = 'control' THEN
    IF k ~ '^webhooks:sub:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      DELETE FROM app.webhook_subscriptions WHERE id = substr(k, 14)::uuid;
    ELSIF k ~ '^webhooks:delivery:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{32}$' THEN
      DELETE FROM app.webhook_deliveries
      WHERE subscription_id = substr(k, 19, 36)::uuid
        AND event_id = decode(substr(k, 56), 'hex');
    END IF;
  ELSIF p_namespace = 'oauth-provider' THEN
    IF k ~ '^client:.' THEN
      DELETE FROM app.oauth_provider_clients WHERE client_id = substr(k, 8);
    ELSIF k ~ '^grant:[^:]+:[^:]+$' THEN
      parts := string_to_array(k, ':');
      DELETE FROM app.oauth_provider_grants
      WHERE user_id = parts[2] AND grant_id = parts[3];
      DELETE FROM app.oauth_provider_tokens
      WHERE user_id = parts[2] AND grant_id = parts[3];
    ELSIF k ~ '^token:[^:]+:[^:]+:[^:]+$' THEN
      parts := string_to_array(k, ':');
      DELETE FROM app.oauth_provider_tokens
      WHERE user_id = parts[2] AND grant_id = parts[3] AND token_id = parts[4];
    END IF;
  END IF;
END
$$;

-- The row trigger: each write of a moved form, applied to its table in a
-- subtransaction that never fails the write itself.
CREATE FUNCTION app.kv_entries_forward()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  BEGIN
    IF TG_OP = 'DELETE' THEN
      PERFORM app.kv_forward_delete(OLD.namespace, OLD.key);
    ELSE
      IF TG_OP = 'UPDATE' THEN
        IF OLD.namespace <> NEW.namespace OR OLD.key <> NEW.key THEN
          PERFORM app.kv_forward_delete(OLD.namespace, OLD.key);
        END IF;
      END IF;
      PERFORM app.kv_forward_put(
        NEW.namespace, NEW.key, NEW.value, NEW.expires_at);
    END IF;
  EXCEPTION WHEN OTHERS THEN
    -- SQLERRM names the constraint or the conversion; a refused row's values,
    -- the signing secret among them, are only in the detail, never raised.
    RAISE WARNING 'auth.kv_entries % of a moved key form was not applied (%): %',
      TG_OP, SQLSTATE, SQLERRM;
  END;
  RETURN NULL;
END
$$;

-- The other direction, deletions only: a subscription, client, grant or
-- token the new image deletes leaves auth.kv_entries too, so a revert never
-- brings back an unsubscribed endpoint or a revoked sign-in. Rows the new
-- image creates or rewrites are not written back; a revert serves them as
-- they stood at the pin. The trigger's arguments are the namespace, the key
-- prefix and the key's columns. A deletion here never fails over its KV row.
CREATE FUNCTION app.kv_entries_unwind()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  old_row jsonb := to_jsonb(OLD);
  kv_key text := TG_ARGV[1];
BEGIN
  BEGIN
    FOR i IN 2 .. TG_NARGS - 1 LOOP
      kv_key := kv_key || CASE WHEN i > 2 THEN ':' ELSE '' END
        || (old_row ->> TG_ARGV[i]);
    END LOOP;
    DELETE FROM auth.kv_entries
    WHERE namespace = TG_ARGV[0] AND key = convert_to(kv_key, 'UTF8');
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING '% deletion was not applied to auth.kv_entries (%): %',
      TG_TABLE_NAME, SQLSTATE, SQLERRM;
  END;
  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION app.kv_forward_put(text, bytea, bytea, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.kv_forward_delete(text, bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.kv_entries_forward() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.kv_entries_unwind() FROM PUBLIC;

CREATE TRIGGER webhook_subscriptions_unwind
  AFTER DELETE ON app.webhook_subscriptions
  FOR EACH ROW EXECUTE FUNCTION app.kv_entries_unwind('control', 'webhooks:sub:', 'id');
CREATE TRIGGER oauth_provider_clients_unwind
  AFTER DELETE ON app.oauth_provider_clients
  FOR EACH ROW EXECUTE FUNCTION app.kv_entries_unwind(
    'oauth-provider', 'client:', 'client_id');
CREATE TRIGGER oauth_provider_grants_unwind
  AFTER DELETE ON app.oauth_provider_grants
  FOR EACH ROW EXECUTE FUNCTION app.kv_entries_unwind(
    'oauth-provider', 'grant:', 'user_id', 'grant_id');
CREATE TRIGGER oauth_provider_tokens_unwind
  AFTER DELETE ON app.oauth_provider_tokens
  FOR EACH ROW EXECUTE FUNCTION app.kv_entries_unwind(
    'oauth-provider', 'token:', 'user_id', 'grant_id', 'token_id');

-- Only the two namespaces' writes reach the function, and of 'control' only
-- the keys under 'webhooks:' (the bytes below). A WHEN clause may name only the
-- row its event has, so each event has its own trigger.
CREATE TRIGGER kv_entries_forward_insert
  AFTER INSERT ON auth.kv_entries
  FOR EACH ROW
  WHEN (NEW.namespace = 'oauth-provider'
    OR (NEW.namespace = 'control'
      AND substring(NEW.key FROM 1 FOR 9) = '\x776562686f6f6b733a'::bytea))
  EXECUTE FUNCTION app.kv_entries_forward();

CREATE TRIGGER kv_entries_forward_update
  AFTER UPDATE ON auth.kv_entries
  FOR EACH ROW
  WHEN (NEW.namespace = 'oauth-provider' OR OLD.namespace = 'oauth-provider'
    OR (NEW.namespace = 'control'
      AND substring(NEW.key FROM 1 FOR 9) = '\x776562686f6f6b733a'::bytea)
    OR (OLD.namespace = 'control'
      AND substring(OLD.key FROM 1 FOR 9) = '\x776562686f6f6b733a'::bytea))
  EXECUTE FUNCTION app.kv_entries_forward();

CREATE TRIGGER kv_entries_forward_delete
  AFTER DELETE ON auth.kv_entries
  FOR EACH ROW
  WHEN (OLD.namespace = 'oauth-provider'
    OR (OLD.namespace = 'control'
      AND substring(OLD.key FROM 1 FOR 9) = '\x776562686f6f6b733a'::bytea))
  EXECUTE FUNCTION app.kv_entries_forward();

-- The rows held now, subscriptions before their delivery records. The trigger
-- above already holds auth.kv_entries against writes until this commits, so no
-- write falls between the copy and the trigger.
DO $$
BEGIN
  PERFORM app.kv_forward_put(namespace, key, value, expires_at)
  FROM auth.kv_entries
  WHERE namespace = 'control'
    AND key >= '\x776562686f6f6b733a7375623a'::bytea -- 'webhooks:sub:'
    AND key < '\x776562686f6f6b733a7375623b'::bytea -- 'webhooks:sub;'
    AND (expires_at IS NULL OR expires_at > extract(epoch FROM now()))
  ORDER BY key;
  PERFORM app.kv_forward_put(namespace, key, value, expires_at)
  FROM auth.kv_entries
  WHERE namespace = 'control'
    AND key >= '\x776562686f6f6b733a64656c69766572793a'::bytea -- 'webhooks:delivery:'
    AND key < '\x776562686f6f6b733a64656c69766572793b'::bytea -- 'webhooks:delivery;'
    AND (expires_at IS NULL OR expires_at > extract(epoch FROM now()))
  ORDER BY key;
  PERFORM app.kv_forward_put(namespace, key, value, expires_at)
  FROM auth.kv_entries
  WHERE namespace = 'oauth-provider'
    AND ((key >= '\x636c69656e743a'::bytea -- 'client:'
        AND key < '\x636c69656e743b'::bytea) -- 'client;'
      OR (key >= '\x6772616e743a'::bytea -- 'grant:'
        AND key < '\x6772616e743b'::bytea) -- 'grant;'
      OR (key >= '\x746f6b656e3a'::bytea -- 'token:'
        AND key < '\x746f6b656e3b'::bytea)) -- 'token;'
    AND (expires_at IS NULL OR expires_at > extract(epoch FROM now()))
  ORDER BY key;
END
$$;
