// RPC reverse-proxy usage analytics: the live tier, served from PostgreSQL.
//
// The live half of the pair src/rpc-usage-cold-tier.ts is the frozen half of.
// Both feed the SAME formatter (`formatRpcUsage`) -- that is the contract, not
// an implementation detail: /api/v1/rpc/usage has one published shape and it
// does not change with whichever store answered.
//
// The native application binds RPC_USAGE_STORE (src/pg-rpc-usage.ts), which
// records every proxied request and answers the window with measured p50/p95
// under the `postgresql` coverage source. The Analytics Engine reader that
// used to sit here is gone: the native application refuses the
// RPC_USAGE_ANALYTICS binding and its SQL token (src/native-application.ts),
// so that path could only ever decline.

type Row = Record<string, unknown>;

/**
 * Serve one usage window from the native store, or null to let the caller
 * fall through to the cold tier. Null when no store is bound (a self-hoster,
 * a test) or the store has nothing for the window, rather than a partial
 * answer: the same decline contract the cold tier uses.
 */
export async function loadRpcUsageHotTier(
  env: Env | null | undefined,
  { window = "7d" }: { window?: string } = {},
): Promise<Row | null> {
  if (!env?.RPC_USAGE_STORE) return null;
  return env.RPC_USAGE_STORE.load(window, Date.now());
}
