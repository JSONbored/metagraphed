// The walk of older blocks (src/db/state-history.ts, migrations 0145 to 0147)
// on PostgreSQL 18: the cases the Vitest suite runs on PGlite
// (tests/helpers/state-history-cases.ts), over the pool, the transactions and
// the source scoping the native process uses.
import { after, before, beforeEach, describe, it } from "node:test";
import {
  openStateSyncDatabase,
  type StateSyncDatabaseFixture,
} from "./helpers/pg18-state-sync.ts";
import {
  chain,
  HISTORY_CASES,
  historyHarness,
  type Harness,
  seedLive,
  STATE_HISTORY_MIGRATIONS,
} from "./helpers/state-history-cases.ts";

describe(
  "the walk of older blocks on PostgreSQL 18",
  {
    concurrency: false,
  },
  () => {
    let database: StateSyncDatabaseFixture;
    let h: Harness;
    let tables: string;

    before(async () => {
      database = await openStateSyncDatabase(STATE_HISTORY_MIGRATIONS, chain);
      h = historyHarness(
        database.state,
        async <T>(text: string, values: unknown[] = []) =>
          (await database.control.query(text, values)).rows as T[],
      );
      tables = (
        await database.control.query(
          "SELECT string_agg(format('state.%I', tablename), ', ') AS names FROM pg_tables " +
            "WHERE schemaname = 'state' AND tablename NOT IN ('relation_event_kinds', 'history_floors')",
        )
      ).rows[0].names;
    });
    after(async () => {
      await database?.close();
    });
    beforeEach(async () => {
      await database.control.query(`TRUNCATE ${tables} CASCADE`);
      await database.control.query(
        "DELETE FROM history_floors WHERE family <> 'legacy-stake'",
      );
      await database.control.query(
        "UPDATE history_floors SET complete_from = floor, complete_from_time = NULL",
      );
      await seedLive(h);
    });

    for (const [name, run] of HISTORY_CASES) it(name, () => run(h));
  },
);
