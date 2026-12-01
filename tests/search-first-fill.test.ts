import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, test } from "vitest";
import { EMBEDDING_SYNC_CRON } from "../workers/config.ts";
import type { NativeCronEvent } from "../src/pg-cron.ts";
import { cronFixture } from "./helpers/cron-fixture.ts";
import { PGVECTOR_SHIM } from "./helpers/pgvector-shim.ts";

// 0076 marks the embedding sync's schedule pending once, so an index that
// holds no vector is filled at the next cron tick instead of the next 03:37.
const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const firstFill = migration("0076_search_first_fill.sql");
const day = 86400000;

let db: PGlite;
let f: Awaited<ReturnType<typeof cronFixture>>;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(PGVECTOR_SHIM);
});
beforeEach(async () => {
  f = await cronFixture(db, [{ owner: "api", cron: EMBEDDING_SYNC_CRON }]);
  await db.exec("DROP SCHEMA IF EXISTS search CASCADE");
  await db.exec(migration("0029_search_index.sql"));
  await db.exec(migration("0069_search_pgvector.sql"));
});
afterAll(async () => db.close());

const schedule = async () =>
  (
    await db.query<{ cursor_ms: string; pending_at_ms: string | null }>(
      "SELECT cursor_ms, pending_at_ms FROM jobs.cron_schedules",
    )
  ).rows[0]!;
// The deployment as it stood: registered days ago, and today's slot already
// run (it found no model then, and recorded nothing).
async function slotAlreadyRun(): Promise<NativeCronEvent[]> {
  await f.scheduler.register(Date.now() - 3 * day);
  await f.scheduler.plan();
  const events: NativeCronEvent[] = [];
  const result = await f.scheduler.run(async (_owner, event) => {
    events.push(event);
    return { ok: false, reason: "ai_unconfigured" };
  });
  assert.equal(result.status, "completed");
  assert.equal((await schedule()).pending_at_ms, null);
  return events;
}

test("the migration names the embedding sync's own schedule", () => {
  assert.ok(firstFill.includes(`s.cron = '${EMBEDDING_SYNC_CRON}'`));
});

test("an empty index's sync runs at the next tick, once, as the embedding-sync cron", async () => {
  const [daily] = await slotAlreadyRun();
  await db.exec(firstFill);
  const { cursor_ms, pending_at_ms } = await schedule();
  assert.equal(pending_at_ms, cursor_ms);
  assert.deepEqual((await f.scheduler.plan()).planned, []);
  const events: [string, NativeCronEvent][] = [];
  const result = await f.scheduler.run(async (owner, event) => {
    events.push([owner, event]);
    return { ok: true, embedded: 3780 };
  });
  assert.equal(result.status, "completed");
  assert.deepEqual(events, [
    ["api", { cron: EMBEDDING_SYNC_CRON, scheduledTime: Number(cursor_ms) }],
  ]);
  assert.notEqual(Number(cursor_ms), daily!.scheduledTime);
  assert.deepEqual(await f.scheduler.run(async () => ({})), {
    status: "empty",
  });
});

test("nothing is armed when a vector is stored, a run is pending, or the schedule is absent", async () => {
  await slotAlreadyRun();
  await db.exec(
    `INSERT INTO search.indexes(name,model,dimensions,max_vectors) VALUES ('registry','m',3,10);
     INSERT INTO search.vectors(index_name,id,embedding,metadata,type_value)
       VALUES ('registry','a',ARRAY[1,0,0]::real[]::public.vector,'{}',NULL)`,
  );
  await db.exec(firstFill);
  assert.equal((await schedule()).pending_at_ms, null);

  await db.exec("DELETE FROM search.vectors");
  await db.exec(
    "UPDATE jobs.cron_schedules SET pending_at_ms = start_at_ms + 1",
  );
  const pending = (await schedule()).pending_at_ms;
  await db.exec(firstFill);
  assert.equal((await schedule()).pending_at_ms, pending);

  await db.exec(
    "UPDATE jobs.cron_schedules SET pending_at_ms = NULL; DELETE FROM jobs.cron_runs; DELETE FROM jobs.cron_skips; DELETE FROM jobs.cron_schedules",
  );
  await db.exec(firstFill);
  assert.equal(
    (await db.query("SELECT 1 FROM jobs.cron_schedules")).rows.length,
    0,
  );
});
