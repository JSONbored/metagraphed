// The weight commits the chain still holds for one subnet, shared by the REST
// handler, the GraphQL resolver and the MCP tool. A subnet with none is a
// measured zero; no store, no completed pass and a failed read are all null.

import type { z } from "zod";
import type { SubnetWeightCommitsArtifactSchema } from "../schemas-src/routes/subnet-weight-commits.ts";
import {
  selectedSubnetWeightCommitsStore,
  type WeightCommitsRead,
} from "./subnet-weight-commits-store.ts";

export type SubnetWeightCommits = z.infer<
  typeof SubnetWeightCommitsArtifactSchema
>;

export function buildSubnetWeightCommits(
  read: WeightCommitsRead | null,
  netuid: number,
): SubnetWeightCommits {
  return {
    schema_version: 1,
    netuid,
    observed_block: read?.block_number ?? null,
    commit_count: read?.commit_count ?? null,
    commits: (read?.commits ?? []).map((commit) => ({
      mechanism: commit.mechanism,
      hotkey: commit.hotkey,
      kind: commit.commit_hash === null ? "timelocked" : "hash",
      commit_hash: commit.commit_hash,
      commit_block: commit.commit_block,
      commit_epoch: commit.commit_epoch,
      reveal_round: commit.reveal_round,
    })),
  };
}

export async function loadSubnetWeightCommits(
  env: unknown,
  netuid: number,
): Promise<SubnetWeightCommits> {
  const store = selectedSubnetWeightCommitsStore(env);
  try {
    return buildSubnetWeightCommits(
      store ? await store.read(netuid) : null,
      netuid,
    );
  } catch (error) {
    console.error("subnet weight commits store read failed:", error);
    return buildSubnetWeightCommits(null, netuid);
  }
}
