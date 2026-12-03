-- The registry's published generations on typed tables in the registry schema
-- (ADR 0029 phase 7). The registry intake writes them to the generic key-value
-- table auth.kv_entries, namespace 'control':
--
--   registry:v1:object:<sha256>    one artifact, addressed by the SHA-256 of
--                                  its bytes
--   registry:v1:manifest:<sha256>  one generation's manifest, addressed the
--                                  same way
--   metagraph:latest               the pointer naming the current generation
--                                  and the one before it
--
-- Each form moves to its own table here, every row held now is copied, and
-- the rows stay where they were: the intake keeps writing auth.kv_entries, the
-- previous image keeps reading it, and a revert restores that image. Until the
-- later changes that move the intake onto these tables and then delete the
-- rows, a row trigger on auth.kv_entries applies every write and deletion of
-- these forms here, so the tables hold exactly what auth.kv_entries holds of
-- them. The application reads only these tables for the three forms and
-- writes none of them, so nothing is written back.
--
-- The schema is the producer's too (registry.subnets and the service catalogs
-- come from its own migrations, as the same owner), so it is created only when
-- absent and these tables carry a publication_ prefix.
--
-- An addressed row whose bytes do not hash to its address, a pointer that is
-- not a JSON object, and a row carrying an expiry are refused: the intake
-- writes none of them (it verifies every address and stores no expiry), and a
-- table without an expiry column cannot hold the last. The copy below refuses
-- the whole file on one, so nothing is lost silently. The trigger never fails
-- the intake's write: it names the refusal in a warning and deletes that key's
-- row here instead, so these tables never serve an older value than
-- auth.kv_entries holds.
--
-- The trigger's functions run as this file's role (SECURITY DEFINER) from the
-- app schema, beside migration 0084's, so the intake's login writes
-- auth.kv_entries exactly as it did and needs no grant on these tables, and
-- the registry schema holds no function a reading login could call. No role
-- but the owner may execute them.
SET LOCAL lock_timeout = '10s';

CREATE SCHEMA IF NOT EXISTS registry;

-- One published artifact's bytes. auth.kv_entries bounds a value at 25 MiB
-- and its metadata at 1 KiB; so do these.
CREATE TABLE registry.publication_objects (
  sha256 bytea PRIMARY KEY CHECK (octet_length(sha256) = 32),
  body bytea NOT NULL CHECK (octet_length(body) <= 26214400),
  metadata text CHECK (metadata IS NULL OR octet_length(metadata) <= 1024),
  CHECK (sha256 = pg_catalog.sha256(body))
);

-- One generation's manifest, as the intake stored it: its address is the
-- SHA-256 of these bytes, so they are kept, not re-serialized.
CREATE TABLE registry.publication_manifests (
  sha256 bytea PRIMARY KEY CHECK (octet_length(sha256) = 32),
  body bytea NOT NULL CHECK (octet_length(body) <= 26214400),
  metadata text CHECK (metadata IS NULL OR octet_length(metadata) <= 1024),
  CHECK (sha256 = pg_catalog.sha256(body))
);

-- The pointer: one row at most, absent until the first publication.
CREATE TABLE registry.publication_pointer (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  pointer jsonb NOT NULL CHECK (jsonb_typeof(pointer) = 'object'),
  metadata text CHECK (metadata IS NULL OR octet_length(metadata) <= 1024)
);

-- The deletion of one auth.kv_entries 'control' key of a moved form, applied
-- here. A key of any other form is left alone.
CREATE FUNCTION app.kv_registry_delete(p_key bytea)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  k text := convert_from(p_key, 'UTF8');
  address text[];
BEGIN
  IF k = 'metagraph:latest' THEN
    DELETE FROM registry.publication_pointer;
    RETURN;
  END IF;
  address := regexp_match(k, '^registry:v1:(object|manifest):([0-9a-f]{64})$');
  IF address IS NULL THEN
    RETURN;
  ELSIF address[1] = 'object' THEN
    DELETE FROM registry.publication_objects
    WHERE sha256 = decode(address[2], 'hex');
  ELSE
    DELETE FROM registry.publication_manifests
    WHERE sha256 = decode(address[2], 'hex');
  END IF;
END
$$;

-- One auth.kv_entries 'control' row of a moved form, applied to its table. A
-- key of any other form is left alone.
CREATE FUNCTION app.kv_registry_put(
  p_key bytea, p_value bytea, p_metadata text, p_expires_at bigint)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  k text := convert_from(p_key, 'UTF8');
  address text[];
BEGIN
  address := regexp_match(k, '^registry:v1:(object|manifest):([0-9a-f]{64})$');
  IF k <> 'metagraph:latest' AND address IS NULL THEN
    RETURN;
  END IF;
  IF p_expires_at IS NOT NULL THEN
    RAISE EXCEPTION 'a registry publication carries an expiry'
      USING ERRCODE = 'check_violation';
  END IF;
  IF address IS NULL THEN
    INSERT INTO registry.publication_pointer (singleton, pointer, metadata)
    VALUES (true, convert_from(p_value, 'UTF8')::jsonb, p_metadata)
    ON CONFLICT (singleton) DO UPDATE
      SET pointer = EXCLUDED.pointer, metadata = EXCLUDED.metadata;
  ELSIF address[1] = 'object' THEN
    INSERT INTO registry.publication_objects (sha256, body, metadata)
    VALUES (decode(address[2], 'hex'), p_value, p_metadata)
    ON CONFLICT (sha256) DO UPDATE
      SET body = EXCLUDED.body, metadata = EXCLUDED.metadata;
  ELSE
    INSERT INTO registry.publication_manifests (sha256, body, metadata)
    VALUES (decode(address[2], 'hex'), p_value, p_metadata)
    ON CONFLICT (sha256) DO UPDATE
      SET body = EXCLUDED.body, metadata = EXCLUDED.metadata;
  END IF;
END
$$;

-- The row trigger: each write of a moved form, applied to its table in a
-- subtransaction that never fails the write itself. A write that cannot be
-- applied removes that key's row, so a refused rewrite leaves no stale value.
CREATE FUNCTION app.kv_registry_forward()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  BEGIN
    IF TG_OP <> 'INSERT' AND OLD.namespace = 'control' AND (
        TG_OP = 'DELETE' OR NEW.namespace <> 'control' OR OLD.key <> NEW.key) THEN
      PERFORM app.kv_registry_delete(OLD.key);
    END IF;
    IF TG_OP <> 'DELETE' AND NEW.namespace = 'control' THEN
      PERFORM app.kv_registry_put(
        NEW.key, NEW.value, NEW.metadata, NEW.expires_at);
    END IF;
  EXCEPTION WHEN OTHERS THEN
    -- SQLERRM names the constraint or the conversion; the row's bytes are
    -- only in the detail, never raised.
    RAISE WARNING 'auth.kv_entries % of a registry publication was not applied (%): %',
      TG_OP, SQLSTATE, SQLERRM;
    IF TG_OP <> 'DELETE' AND NEW.namespace = 'control' THEN
      BEGIN
        PERFORM app.kv_registry_delete(NEW.key);
      EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'the refused registry publication''s row was not removed (%): %',
          SQLSTATE, SQLERRM;
      END;
    END IF;
  END;
  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION app.kv_registry_delete(bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.kv_registry_put(bytea, bytea, text, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.kv_registry_forward() FROM PUBLIC;

-- Only 'control' writes of keys under 'registry:v1:' or of 'metagraph:latest'
-- (the bytes below) reach the function. A WHEN clause may name only the row
-- its event has, so each event has its own trigger.
CREATE TRIGGER kv_registry_forward_insert
  AFTER INSERT ON auth.kv_entries
  FOR EACH ROW
  WHEN (NEW.namespace = 'control'
    AND (substring(NEW.key FROM 1 FOR 12) = '\x72656769737472793a76313a'::bytea
      OR NEW.key = '\x6d65746167726170683a6c6174657374'::bytea))
  EXECUTE FUNCTION app.kv_registry_forward();

CREATE TRIGGER kv_registry_forward_update
  AFTER UPDATE ON auth.kv_entries
  FOR EACH ROW
  WHEN ((NEW.namespace = 'control'
      AND (substring(NEW.key FROM 1 FOR 12) = '\x72656769737472793a76313a'::bytea
        OR NEW.key = '\x6d65746167726170683a6c6174657374'::bytea))
    OR (OLD.namespace = 'control'
      AND (substring(OLD.key FROM 1 FOR 12) = '\x72656769737472793a76313a'::bytea
        OR OLD.key = '\x6d65746167726170683a6c6174657374'::bytea)))
  EXECUTE FUNCTION app.kv_registry_forward();

CREATE TRIGGER kv_registry_forward_delete
  AFTER DELETE ON auth.kv_entries
  FOR EACH ROW
  WHEN (OLD.namespace = 'control'
    AND (substring(OLD.key FROM 1 FOR 12) = '\x72656769737472793a76313a'::bytea
      OR OLD.key = '\x6d65746167726170683a6c6174657374'::bytea))
  EXECUTE FUNCTION app.kv_registry_forward();

-- The rows held now. The triggers above already hold auth.kv_entries against
-- writes until this commits, so no write falls between the copy and them. A
-- row past its expiry is absent to every reader and is not copied.
DO $$
BEGIN
  PERFORM app.kv_registry_put(key, value, metadata, expires_at)
  FROM auth.kv_entries
  WHERE namespace = 'control'
    AND ((key >= '\x72656769737472793a76313a'::bytea -- 'registry:v1:'
        AND key < '\x72656769737472793a76313b'::bytea) -- 'registry:v1;'
      OR key = '\x6d65746167726170683a6c6174657374'::bytea) -- 'metagraph:latest'
    AND (expires_at IS NULL OR expires_at > extract(epoch FROM now()))
  ORDER BY key;
END
$$;
