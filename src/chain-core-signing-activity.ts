import {
  formatAccountActivity,
  type AccountActivity,
} from "./account-events.ts";
import {
  CHAIN_CORE_ACCOUNT_ID,
  CHAIN_CORE_DETAIL,
  chainCoreNetwork,
  chainViewsStore,
} from "./chain-core-read.ts";
import { DEFAULT_CHAIN_NETWORK } from "./chain-network.ts";
import { safeBlockNumber, safeSs58Literal } from "./history-readers.ts";
import { hasRetainedHistoryStore } from "./retained-history-store.ts";

const NETWORK = chainCoreNetwork(DEFAULT_CHAIN_NETWORK);
const SIGNING_ACTIVITY_SCAN_CAP = 10_000;

// The signed feed uses this signer index. The primary key orders the probe
// within certified coverage, and one header lookup dates the newest signing.
// Neither step renders compressed extrinsic rows.
const SIGNING_ACTIVITY_SQL = `WITH covered AS MATERIALIZED (
  ${CHAIN_CORE_DETAIL.coverage}
), signed AS MATERIALIZED (
  SELECT s.block_number
  FROM chain.extrinsic_signers s
  WHERE s.network_id = ? AND s.signer = ${CHAIN_CORE_ACCOUNT_ID}
    AND s.block_number BETWEEN (SELECT floor FROM covered) AND (SELECT head FROM covered)
  ORDER BY s.block_number DESC, s.extrinsic_index DESC
  LIMIT ?
), totals AS (
  SELECT count(*) AS tx_count, max(block_number) AS last_tx_block FROM signed
)
SELECT totals.tx_count, totals.last_tx_block, covered.floor, covered.head,
  (SELECT chain.epoch_ms(COALESCE(b.produced_at, b.observed_at))
    FROM chain.blocks b WHERE b.network_id = ? AND b.block_number = totals.last_tx_block) AS last_tx_at
FROM covered CROSS JOIN totals`;

type SigningActivityRow = {
  tx_count: unknown;
  last_tx_block: unknown;
  last_tx_at: unknown;
  floor: unknown;
  head: unknown;
};

/** An unconfigured deployment has no signing tier. A failed configured read declines. */
export async function loadAccountSigningActivity(
  env: unknown,
  ss58: string,
): Promise<AccountActivity | null | undefined> {
  const store = chainViewsStore(env);
  if (!store) return hasRetainedHistoryStore(env) ? null : undefined;
  const signer = safeSs58Literal(ss58);
  if (signer === null) return null;

  try {
    const [row] = await store.query<SigningActivityRow>(SIGNING_ACTIVITY_SQL, [
      NETWORK,
      NETWORK,
      NETWORK,
      signer,
      SIGNING_ACTIVITY_SCAN_CAP + 1,
      NETWORK,
    ]);
    const floor = safeBlockNumber(row?.floor);
    const head = safeBlockNumber(row?.head);
    const count = safeBlockNumber(row?.tx_count);
    if (floor === null || head === null || count === null) return null;

    const activity = formatAccountActivity(
      {
        tx_count: Math.min(count, SIGNING_ACTIVITY_SCAN_CAP),
        last_tx_block: row?.last_tx_block,
        last_tx_at: row?.last_tx_at,
      },
      [],
    );
    if (
      count > 0 &&
      (activity.last_tx_block === null || activity.last_tx_at === null)
    )
      return null;

    return {
      ...activity,
      indexed_from_block: floor,
      indexed_through_block: head,
      tx_count_capped: count > SIGNING_ACTIVITY_SCAN_CAP,
      // Pallet breakdown and fees require reading the signed extrinsic bodies.
      modules_called_capped: count > 0,
    };
  } catch {
    return null;
  }
}
