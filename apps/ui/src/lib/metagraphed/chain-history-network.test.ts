import { afterEach, describe, expect, it } from "vitest";
import { CHAIN_HISTORY_SERVED_OFF_MAINNET } from "../../../../../src/chain-history-routes.ts";
import {
  chainHistoryUnservedOffMainnet,
  refuseUnservedChainHistory,
} from "./chain-history-network";
import { ApiError } from "./client";
import { setNetwork } from "./config";

const HASH = `0x${"ab".repeat(32)}`;

describe("chainHistoryUnservedOffMainnet", () => {
  it("names every chain-history path the UI requests while only mainnet is ingested", () => {
    expect(CHAIN_HISTORY_SERVED_OFF_MAINNET).toBe(false);
    for (const path of [
      "/api/v1/blocks",
      "/api/v1/blocks/9641204",
      `/api/v1/blocks/${HASH}`,
      "/api/v1/blocks/9641204/extrinsics",
      "/api/v1/blocks/9641204/events",
      "/api/v1/blocks/9641204/chain-events",
      "/api/v1/extrinsics",
      `/api/v1/extrinsics/${HASH}`,
      "/api/v1/chain-events",
      "/api/v1/chain-events/stats",
      "/api/v1/export/chain-events",
    ]) {
      expect(chainHistoryUnservedOffMainnet(path), path).toBe(true);
    }
  });

  it("leaves every other route to the API, the projection summary included", () => {
    for (const path of [
      "/api/v1/blocks/summary",
      "/api/v1/blocks/latest",
      "/api/v1/blocks/9641204/extrinsics/extra",
      "/api/v1/subnets",
      "/api/v1/chain/stake-flow",
      "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/history",
      "/metagraph/blocks.json",
    ]) {
      expect(chainHistoryUnservedOffMainnet(path), path).toBe(false);
    }
  });
});

describe("refuseUnservedChainHistory", () => {
  afterEach(() => setNetwork("mainnet"));

  it("refuses testnet chain history with the API's network-partition 404", () => {
    setNetwork("testnet");
    let thrown: unknown;
    try {
      refuseUnservedChainHistory("/api/v1/blocks");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ApiError);
    expect(thrown).toMatchObject({ status: 404, code: "not_found", network: "testnet" });
    expect(() => refuseUnservedChainHistory("/api/v1/blocks/summary")).not.toThrow();
  });

  it("lets mainnet ask for everything", () => {
    setNetwork("mainnet");
    expect(() => refuseUnservedChainHistory("/api/v1/blocks")).not.toThrow();
  });
});
