// A PGlite database holding the generic KV table (0009) and, unless asked
// otherwise, migration 0083's webhook and OAuth provider tables, with the
// pool and transaction capabilities the stores take.
import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { toPositionalPlaceholders } from "../../src/pg-sql.ts";
import type { PgTransaction, PgTransactionRunner } from "../../src/pg-pool.ts";

export const WEBHOOK_OAUTH_MIGRATION =
  "0083_webhook_and_oauth_provider_tables.sql";

export const migrationText = (name: string) =>
  readFileSync(
    new URL(`../../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

type Queryable = Pick<PGlite, "query">;

/** bytea as node-postgres returns it: a Buffer, not PGlite's Uint8Array. */
function asDriverRow<Row>(row: Row): Row {
  for (const [key, value] of Object.entries(row as object))
    if (value instanceof Uint8Array && !Buffer.isBuffer(value))
      (row as Record<string, unknown>)[key] = Buffer.from(
        value.buffer,
        value.byteOffset,
        value.byteLength,
      );
  return row;
}

function scope(target: Queryable): PgTransaction {
  const query = async <Row>(text: string, values: unknown[] = []) =>
    (await target.query<Row>(toPositionalPlaceholders(text), values)).rows.map(
      asDriverRow,
    );
  return {
    query,
    first: async <Row>(text: string, values?: unknown[]) =>
      (await query<Row>(text, values))[0] ?? null,
    run: async (text: string, values: unknown[] = []) => ({
      changes:
        (await target.query(toPositionalPlaceholders(text), values))
          .affectedRows ?? 0,
    }),
  } as PgTransaction;
}

export async function webhookOAuthDb({ migrate = true } = {}) {
  const db = new PGlite();
  await db.exec(migrationText("0009_auth_kv.sql"));
  await db.exec("CREATE SCHEMA app");
  if (migrate) await db.exec(migrationText(WEBHOOK_OAUTH_MIGRATION));
  const producer = scope(db);
  const transaction: PgTransactionRunner = (callback) =>
    db.transaction((tx) => callback(scope(tx)));
  return {
    db,
    producer,
    transaction,
    runtime: { producer, transaction },
    migrate: () => db.exec(migrationText(WEBHOOK_OAUTH_MIGRATION)),
    close: () => db.close(),
  };
}
