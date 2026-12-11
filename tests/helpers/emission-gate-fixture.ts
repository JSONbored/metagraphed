import { PGlite } from "@electric-sql/pglite";
import { EMISSION_CHANGES_TABLES } from "../../src/read-store-tables.ts";
import { migrationSql } from "./ops-schema.ts";
import { pgliteRuntime } from "./pglite-runtime.ts";

/** The native app store for the sampler's writes and the change feed's SQL. */
export async function emissionGateFixture() {
  const db = new PGlite();
  try {
    await db.exec(migrationSql("0012_economic_history.sql"));
    await db.exec("SET search_path TO app");
  } catch (error) {
    await db.close();
    throw error;
  }

  const runtime = pgliteRuntime(db);
  return {
    binding: { tables: EMISSION_CHANGES_TABLES, store: runtime.store },
    reset: () =>
      db.exec(
        `TRUNCATE ${EMISSION_CHANGES_TABLES.join(", ")} RESTART IDENTITY`,
      ),
    async close() {
      try {
        await runtime.close();
      } finally {
        await db.close();
      }
    },
  };
}
