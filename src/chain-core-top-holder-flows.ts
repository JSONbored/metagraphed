// The top-holder leaderboard's net stake flows (net_flow_7d/30d/90d) from the
// chain core's account rollups (migration 0093), for the leaderboard's own
// accounts alone.
//
// The flows were read from `top_holders_flow_rows`, which only the native
// projections producer (scripts/compute-native-projections.ts) wrote: with
// that producer gone, every row served null. The whole population's flows
// would scan every account's rollup rows; the leaderboard needs only the
// accounts its holdings leg ranked, so this reads chain.account_event_rollups
// by each one's id through the table's primary key (network_id, account,
// side, day, kind, netuid): one statement whatever the set's size, and rows
// read that grow with the set, its days and its kinds, never with events.
//
// A window is its N UTC days through today: the rollups are kept per UTC day.
// An account's flow is its StakeAdded TAO minus its StakeRemoved TAO as the
// event's coldkey (sides 1 and 3), signed. The rollups answer only once the
// writer's fill has folded every row held before them and the chain core
// holds every account event of the widest window's first day; otherwise this returns
// null and the leaderboard publishes its holdings alone, as before.
import { chainCoreNetwork, chainViewsStore } from "./chain-core-read.ts";
import type { ChainNetworkId } from "./chain-network.ts";
import { STAKE_ADDED_KIND, STAKE_REMOVED_KIND } from "./chain-stake-flow.ts";

const DAY_MS = 86_400_000;

/** The most accounts one read names: the holdings leg's union of three
 * sorts' top 1,000. */
export const TOP_HOLDER_FLOW_ACCOUNT_CAP = 3000;

/** (network): whether the rollups answer, and the first UTC day whose
 * account events the chain core holds whole (the day after its floor's). */
export const TOP_HOLDER_FLOW_WINDOW_SQL =
  "SELECT NOT EXISTS (SELECT FROM chain.account_event_rollup_fill f WHERE f.network_id = c.network_id " +
  "AND f.pending_through >= f.first_block) AS rolled, " +
  "((SELECT (COALESCE(b.produced_at, b.observed_at) AT TIME ZONE 'UTC')::date FROM chain.blocks b " +
  "WHERE b.network_id = c.network_id AND b.block_number = c.complete_from) + 1)::text AS whole_from " +
  "FROM chain.coverage c WHERE c.network_id = ? AND c.family = 'account_events'";

/** (each window's first day twice, network, widest first day, accounts
 * joined by commas):
 * each named account's net flow per window, in TAO. A window holding a day
 * group whose amount the chain did not state (a null `amount_rao`) is null,
 * not the sum of the rest; a window with no stake event is 0. */
export const topHolderFlowsSql = (windows: readonly string[]) =>
  "SELECT a.ss58 AS coldkey, " +
  windows
    .map(
      (key) =>
        "(CASE WHEN bool_or(r.amount_rao IS NULL) FILTER (WHERE r.day >= ?::date) THEN NULL " +
        `ELSE COALESCE(sum(CASE WHEN k.name = '${STAKE_ADDED_KIND}' THEN r.amount_rao ` +
        "ELSE -r.amount_rao END) FILTER (WHERE r.day >= ?::date), 0) / 1e9 END)::float8 " +
        `AS ${key}`,
    )
    .join(", ") +
  " FROM chain.accounts a JOIN chain.account_event_rollups r ON r.network_id = ? " +
  "AND r.account = a.account AND r.side IN (1, 3) AND r.day >= ?::date " +
  "JOIN chain.event_kinds k ON k.kind = r.kind " +
  `AND k.name IN ('${STAKE_ADDED_KIND}', '${STAKE_REMOVED_KIND}') ` +
  "WHERE a.ss58 = ANY(string_to_array(?::text, ',')) GROUP BY a.ss58";

/** One account's flow row: its coldkey and each window's net flow in TAO
 * (null where a day's amount is unstated), under the window's column name. */
type TopHolderFlowRow = { coldkey: string } & Record<
  string,
  string | number | null
>;

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * The named accounts' flow rows (`{ coldkey, net_flow_7d, ... }`, the shape
 * the flow leg ranks), an account with no stake event in the widest window
 * absent; or null where the rollups cannot answer the windows whole, or the
 * set exceeds the cap.
 * `windows` maps each output column to its length in days.
 */
export async function loadChainCoreTopHolderFlows(
  env: unknown,
  network: ChainNetworkId,
  now: number,
  accounts: readonly string[],
  windows: Readonly<Record<string, number>>,
): Promise<Record<string, unknown>[] | null> {
  const store = chainViewsStore(env);
  if (!store || !Number.isSafeInteger(now)) return null;
  const named = [...new Set(accounts)];
  if (named.length > TOP_HOLDER_FLOW_ACCOUNT_CAP) return null;
  const keys = Object.keys(windows);
  if (keys.length === 0 || keys.some((key) => !/^[a-z0-9_]+$/.test(key)))
    throw new RangeError("Invalid top-holder flow windows");
  const firstDay = (key: string) => utcDay(now - (windows[key]! - 1) * DAY_MS);
  const widest = keys.reduce((a, b) => (windows[a]! >= windows[b]! ? a : b));
  const core = chainCoreNetwork(network);
  try {
    const [window] = await store.query<{
      rolled?: unknown;
      whole_from?: unknown;
    }>(TOP_HOLDER_FLOW_WINDOW_SQL, [core]);
    if (
      window?.rolled !== true ||
      typeof window.whole_from !== "string" ||
      window.whole_from > firstDay(widest)
    )
      return null;
    if (named.length === 0) return [];
    return await store.query<TopHolderFlowRow>(topHolderFlowsSql(keys), [
      ...keys.flatMap((key) => [firstDay(key), firstDay(key)]),
      core,
      firstDay(widest),
      // SS58 addresses are base58, so a comma never occurs inside one.
      named.join(","),
    ]);
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "top-holder-flows-unread",
        accounts: named.length,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    return null;
  }
}
