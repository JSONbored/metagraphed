// The subnet snapshot's concentration, performance and validator cards, each
// from its own standalone route. A compound internal route was asked first
// until phase 8: nothing ever served it, so every call paid a 404 before
// these three.
import { tryDataApiTier } from "../workers/data-api-tier.ts";
import { buildConcentration } from "./concentration.ts";
import { buildSubnetPerformance } from "./subnet-performance.ts";
import { buildSubnetValidators } from "./metagraph-neurons.ts";

type SnapshotCards = {
  concentration: Record<string, unknown>;
  performance: ReturnType<typeof buildSubnetPerformance>;
  validators: ReturnType<typeof buildSubnetValidators>;
};
export async function loadSubnetSnapshotCardsTier(
  env: Env,
  netuid: number,
): Promise<SnapshotCards> {
  const request = (path: string) =>
    new Request(new URL(path, "https://data-api.internal"));
  const [concentration, performance, validators] = await Promise.all([
    tryDataApiTier(
      env,
      request(`/api/v1/subnets/${netuid}/concentration`),
      "METAGRAPH_NEURONS_SOURCE",
    ).then((v) => v ?? buildConcentration([], netuid)),
    tryDataApiTier(
      env,
      request(`/api/v1/subnets/${netuid}/performance`),
      "METAGRAPH_NEURONS_SOURCE",
    ).then((v) => v ?? buildSubnetPerformance([], netuid)),
    tryDataApiTier(
      env,
      request(`/api/v1/subnets/${netuid}/validators`),
      "METAGRAPH_NEURONS_SOURCE",
    ).then((v) => v ?? buildSubnetValidators([], netuid)),
  ]);
  return { concentration: { ...concentration }, performance, validators };
}
