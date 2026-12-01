import { canWaitUntil, createPgSql } from "./pg-sql.ts";
import { selectedNativeSelfHealthStore } from "./native-self-health-store.ts";
import { hyperdriveConnectionString } from "./read-store.ts";

/** REST, GraphQL, MCP and the producer must use the same complete family. */
export function selfHealthSql(
  env: unknown,
  ctx?: { waitUntil?: (promise: Promise<unknown>) => void } | null,
) {
  const native = selectedNativeSelfHealthStore(env);
  if (native) return native.sql;
  const connectionString = hyperdriveConnectionString(env);
  return connectionString && canWaitUntil(ctx)
    ? createPgSql({ connectionString }, ctx)
    : null;
}
