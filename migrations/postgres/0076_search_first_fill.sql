-- The semantic index is filled by the embedding sync, which runs once a day at
-- its 03:37 slot (EMBEDDING_SYNC_CRON, workers/config.ts). An index that holds
-- no vector yet -- 0069's starts empty under the name its model gives it --
-- would answer every semantic search and /ask with no registry context until
-- the next slot, up to a day away.
--
-- A pending slot is how the native scheduler (src/pg-cron.ts) marks a run due,
-- so this sets the sync's: its next cron tick runs the sync once, under the
-- scheduler's own lease, attempts and history, and the daily slot is unchanged.
-- The slot is the schedule's cursor, a planning instant no run has taken (the
-- scheduler's own constraints hold it at or after the start and at or before
-- the cursor). Nothing is written when the schedule is not registered (a
-- fresh database), a run is already pending, or any vector is stored.
UPDATE jobs.cron_schedules s
SET pending_at_ms = s.cursor_ms
WHERE s.owner = 'api'
  AND s.cron = '37 3 * * *'
  AND s.pending_at_ms IS NULL
  AND s.cursor_ms >= s.start_at_ms
  AND NOT EXISTS (SELECT 1 FROM search.vectors)
  AND NOT EXISTS (
    SELECT 1 FROM jobs.cron_runs r
    WHERE r.owner = s.owner AND r.cron = s.cron AND r.scheduled_at_ms = s.cursor_ms
  );
