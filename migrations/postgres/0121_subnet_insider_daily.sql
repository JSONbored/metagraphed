-- One row per subnet per UTC day of the measured insider signals the
-- insider score is computed from (src/insider-daily.ts).
--
-- The row holds each signal's id, group and value as the day's read measured
-- them, never a score: the score is replayed from these values under the
-- current method on every read, so a change to the method's weights or
-- anchors reaches the whole series instead of leaving a record of an old
-- method's answers. `observed_block` is the newest epoch the signals were
-- read at, and a second write for the same day applies only from a block at
-- least as new, so a late read cannot replace a fresher one.
--
-- `(netuid, snapshot_date)` serves one subnet's series; the day index serves
-- the newest day across every subnet.
--
-- The table starts empty and the daily lane fills it. The application that
-- writes it refuses to start until its login holds every relation it declares
-- (src/native-source-manifest.ts), so the grant comes with the deployment's own
-- grants and not from this file.
SET LOCAL lock_timeout = '10s';

CREATE TABLE app.subnet_insider_daily (
  netuid bigint NOT NULL CHECK (netuid > 0),
  snapshot_date text COLLATE "C" NOT NULL
    CHECK (snapshot_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  observed_block bigint NOT NULL CHECK (observed_block >= 0),
  subnet_age_days bigint CHECK (subnet_age_days >= 0),
  signals jsonb NOT NULL CHECK (jsonb_typeof(signals) = 'array'),
  captured_at bigint NOT NULL CHECK (captured_at >= 1000000000000),
  PRIMARY KEY (netuid, snapshot_date)
);

CREATE INDEX subnet_insider_daily_day
  ON app.subnet_insider_daily (snapshot_date, netuid);
