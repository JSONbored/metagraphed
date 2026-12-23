import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  CHAIN_HISTORY_ROUTE_PATHS,
  CHAIN_HISTORY_SERVED_OFF_MAINNET,
} from "../../../../../src/chain-history-routes.ts";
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
      "/api/v1/extrinsics/9750433-0",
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
      "/api/v1/extrinsics/9750433-",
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

// The refusal lives in the query layer (fetchList and chainHistoryFetch), not
// in apiFetch, so the global entry does not carry the route table. That leaves
// it to every caller: a chain-history path handed straight to apiFetch would be
// requested off mainnet again, and answered with the 404 the UI exists to
// avoid. So every literal path any UI source hands to apiFetch is read here.
describe("no chain-history path reaches apiFetch around the refusal", () => {
  const SRC = fileURLToPath(new URL("../..", import.meta.url));
  // A parameter is an interpolation (read here as the HOLE marker) or a
  // literal of the refusal's own shapes, so a fixed sibling such as
  // /blocks/summary is not taken for /blocks/{ref}.
  const HOLE = "\u0000";
  const LOOSE = CHAIN_HISTORY_ROUTE_PATHS.map(
    (template) =>
      new RegExp(`^${template.replace(/\{[^/]+\}/g, `(?:${HOLE}|\\d+|0x[0-9a-fA-F]{64})`)}$`),
  );
  const CALL = /\b(apiFetch|chainHistoryFetch)(?:<[^>]*>)?\(\s*[`"']([^`"']+)[`"']/g;

  function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return sources(path);
      return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
    });
  }

  function chainHistoryCalls(text: string): { callee: string; literal: string }[] {
    return [...text.matchAll(CALL)]
      .map(([, callee, literal]) => ({ callee, literal }))
      .filter(({ literal }) => {
        const path = literal.replace(/\$\{[^}]*\}/g, HOLE).split("?")[0];
        return LOOSE.some((pattern) => pattern.test(path));
      });
  }

  it("names a direct call it is shown, and passes the wrapped and the sibling", () => {
    const calls = chainHistoryCalls(
      [
        "apiFetch<unknown>(`/api/v1/blocks/${ref}/events?limit=5`, opts);",
        'apiFetch("/api/v1/chain-events");',
        "chainHistoryFetch<unknown>(`/api/v1/extrinsics/${hash}`);",
        'apiFetch<unknown>("/api/v1/blocks/summary");',
      ].join("\n"),
    );
    expect(calls.map(({ callee }) => callee)).toEqual([
      "apiFetch",
      "apiFetch",
      "chainHistoryFetch",
    ]);
  });

  it("is refused before the request at every call site", () => {
    const direct: string[] = [];
    let wrapped = 0;
    for (const file of sources(SRC)) {
      for (const { callee, literal } of chainHistoryCalls(readFileSync(file, "utf8"))) {
        if (callee === "apiFetch") direct.push(`${file}: ${literal}`);
        else wrapped += 1;
      }
    }
    expect(direct, "route these through chainHistoryFetch").toEqual([]);
    // The reach, as a floor: the wrapped calls in the query modules. A drop
    // means the walk stopped seeing them, not that they went away.
    expect(wrapped).toBeGreaterThanOrEqual(9);
  });
});
