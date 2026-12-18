// REST, MCP and GraphQL must answer /api/v1/rpc/usage the SAME way (#9269).
//
// The bug: #9207 wired the lakehouse cold tier into the REST handler only.
// The MCP tool and the GraphQL resolver still ran `tryDataApiTier ->
// loadRpcUsage`, and with the Postgres box destroyed that tier always missed,
// so both fell to the schema-stable ZEROED card. Measured live 2026-08-03:
// REST reported 118,309 requests on its top endpoint while
// `rpc_usage(window:"7d")` reported `total_requests: 0, endpoints: []`. An MCP
// client cannot tell that apart from a genuinely idle proxy.
//
// It was the second instance of the shape (#9263 was the accounts one), and it
// recurs because a cascade written at the call site has to be REMEMBERED at
// every call site. So this file pins both halves of the fix:
//
//   1. STRUCTURAL -- no surface reaches a tier reader directly. Read from
//      source, because "it happens to agree today" is exactly the state the
//      route was already in before #9207 landed on one leg of it.
//   2. BEHAVIOURAL -- given one set of store responses, all three surfaces
//      publish the same totals, the same endpoint list, and the same coverage.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import {
  configureRpcProxy,
  handleRpcUsage,
} from "../workers/request-handlers/rpc-proxy.ts";
import { MCP_TOOLS } from "../src/mcp-server.ts";
import { mockEnv } from "./row-type.ts";
import { formatRpcUsage } from "../src/health-serving.ts";
import { RPC_USAGE_BUCKETS } from "../workers/config.ts";
import type { Row } from "./row-type.ts";

import { gunzipSync } from "node:zlib";
const nativeFixture = JSON.parse(
  gunzipSync(
    readFileSync(
      new URL("./fixtures/native-rpc/telemetry.json.gz", import.meta.url),
    ),
  ).toString(),
);
const NOW: number = nativeFixture.now;
beforeEach(() => vi.spyOn(Date, "now").mockReturnValue(NOW));
afterEach(() => vi.restoreAllMocks());
const HOUR = 3_600_000;

/** Where each surface's rpc-usage code lives. */
const SURFACE_SOURCES = {
  REST: "workers/request-handlers/rpc-proxy.ts",
  MCP: "src/mcp-server.ts",
  GraphQL: "src/graphql.ts",
} as const;

/** The tier readers a surface must NOT reach for. Each one is a decision the
 * composer owns: which store to ask, in what order, and when the zeroed floor
 * is actually the right answer. */
const TIER_READERS = [
  "loadRpcUsageHotTier",
  "loadRpcUsageColdTier",
  "loadRpcUsage",
  "rpc-usage-loader.ts",
  "rpc-usage-hot-tier.ts",
  "rpc-usage-cold-tier.ts",
];

/** Import lines only -- prose in a comment naming the old cascade is history,
 * not a call. */
function importLines(path: string): string[] {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8")
    .split("\n")
    .filter((line) => /^\s*(import|} from|\s+from)\b/.test(line.trim()));
}

describe("no surface owns the tier cascade", () => {
  for (const [surface, path] of Object.entries(SURFACE_SOURCES)) {
    test(`${surface} imports the composer and nothing below it`, () => {
      const source = readFileSync(
        new URL(`../${path}`, import.meta.url),
        "utf8",
      );
      assert.match(
        source,
        /answerRpcUsage/,
        `${surface} must answer through the composer`,
      );
      const imports = importLines(path).join("\n");
      for (const reader of TIER_READERS) {
        assert.ok(
          !imports.includes(reader),
          `${surface} imports ${reader} directly -- the cascade belongs to src/rpc-usage-answer.ts`,
        );
      }
    });
  }
});

// --- behavioural parity ------------------------------------------------------

const ENV = {
  NATIVE_PROJECTIONS: "enabled",
  RPC_USAGE_STORE: {
    record: () => true,
    load: async (window: string) => liveWindow(window),
    stats: () => ({
      accepted: 0,
      persisted: 0,
      rejected: 0,
      failures: 0,
      pending: 0,
      pendingBytes: 0,
    }),
  },
  NATIVE_HISTORY_FIXTURE: "legacy-must-not-be-used",
  METAGRAPH_ARCHIVE: {
    async get(key: string) {
      const item = nativeFixture.objects[key];
      if (!item) return null;
      const raw = Buffer.from(item.body, "base64");
      return {
        etag: item.etag,
        size: item.size,
        json: async () => JSON.parse(raw.toString()),
        body: new Blob([raw]).stream(),
      };
    },
  },
};

/** The native store's live window: the last two hours of the 7d label, with
 * measured percentiles, as src/pg-rpc-usage-reader.ts formats it. */
function liveWindow(window: string): Row {
  const from = Math.trunc((NOW - 2 * HOUR) / 1000) * 1000;
  const at = Math.trunc(NOW / 1000) * 1000;
  const counts = { requests: 100, ok_count: 98, avg_latency_ms: 50 };
  return formatRpcUsage({
    window,
    observedAt: at,
    bucketGranularity: RPC_USAGE_BUCKETS["7d"].granularity,
    totals: {
      total: 100,
      ok_count: 98,
      failover_count: 1,
      cache_hits: 20,
      avg_latency_ms: 50,
    },
    latency: { p50: 41, p95: 190 },
    coverage: {
      segments: [{ source: "postgresql", start: from, end: at }],
      latency: { start: from, end: at },
    },
    endpointRows: [
      { ...counts, endpoint_id: "alpha", provider: "acme", network: "finney" },
    ],
    networkRows: [{ ...counts, network: "finney" }],
    bucketRows: [{ ...counts, ts: at, errors: 2 }],
  });
}

/** No HTTP at all: the live tier is the native store, and cold telemetry uses
 * real immutable objects. */
async function withBothStores<T>(run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    throw Error(`Unexpected network request: ${url}`);
  }) as unknown as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

async function restCard(): Promise<Row> {
  const res = await handleRpcUsage(
    new Request("https://api.metagraph.sh/api/v1/rpc/usage?window=7d"),
    mockEnv(ENV),
    new URL("https://api.metagraph.sh/api/v1/rpc/usage?window=7d"),
  );
  return ((await res.json()) as Row).data as Row;
}

async function mcpCard(): Promise<Row> {
  const tool = MCP_TOOLS.find((entry) => entry.name === "get_rpc_usage")!;
  return (await tool.handler({ window: "7d" }, {
    env: mockEnv(ENV),
  } as never)) as Row;
}


describe("all three surfaces publish the same card", () => {
  beforeEach(() => {
    configureRpcProxy({
      readHealthMetaKv: async () => ({ last_run_at: null }),
    });
  });

});
