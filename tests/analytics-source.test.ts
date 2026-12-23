// meta.source names where an answer's figures come from. The shared meta used
// to stamp the endpoint prober on every live route, chain figures included.
import assert from "node:assert/strict";
import { test } from "vitest";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { SOURCES } from "../src/field-provenance.ts";
import { handleRequest } from "../workers/api.ts";
import type { Row } from "./row-type.ts";

const EXPECTED: Record<string, string> = {
  "/api/v1/chain/activity": "chain-extrinsics",
  "/api/v1/chain/calls": "chain-extrinsics",
  "/api/v1/chain/signers": "chain-extrinsics",
  "/api/v1/chain/fees": "chain-extrinsics",
  "/api/v1/chain/transfers": "chain-events",
  "/api/v1/chain/transfer-pairs": "chain-events",
  "/api/v1/chain/stake-flow": "chain-events",
  "/api/v1/chain/alpha-volume": "chain-events+tao-usd",
  "/api/v1/chain/weights": "chain-events",
  "/api/v1/chain/weights/setters": "chain-events",
  "/api/v1/chain/serving": "chain-events",
  "/api/v1/chain/prometheus": "chain-events",
  "/api/v1/chain/registrations": "chain-events",
  "/api/v1/chain/deregistrations": "chain-events",
  "/api/v1/chain/stake-moves": "chain-events",
  "/api/v1/chain/stake-transfers": "chain-events",
  "/api/v1/chain/axon-removals": "chain-state",
  "/api/v1/chain/subnet-changes": "chain-state",
  "/api/v1/chain/subnet-lifecycle": "chain-state",
  "/api/v1/chain/delegation-returns?netuid=7": "chain-state+tao-usd",
  "/api/v1/chain/watchlist-changes?netuids=7": "chain-state+chain-events",
  "/api/v1/chain/subnet-screener":
    "chain-state+chain-events+tao-usd+registry+economics+live-cron-prober",
  "/api/v1/subnets/7/emission-recipients": "chain-state+tao-usd",
  "/api/v1/subnets/7/trajectory": "registry+economics",
  "/api/v1/economics/trends": "economics",
  "/api/v1/rpc/usage": "rpc-proxy",
  // The probes' own answers.
  "/api/v1/subnets/7/uptime": "live-cron-prober",
  "/api/v1/subnets/7/health/percentiles": "live-cron-prober",
  "/api/v1/subnets/7/health/incidents": "live-cron-prober",
  "/api/v1/incidents": "live-cron-prober",
};

test("every live analytics route names its own source", async () => {
  const known = new Set<string>(Object.values(SOURCES));
  for (const [path, source] of Object.entries(EXPECTED)) {
    const res = await handleRequest(
      new Request(`https://api.metagraph.sh${path}`),
      createLocalArtifactEnv() as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    assert.equal(res.status, 200, path);
    assert.equal(((await res.json()) as Row).meta.source, source, path);
    for (const part of source.split("+")) assert.ok(known.has(part), part);
  }
});
