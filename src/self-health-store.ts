import { selectedNativeSelfHealthStore } from "./native-self-health-store.ts";

/** REST, GraphQL, MCP and the producer must use the same complete family:
 * the native self-health store, or none. The Hyperdrive runner retired with
 * phase 8. */
export function selfHealthSql(
  env: unknown,
  _ctx?: { waitUntil?: (promise: Promise<unknown>) => void } | null,
) {
  return selectedNativeSelfHealthStore(env)?.sql ?? null;
}
