import { loadAccountStakeFlowColdTier } from "./account-feeds-cold-tier.ts";
import {
  ownerCutFlowLegs,
  ownerCutFlowQuery,
} from "./owner-cut-disposition.ts";
import { loadOwnerShare } from "./owner-share.ts";
import { readStore } from "./read-store.ts";
import { TAO_USD_TABLES } from "./read-store-tables.ts";
import { declineRetainedHistoryFailure } from "./retained-history-store.ts";
import { ATTRIBUTION_WINDOW_DAYS } from "./route-limits.ts";
import { usdPerTaoOrNull } from "./tao-usd-series.ts";
import {
  type LoadSubnetOwnerCutInput,
  loadSubnetOwnerCut,
  SUBNET_OWNER_CUT_FIELD_SOURCES,
} from "./wallets-load.ts";

// All three interfaces use the same split, price freshness policy and
// registration cutoff. A missing activity read leaves the estimate usable.
export async function answerSubnetOwnerCut(
  env: Env,
  netuid: number,
  row: Promise<LoadSubnetOwnerCutInput["economics"]>,
  loadFlows = loadAccountStakeFlowColdTier,
) {
  const [economics, ownerCut, usdPerTao] = await Promise.all([
    row,
    loadOwnerShare(env, netuid),
    usdPerTaoOrNull(readStore(env, TAO_USD_TABLES)),
  ]);
  const owner = economics?.owner_coldkey;
  const query = ownerCutFlowQuery(netuid, economics?.registered_at_block);
  const flows =
    typeof owner === "string" && owner && query
      ? await declineRetainedHistoryFailure(loadFlows(env, owner, query))
      : null;
  const legs = ownerCutFlowLegs(flows?.rows ?? null, netuid);
  const view = loadSubnetOwnerCut({
    netuid,
    window_days: ATTRIBUTION_WINDOW_DAYS,
    economics,
    owner_cut: ownerCut,
    usd_per_tao: usdPerTao,
    activity: legs.observed
      ? {
          staked_alpha: legs.staked_alpha,
          unstaked_alpha: legs.unstaked_alpha,
        }
      : null,
  });
  return {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    ...view,
    field_sources: SUBNET_OWNER_CUT_FIELD_SOURCES,
  };
}
