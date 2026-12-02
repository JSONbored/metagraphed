// A PGlite database holding the one app table Auth.md registration references
// (app.users, keyed as migration 0083 keys it) and, unless asked otherwise,
// the registration tables themselves (migration 0096), with the transaction
// capability src/agent-auth-store-pg.ts takes.
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { toPositionalPlaceholders } from "../../src/pg-sql.ts";
import type { PgTransaction, PgTransactionRunner } from "../../src/pg-pool.ts";

export const AGENT_AUTH_MIGRATION = "0096_agent_auth.sql";

type Queryable = Pick<PGlite, "query">;

function scope(target: Queryable): PgTransaction {
  const query = async <Row>(text: string, values: unknown[] = []) =>
    (await target.query<Row>(toPositionalPlaceholders(text), values)).rows;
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

export async function agentAuthDb({ migrate = true } = {}) {
  const db = new PGlite();
  await db.exec(
    'CREATE SCHEMA app; CREATE TABLE app.users (kind text COLLATE "C" NOT NULL, id bigint NOT NULL, PRIMARY KEY (kind, id));',
  );
  if (migrate)
    await db.exec(
      readFileSync(
        new URL(
          `../../migrations/postgres/${AGENT_AUTH_MIGRATION}`,
          import.meta.url,
        ),
        "utf8",
      ),
    );
  const transaction: PgTransactionRunner = (callback) =>
    db.transaction((tx) => callback(scope(tx)));
  return {
    db,
    runtime: { transaction },
    /** A GitHub user, as the account upsert would have written it. */
    addUser: (id: number) =>
      db.query("INSERT INTO app.users (kind, id) VALUES ('github', $1)", [id]),
    close: () => db.close(),
  };
}
