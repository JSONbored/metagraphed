import { readFileSync } from "node:fs";

/** The migration that opens the ops schema (ADR 0029 phase 7). */
export const OPS_SCHEMA_MIGRATION = "0086_ops_schema.sql";

/** The app tables it copies and keeps current, each with the file creating it. */
const SOURCES: readonly (readonly [string, string])[] = [
  ["app.lane_health", "0004_lane_health.sql"],
  ["app.generated_artifacts", "0006_generated_artifacts.sql"],
  ["app.native_export_revisions", "0040_native_export_revisions.sql"],
];

export function migrationSql(name: string): string {
  return readFileSync(
    new URL(`../../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
}

/** A connection a fixture hands in: `pg`'s Client runs a whole file through
 * `query`; PGlite needs `exec` for more than one statement. */
export interface OpsSchemaClient {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
  exec?(text: string): Promise<unknown>;
}

/**
 * Apply 0086 the way the rollout does, over whatever of its source tables the
 * caller has not created already, in one transaction. Returns the cleanup,
 * which removes the ops schema and exactly the app objects this created.
 */
export async function applyOpsSchema(
  client: OpsSchemaClient,
): Promise<() => Promise<void>> {
  const run = (text: string) =>
    client.exec ? client.exec(text) : client.query(text);
  const ownApp =
    (await client.query("SELECT to_regnamespace('app') AS name")).rows[0]!
      .name === null;
  const created: string[] = [];
  await run("BEGIN");
  try {
    for (const [relation, file] of SOURCES)
      if (
        (await client.query("SELECT to_regclass($1) AS name", [relation]))
          .rows[0]!.name === null
      ) {
        await run(migrationSql(file));
        created.push(file);
      }
    await run(migrationSql(OPS_SCHEMA_MIGRATION));
    await run("COMMIT");
  } catch (error) {
    await run("ROLLBACK");
    throw error;
  }
  return async () => {
    await run("DROP SCHEMA ops CASCADE");
    if (ownApp) {
      await run("DROP SCHEMA app CASCADE");
      return;
    }
    for (const file of created.reverse()) {
      const text = migrationSql(file);
      for (const [, table] of text.matchAll(/CREATE TABLE (app\.[a-z_]+)/g))
        await run(`DROP TABLE ${table} CASCADE`);
      for (const [, name] of text.matchAll(/CREATE FUNCTION (app\.[a-z_]+)/g))
        await run(`DROP FUNCTION ${name}`);
    }
  };
}
