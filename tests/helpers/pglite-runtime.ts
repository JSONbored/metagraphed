import type { PGlite } from "@electric-sql/pglite";
import {
  createPooledPgRuntime,
  type PgPool,
  type PooledPgRuntime,
} from "../../src/pg-pool.ts";

/** The production pooled runtime (src/pg-pool.ts) over one PGlite database:
 * its admission, `?` rewriting and transaction handling run as they do in the
 * native process, and only the socket is replaced. PGlite is one connection,
 * so a transaction's statements share it as they would a pooled client. */
export function pgliteRuntime(pg: PGlite): PooledPgRuntime {
  const query = async (text: string, values: unknown[] = []) => {
    const result = await pg.query(text, values as never[]);
    return { rows: result.rows, rowCount: result.affectedRows ?? 0 };
  };
  const pool: PgPool = {
    query,
    connect: async () => ({
      query,
      release() {},
      on() {},
      removeListener() {},
    }),
    end: async () => {},
    on() {},
  };
  return createPooledPgRuntime(
    {
      connectionString: "postgresql://pglite/fixture",
      maxConnections: 64,
      connectionTimeoutMillis: 1000,
      idleTimeoutMillis: 1000,
      statementTimeoutMillis: 5000,
      onIdleError() {},
    },
    () => pool,
  );
}
