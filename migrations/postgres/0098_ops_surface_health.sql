-- ADR 0029 phase 7, the probe history: every probe of a surface, each
-- surface's newest status and the daily uptime rollup as typed tables in the
-- ops schema.
--
--   ops.surface_probes   one row per probe: its instant a timestamptz, its
--                        latency and status code range-checked
--   ops.surface_latest   each surface's newest observation under its display
--                        id and its stable key, with the alias rules
--                        app.surface_status has kept since 0007
--   ops.surface_days     one row per surface per UTC day, the day a date
--
-- ops.surface_checks, ops.surface_status and ops.surface_uptime_daily are
-- views of them under the app tables' names, with their columns, types and
-- collations (epoch milliseconds, ISO day text), so every reader's statement
-- answers as it did. Readers reach them by name through a search path that
-- names ops before app. Their predicates on the millisecond and day columns
-- are served by expression indexes over exactly the expressions the views
-- publish.
--
-- This file is applied while the previous image still serves and writes the
-- app tables, and that image can be restored by a revert afterwards. So the
-- three are mirrored both ways, row by row, as 0086 mirrors the lane verdicts:
-- what either image writes, the other finds, and a mirrored write is marked
-- for the rest of its own statement (`ops.mirroring`) so it is not mirrored
-- back. The mirror functions run as their owner (SECURITY DEFINER), because
-- the deployment grants these tables only after every migration file has run,
-- and a trigger writing a table its writer holds no grant on would fail that
-- writer's every statement. No login can call them directly. The app tables,
-- their triggers and functions stay until a later migration drops them.
--
-- The rows held move here when this is applied: every status and every day,
-- and the probes inside app.surface_checks' declared retention window (0086's
-- ops.retention_windows, 30 days), which bounds the copy; an older probe is
-- past its window and is pruned within the hour. A row a typed table cannot
-- hold is left behind: a probe whose instant is outside 1970 through 9999, a
-- day that is not a calendar date, or counts that do not add up. An optional
-- reading outside its range (a negative latency, a status code past 999, a
-- ratio outside 0 to 1) moves as null.

-- The previous image's writers wait from here until the mirrors exist, so no
-- write lands between the copy and its mirroring. Its probe sweep writes the
-- checks before the status, and its rollup reads both before writing the days,
-- so taking them in that order queues the migration behind each, never across.
LOCK TABLE app.surface_checks, app.surface_status, app.surface_uptime_daily
  IN SHARE ROW EXCLUSIVE MODE;

-- An epoch-millisecond stamp a typed column can hold, as its instant, or null.
CREATE FUNCTION ops.held_instant(ms bigint) RETURNS timestamptz
LANGUAGE sql STABLE PARALLEL SAFE
RETURN CASE WHEN ms BETWEEN 0 AND 253402300799999 THEN ops.ms_instant(ms) END;

-- An ISO calendar day `YYYY-MM-DD` (years 1000 through 9999) as its date, or
-- null.
CREATE FUNCTION ops.held_day(iso text) RETURNS date
LANGUAGE sql STABLE PARALLEL SAFE
RETURN CASE
  WHEN iso ~ '^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$' AND pg_input_is_valid(iso, 'date')
  THEN iso::date
END;

-- A day as the ISO text the app tables carry. Immutable, unlike to_char, so
-- the views' day column has an index.
CREATE FUNCTION ops.iso_day(d date) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN lpad(extract(year FROM d)::integer::text, 4, '0') || '-'
  || lpad(extract(month FROM d)::integer::text, 2, '0') || '-'
  || lpad(extract(day FROM d)::integer::text, 2, '0');

-- ---------------------------------------------------------------------------
-- The probes. A probe's identity is its surface's display id and its instant,
-- as app.surface_checks keyed it.
CREATE TABLE ops.surface_probes (
  surface_id text COLLATE "C" NOT NULL,
  surface_key text COLLATE "C",
  netuid bigint,
  kind text COLLATE "C",
  status text,
  classification text,
  latency_ms bigint CHECK (latency_ms >= 0),
  status_code bigint CHECK (status_code BETWEEN 0 AND 999),
  ok boolean NOT NULL,
  checked_at timestamptz NOT NULL CHECK (
    checked_at >= timestamptz 'epoch'
    AND checked_at <= timestamptz '9999-12-31 23:59:59.999+00'
  ),
  PRIMARY KEY (surface_id, checked_at)
);

-- The writer's own windows: the day rollups and the raw prune.
CREATE INDEX surface_probes_checked ON ops.surface_probes (checked_at);
-- The readers' windows through the view, one subnet's and every subnet's.
CREATE INDEX surface_probes_netuid_ms ON ops.surface_probes (netuid, ops.epoch_ms(checked_at));
CREATE INDEX surface_probes_ms ON ops.surface_probes (ops.epoch_ms(checked_at));

-- ---------------------------------------------------------------------------
-- Each surface's newest observation.
CREATE TABLE ops.surface_latest (
  surface_id text COLLATE "C" PRIMARY KEY,
  surface_key text COLLATE "C",
  netuid bigint,
  kind text,
  url text,
  provider text,
  status text,
  classification text,
  latency_ms bigint CHECK (latency_ms >= 0),
  status_code bigint CHECK (status_code BETWEEN 0 AND 999),
  last_checked timestamptz CHECK (
    last_checked >= timestamptz 'epoch'
    AND last_checked <= timestamptz '9999-12-31 23:59:59.999+00'
  ),
  last_ok timestamptz CHECK (
    last_ok >= timestamptz 'epoch'
    AND last_ok <= timestamptz '9999-12-31 23:59:59.999+00'
  ),
  consecutive_failures bigint NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  updated_at timestamptz CHECK (
    updated_at >= timestamptz 'epoch'
    AND updated_at <= timestamptz '9999-12-31 23:59:59.999+00'
  )
);

CREATE UNIQUE INDEX surface_latest_key ON ops.surface_latest (surface_key)
  WHERE surface_key IS NOT NULL;
CREATE INDEX surface_latest_netuid ON ops.surface_latest (netuid);

-- ---------------------------------------------------------------------------
-- The daily rollup, retained indefinitely.
CREATE TABLE ops.surface_days (
  surface_id text COLLATE "C" NOT NULL,
  surface_key text COLLATE "C",
  netuid bigint,
  day date NOT NULL,
  samples bigint NOT NULL CHECK (samples >= 0),
  ok_count bigint NOT NULL CHECK (ok_count BETWEEN 0 AND samples),
  uptime_ratio double precision CHECK (uptime_ratio BETWEEN 0 AND 1),
  avg_latency_ms bigint CHECK (avg_latency_ms >= 0),
  status text,
  latency_samples bigint CHECK (latency_samples >= 0),
  p50_latency_ms bigint CHECK (p50_latency_ms >= 0),
  p95_latency_ms bigint CHECK (p95_latency_ms >= 0),
  p99_latency_ms bigint CHECK (p99_latency_ms >= 0),
  updated_at timestamptz CHECK (
    updated_at >= timestamptz 'epoch'
    AND updated_at <= timestamptz '9999-12-31 23:59:59.999+00'
  ),
  PRIMARY KEY (surface_id, day)
);

CREATE UNIQUE INDEX surface_days_key ON ops.surface_days (surface_key, day)
  WHERE surface_key IS NOT NULL;
-- The writer's day replacement.
CREATE INDEX surface_days_day ON ops.surface_days (day);
-- The readers' windows through the view, one subnet's and every subnet's.
CREATE INDEX surface_days_netuid_iso ON ops.surface_days (netuid, ops.iso_day(day) COLLATE "C");
CREATE INDEX surface_days_iso ON ops.surface_days (ops.iso_day(day) COLLATE "C");

-- ---------------------------------------------------------------------------
-- The app tables' shapes, for the readers. security_invoker: a reader needs
-- its own SELECT on the typed table, which the serving role holds, rather than
-- the owner's.
CREATE VIEW ops.surface_checks WITH (security_invoker = true) AS
SELECT surface_id, surface_key, netuid, kind, status, classification,
  latency_ms, status_code, ok, ops.epoch_ms(checked_at) AS checked_at
FROM ops.surface_probes;

CREATE VIEW ops.surface_status WITH (security_invoker = true) AS
SELECT surface_id, surface_key, netuid, kind, url, provider, status,
  classification, latency_ms, status_code,
  ops.epoch_ms(last_checked) AS last_checked, ops.epoch_ms(last_ok) AS last_ok,
  consecutive_failures, ops.epoch_ms(updated_at) AS updated_at
FROM ops.surface_latest;

CREATE VIEW ops.surface_uptime_daily WITH (security_invoker = true) AS
SELECT surface_id, surface_key, netuid, ops.iso_day(day) COLLATE "C" AS day,
  samples, ok_count, uptime_ratio, avg_latency_ms, status, latency_samples,
  p50_latency_ms, p95_latency_ms, p99_latency_ms,
  ops.epoch_ms(updated_at) AS updated_at
FROM ops.surface_days;

-- ---------------------------------------------------------------------------
-- The alias rules, as app.surface_status keeps them (0007, 0008), for the new
-- image's writes. One lock serializes every alias decision on both tables, so
-- the two images queue on the same key. A mirrored row is the outcome of the
-- other table's own decision and is taken as it is.
CREATE FUNCTION ops.surface_latest_lock() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(1297305, 0);
  RETURN NULL;
END;
$$;

-- A newer observation of the same key, or of the same display id under
-- another key, keeps its place. Otherwise an older surface holding the display
-- id keeps its row under a history id, and a keyless one is replaced.
CREATE FUNCTION ops.surface_latest_alias() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF ops.mirroring() OR NEW.surface_key IS NULL OR NEW.surface_key = '' THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT 1 FROM ops.surface_latest newer
    WHERE (newer.surface_key = NEW.surface_key OR
        (newer.surface_id = NEW.surface_id AND newer.surface_key IS DISTINCT FROM NEW.surface_key))
      AND newer.last_checked > NEW.last_checked
  ) THEN
    RETURN NULL;
  END IF;
  UPDATE ops.surface_latest SET surface_id = 'history:' || surface_key
  WHERE surface_id = NEW.surface_id AND surface_key IS NOT NULL
    AND surface_key IS DISTINCT FROM NEW.surface_key
    AND COALESCE(last_checked, '-infinity') <= NEW.last_checked;
  DELETE FROM ops.surface_latest
  WHERE surface_id = NEW.surface_id AND surface_key IS NULL
    AND COALESCE(last_checked, '-infinity') <= NEW.last_checked;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- The rows held now, exactly as app holds them: the alias rules attach after
-- the copy, so they judge only the writes that follow it.
INSERT INTO ops.surface_probes (surface_id, surface_key, netuid, kind, status,
  classification, latency_ms, status_code, ok, checked_at)
SELECT surface_id, surface_key, netuid, kind, status, classification,
  CASE WHEN latency_ms >= 0 THEN latency_ms END,
  CASE WHEN status_code BETWEEN 0 AND 999 THEN status_code END,
  COALESCE(ok, status = 'ok', false), ops.ms_instant(checked_at)
FROM app.surface_checks
WHERE checked_at BETWEEN 0 AND 253402300799999
  AND checked_at >= ops.epoch_ms(statement_timestamp() - COALESCE(
    (SELECT keep FROM ops.retention_windows WHERE relation = 'app.surface_checks'),
    interval '30 days'
  ));

INSERT INTO ops.surface_latest (surface_id, surface_key, netuid, kind, url,
  provider, status, classification, latency_ms, status_code, last_checked,
  last_ok, consecutive_failures, updated_at)
SELECT surface_id, surface_key, netuid, kind, url, provider, status,
  classification,
  CASE WHEN latency_ms >= 0 THEN latency_ms END,
  CASE WHEN status_code BETWEEN 0 AND 999 THEN status_code END,
  ops.held_instant(last_checked), ops.held_instant(last_ok),
  GREATEST(COALESCE(consecutive_failures, 0), 0), ops.held_instant(updated_at)
FROM app.surface_status;

INSERT INTO ops.surface_days (surface_id, surface_key, netuid, day, samples,
  ok_count, uptime_ratio, avg_latency_ms, status, latency_samples,
  p50_latency_ms, p95_latency_ms, p99_latency_ms, updated_at)
SELECT surface_id, surface_key, netuid, ops.held_day(day), samples, ok_count,
  CASE WHEN uptime_ratio BETWEEN 0 AND 1 THEN uptime_ratio END,
  CASE WHEN avg_latency_ms >= 0 THEN avg_latency_ms END,
  status,
  CASE WHEN latency_samples >= 0 THEN latency_samples END,
  CASE WHEN p50_latency_ms >= 0 THEN p50_latency_ms END,
  CASE WHEN p95_latency_ms >= 0 THEN p95_latency_ms END,
  CASE WHEN p99_latency_ms >= 0 THEN p99_latency_ms END,
  ops.held_instant(updated_at)
FROM app.surface_uptime_daily
WHERE ops.held_day(day) IS NOT NULL AND samples >= 0
  AND ok_count BETWEEN 0 AND samples;

CREATE TRIGGER surface_latest_lock BEFORE INSERT OR UPDATE OR DELETE ON ops.surface_latest
  FOR EACH STATEMENT EXECUTE FUNCTION ops.surface_latest_lock();
CREATE TRIGGER surface_latest_alias BEFORE INSERT ON ops.surface_latest
  FOR EACH ROW EXECUTE FUNCTION ops.surface_latest_alias();

-- ---------------------------------------------------------------------------
-- The probes, both ways. An update moves a row by deleting its old identity
-- and writing its new one.
CREATE FUNCTION ops.surface_checks_forward() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF ops.mirroring() THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('ops.mirroring', 'on', true);
  IF TG_OP <> 'INSERT' THEN
    DELETE FROM ops.surface_probes
    WHERE surface_id = OLD.surface_id AND checked_at = ops.held_instant(OLD.checked_at);
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.checked_at BETWEEN 0 AND 253402300799999 THEN
    INSERT INTO ops.surface_probes (surface_id, surface_key, netuid, kind,
      status, classification, latency_ms, status_code, ok, checked_at)
    VALUES (
      NEW.surface_id, NEW.surface_key, NEW.netuid, NEW.kind, NEW.status,
      NEW.classification,
      CASE WHEN NEW.latency_ms >= 0 THEN NEW.latency_ms END,
      CASE WHEN NEW.status_code BETWEEN 0 AND 999 THEN NEW.status_code END,
      COALESCE(NEW.ok, NEW.status = 'ok', false), ops.ms_instant(NEW.checked_at)
    )
    ON CONFLICT (surface_id, checked_at) DO UPDATE SET
      surface_key = EXCLUDED.surface_key, netuid = EXCLUDED.netuid,
      kind = EXCLUDED.kind, status = EXCLUDED.status,
      classification = EXCLUDED.classification, latency_ms = EXCLUDED.latency_ms,
      status_code = EXCLUDED.status_code, ok = EXCLUDED.ok;
  END IF;
  PERFORM set_config('ops.mirroring', '', true);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION ops.surface_checks_forward() FROM PUBLIC;

CREATE FUNCTION ops.surface_probes_back() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF ops.mirroring() THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('ops.mirroring', 'on', true);
  IF TG_OP <> 'INSERT' THEN
    DELETE FROM app.surface_checks
    WHERE surface_id = OLD.surface_id AND checked_at = ops.epoch_ms(OLD.checked_at);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    INSERT INTO app.surface_checks (surface_id, surface_key, netuid, kind,
      status, classification, latency_ms, status_code, ok, checked_at)
    VALUES (
      NEW.surface_id, NEW.surface_key, NEW.netuid, NEW.kind, NEW.status,
      NEW.classification, NEW.latency_ms, NEW.status_code, NEW.ok,
      ops.epoch_ms(NEW.checked_at)
    )
    ON CONFLICT (surface_id, checked_at) DO UPDATE SET
      surface_key = EXCLUDED.surface_key, netuid = EXCLUDED.netuid,
      kind = EXCLUDED.kind, status = EXCLUDED.status,
      classification = EXCLUDED.classification, latency_ms = EXCLUDED.latency_ms,
      status_code = EXCLUDED.status_code, ok = EXCLUDED.ok;
  END IF;
  PERFORM set_config('ops.mirroring', '', true);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION ops.surface_probes_back() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- The statuses, both ways. Each side's alias trigger has already decided the
-- row; the mirror clears the row's old display id and any other holder of its
-- key, then writes it, so the two tables' unique keys never disagree.
CREATE FUNCTION ops.surface_status_forward() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF ops.mirroring() THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('ops.mirroring', 'on', true);
  IF TG_OP <> 'INSERT' THEN
    DELETE FROM ops.surface_latest WHERE surface_id = OLD.surface_id;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    DELETE FROM ops.surface_latest
    WHERE surface_key = NEW.surface_key AND surface_id <> NEW.surface_id;
    INSERT INTO ops.surface_latest (surface_id, surface_key, netuid, kind, url,
      provider, status, classification, latency_ms, status_code, last_checked,
      last_ok, consecutive_failures, updated_at)
    VALUES (
      NEW.surface_id, NEW.surface_key, NEW.netuid, NEW.kind, NEW.url,
      NEW.provider, NEW.status, NEW.classification,
      CASE WHEN NEW.latency_ms >= 0 THEN NEW.latency_ms END,
      CASE WHEN NEW.status_code BETWEEN 0 AND 999 THEN NEW.status_code END,
      ops.held_instant(NEW.last_checked), ops.held_instant(NEW.last_ok),
      GREATEST(COALESCE(NEW.consecutive_failures, 0), 0),
      ops.held_instant(NEW.updated_at)
    )
    ON CONFLICT (surface_id) DO UPDATE SET
      surface_key = EXCLUDED.surface_key, netuid = EXCLUDED.netuid,
      kind = EXCLUDED.kind, url = EXCLUDED.url, provider = EXCLUDED.provider,
      status = EXCLUDED.status, classification = EXCLUDED.classification,
      latency_ms = EXCLUDED.latency_ms, status_code = EXCLUDED.status_code,
      last_checked = EXCLUDED.last_checked, last_ok = EXCLUDED.last_ok,
      consecutive_failures = EXCLUDED.consecutive_failures,
      updated_at = EXCLUDED.updated_at;
  END IF;
  PERFORM set_config('ops.mirroring', '', true);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION ops.surface_status_forward() FROM PUBLIC;

CREATE FUNCTION ops.surface_latest_back() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF ops.mirroring() THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('ops.mirroring', 'on', true);
  IF TG_OP <> 'INSERT' THEN
    DELETE FROM app.surface_status WHERE surface_id = OLD.surface_id;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    DELETE FROM app.surface_status
    WHERE surface_key = NEW.surface_key AND surface_id <> NEW.surface_id;
    INSERT INTO app.surface_status (surface_id, surface_key, netuid, kind, url,
      provider, status, classification, latency_ms, status_code, last_checked,
      last_ok, consecutive_failures, updated_at)
    VALUES (
      NEW.surface_id, NEW.surface_key, NEW.netuid, NEW.kind, NEW.url,
      NEW.provider, NEW.status, NEW.classification, NEW.latency_ms,
      NEW.status_code, ops.epoch_ms(NEW.last_checked), ops.epoch_ms(NEW.last_ok),
      NEW.consecutive_failures, ops.epoch_ms(NEW.updated_at)
    )
    ON CONFLICT (surface_id) DO UPDATE SET
      surface_key = EXCLUDED.surface_key, netuid = EXCLUDED.netuid,
      kind = EXCLUDED.kind, url = EXCLUDED.url, provider = EXCLUDED.provider,
      status = EXCLUDED.status, classification = EXCLUDED.classification,
      latency_ms = EXCLUDED.latency_ms, status_code = EXCLUDED.status_code,
      last_checked = EXCLUDED.last_checked, last_ok = EXCLUDED.last_ok,
      consecutive_failures = EXCLUDED.consecutive_failures,
      updated_at = EXCLUDED.updated_at;
  END IF;
  PERFORM set_config('ops.mirroring', '', true);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION ops.surface_latest_back() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- The days, both ways, under the same rule for their (key, day) uniqueness.
CREATE FUNCTION ops.surface_uptime_daily_forward() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  held_on date := CASE WHEN TG_OP <> 'DELETE' THEN ops.held_day(NEW.day) END;
BEGIN
  IF ops.mirroring() THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('ops.mirroring', 'on', true);
  IF TG_OP <> 'INSERT' THEN
    DELETE FROM ops.surface_days
    WHERE surface_id = OLD.surface_id AND day = ops.held_day(OLD.day);
  END IF;
  IF held_on IS NOT NULL AND NEW.samples >= 0
    AND NEW.ok_count BETWEEN 0 AND NEW.samples THEN
    DELETE FROM ops.surface_days
    WHERE surface_key = NEW.surface_key AND day = held_on
      AND surface_id <> NEW.surface_id;
    INSERT INTO ops.surface_days (surface_id, surface_key, netuid, day, samples,
      ok_count, uptime_ratio, avg_latency_ms, status, latency_samples,
      p50_latency_ms, p95_latency_ms, p99_latency_ms, updated_at)
    VALUES (
      NEW.surface_id, NEW.surface_key, NEW.netuid, held_on, NEW.samples,
      NEW.ok_count,
      CASE WHEN NEW.uptime_ratio BETWEEN 0 AND 1 THEN NEW.uptime_ratio END,
      CASE WHEN NEW.avg_latency_ms >= 0 THEN NEW.avg_latency_ms END,
      NEW.status,
      CASE WHEN NEW.latency_samples >= 0 THEN NEW.latency_samples END,
      CASE WHEN NEW.p50_latency_ms >= 0 THEN NEW.p50_latency_ms END,
      CASE WHEN NEW.p95_latency_ms >= 0 THEN NEW.p95_latency_ms END,
      CASE WHEN NEW.p99_latency_ms >= 0 THEN NEW.p99_latency_ms END,
      ops.held_instant(NEW.updated_at)
    )
    ON CONFLICT (surface_id, day) DO UPDATE SET
      surface_key = EXCLUDED.surface_key, netuid = EXCLUDED.netuid,
      samples = EXCLUDED.samples, ok_count = EXCLUDED.ok_count,
      uptime_ratio = EXCLUDED.uptime_ratio,
      avg_latency_ms = EXCLUDED.avg_latency_ms, status = EXCLUDED.status,
      latency_samples = EXCLUDED.latency_samples,
      p50_latency_ms = EXCLUDED.p50_latency_ms,
      p95_latency_ms = EXCLUDED.p95_latency_ms,
      p99_latency_ms = EXCLUDED.p99_latency_ms,
      updated_at = EXCLUDED.updated_at;
  END IF;
  PERFORM set_config('ops.mirroring', '', true);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION ops.surface_uptime_daily_forward() FROM PUBLIC;

CREATE FUNCTION ops.surface_days_back() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF ops.mirroring() THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('ops.mirroring', 'on', true);
  IF TG_OP <> 'INSERT' THEN
    DELETE FROM app.surface_uptime_daily
    WHERE surface_id = OLD.surface_id AND day = ops.iso_day(OLD.day) COLLATE "C";
  END IF;
  IF TG_OP <> 'DELETE' THEN
    DELETE FROM app.surface_uptime_daily
    WHERE surface_key = NEW.surface_key AND day = ops.iso_day(NEW.day) COLLATE "C"
      AND surface_id <> NEW.surface_id;
    INSERT INTO app.surface_uptime_daily (surface_id, surface_key, netuid, day,
      samples, ok_count, uptime_ratio, avg_latency_ms, status, latency_samples,
      p50_latency_ms, p95_latency_ms, p99_latency_ms, updated_at)
    VALUES (
      NEW.surface_id, NEW.surface_key, NEW.netuid, ops.iso_day(NEW.day),
      NEW.samples, NEW.ok_count, NEW.uptime_ratio, NEW.avg_latency_ms,
      NEW.status, NEW.latency_samples, NEW.p50_latency_ms, NEW.p95_latency_ms,
      NEW.p99_latency_ms, ops.epoch_ms(NEW.updated_at)
    )
    ON CONFLICT (surface_id, day) DO UPDATE SET
      surface_key = EXCLUDED.surface_key, netuid = EXCLUDED.netuid,
      samples = EXCLUDED.samples, ok_count = EXCLUDED.ok_count,
      uptime_ratio = EXCLUDED.uptime_ratio,
      avg_latency_ms = EXCLUDED.avg_latency_ms, status = EXCLUDED.status,
      latency_samples = EXCLUDED.latency_samples,
      p50_latency_ms = EXCLUDED.p50_latency_ms,
      p95_latency_ms = EXCLUDED.p95_latency_ms,
      p99_latency_ms = EXCLUDED.p99_latency_ms,
      updated_at = EXCLUDED.updated_at;
  END IF;
  PERFORM set_config('ops.mirroring', '', true);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION ops.surface_days_back() FROM PUBLIC;

CREATE TRIGGER surface_checks_forward AFTER INSERT OR UPDATE OR DELETE ON app.surface_checks
  FOR EACH ROW EXECUTE FUNCTION ops.surface_checks_forward();
CREATE TRIGGER surface_probes_back AFTER INSERT OR UPDATE OR DELETE ON ops.surface_probes
  FOR EACH ROW EXECUTE FUNCTION ops.surface_probes_back();
CREATE TRIGGER surface_status_forward AFTER INSERT OR UPDATE OR DELETE ON app.surface_status
  FOR EACH ROW EXECUTE FUNCTION ops.surface_status_forward();
CREATE TRIGGER surface_latest_back AFTER INSERT OR UPDATE OR DELETE ON ops.surface_latest
  FOR EACH ROW EXECUTE FUNCTION ops.surface_latest_back();
CREATE TRIGGER surface_uptime_daily_forward AFTER INSERT OR UPDATE OR DELETE ON app.surface_uptime_daily
  FOR EACH ROW EXECUTE FUNCTION ops.surface_uptime_daily_forward();
CREATE TRIGGER surface_days_back AFTER INSERT OR UPDATE OR DELETE ON ops.surface_days
  FOR EACH ROW EXECUTE FUNCTION ops.surface_days_back();
