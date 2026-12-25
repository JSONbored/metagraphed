// One subnet's miner collateral, shared by the REST handler, the GraphQL
// resolver and the MCP tool. A subnet nobody has locked collateral on is a
// measured zero; no store, no completed pass and a failed read are all null.

import type { z } from "zod";
import type { SubnetCollateralArtifactSchema } from "../schemas-src/routes/subnet-collateral.ts";
import { raoBigToTao } from "./lib/rao.ts";
import {
  selectedSubnetCollateralStore,
  type CollateralRead,
} from "./subnet-collateral-store.ts";

export type SubnetCollateral = z.infer<typeof SubnetCollateralArtifactSchema>;

const alpha = (rao: string) => raoBigToTao(BigInt(rao));

export function buildSubnetCollateral(
  read: CollateralRead | null,
  netuid: number,
): SubnetCollateral {
  return {
    schema_version: 1,
    netuid,
    observed_block: read?.block_number ?? null,
    entry_count: read?.entry_count ?? null,
    total_locked_alpha: read ? alpha(read.total_locked) : null,
    entries: (read?.entries ?? []).map((entry) => ({
      hotkey: entry.hotkey,
      coldkey: entry.coldkey,
      locked_alpha: alpha(entry.locked),
      min_locked_alpha: alpha(entry.min_locked),
      earned_alpha: alpha(entry.earned),
      drain_ratio: Number(entry.drain_ratio) / 2 ** 64,
    })),
  };
}

export async function loadSubnetCollateral(
  env: unknown,
  netuid: number,
): Promise<SubnetCollateral> {
  const store = selectedSubnetCollateralStore(env);
  try {
    return buildSubnetCollateral(
      store ? await store.read(netuid) : null,
      netuid,
    );
  } catch (error) {
    console.error("subnet collateral store read failed:", error);
    return buildSubnetCollateral(null, netuid);
  }
}
