// The top-holder leaderboard's flows from the chain core's account rollups,
// for the holdings leg's own accounts: a read whose statement count is fixed
// by the code, not by how many accounts the leg names, and which declines
// rather than publishing a partial flow. The SQL itself runs on TimescaleDB in
// tests/chain-core-top-holder-flows.tsdb.ts.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  loadChainCoreTopHolderFlows,
  TOP_HOLDER_FLOW_ACCOUNT_CAP,
  TOP_HOLDER_FLOW_WINDOW_SQL,
} from "../src/chain-core-top-holder-flows.ts";

const NOW = Date.parse("2026-11-08T12:00:00Z");
/** The leaderboard's windows (src/top-holders-flow-tier.ts), whose compute
 * test reaches this read through the lane. */
const TOP_HOLDERS_FLOW_WINDOW_DAYS = {
  net_flow_7d: 7,
  net_flow_30d: 30,
  net_flow_90d: 90,
};

function coreStore(window: Record<string, unknown> | null) {
  const calls: { sql: string; values?: unknown[] }[] = [];
  const store = {
    async query(sql: string, values?: unknown[]) {
      calls.push({ sql, values });
      if (sql === TOP_HOLDER_FLOW_WINDOW_SQL) return window ? [window] : [];
      const named = String(values?.at(-1)).split(",");
      return named.map((coldkey) => ({ coldkey, net_flow_7d: 1 }));
    },
  };
  return { calls, env: { NATIVE_CHAIN_READ_STORE: { store } } };
}

const accounts = (n: number) =>
  Array.from({ length: n }, (_, i) => `5Account${i}`);
const ROLLED = { rolled: true, whole_from: "2026-01-01" };

describe("loadChainCoreTopHolderFlows", () => {
  test("reads in two statements whatever the set's size", async () => {
    for (const n of [1, 100, TOP_HOLDER_FLOW_ACCOUNT_CAP]) {
      const { calls, env } = coreStore(ROLLED);
      const rows = await loadChainCoreTopHolderFlows(
        env,
        "mainnet",
        NOW,
        accounts(n),
        TOP_HOLDERS_FLOW_WINDOW_DAYS,
      );
      assert.equal(rows?.length, n);
      assert.equal(calls.length, 2, `${n} accounts`);
      // The set is one bound value, never a statement or a placeholder each.
      const flows = calls[1]!;
      assert.deepEqual(flows.values?.at(-1), accounts(n).join(","));
      assert.equal(flows.values?.length, 3 * 2 + 3);
      assert.match(
        flows.sql,
        /a\.ss58 = ANY\(string_to_array\(\?::text, ','\)\)/,
      );
    }
  });

  test("names each window's first UTC day, the widest bounding the rows", async () => {
    const { calls, env } = coreStore(ROLLED);
    await loadChainCoreTopHolderFlows(
      env,
      "mainnet",
      NOW,
      ["5A"],
      TOP_HOLDERS_FLOW_WINDOW_DAYS,
    );
    assert.deepEqual(calls[0]!.values, ["finney"]);
    assert.deepEqual(calls[1]!.values, [
      "2026-11-02",
      "2026-11-02",
      "2026-10-10",
      "2026-10-10",
      "2026-08-11",
      "2026-08-11",
      "finney",
      "2026-08-11",
      "5A",
    ]);
  });

  test("the widest window bounds the rows in whatever order the windows come", async () => {
    const { calls, env } = coreStore(ROLLED);
    await loadChainCoreTopHolderFlows(env, "mainnet", NOW, ["5A"], {
      net_flow_90d: 90,
      net_flow_7d: 7,
    });
    assert.equal(calls[1]!.values?.at(-2), "2026-08-11");
  });

  test("a window name that is not a plain column is refused before any read", async () => {
    for (const windows of [{}, { "net flow": 7 }, { "x; DROP": 1 }] as Record<
      string,
      number
    >[]) {
      const { calls, env } = coreStore(ROLLED);
      await assert.rejects(
        loadChainCoreTopHolderFlows(env, "mainnet", NOW, ["5A"], windows),
        /Invalid top-holder flow windows/,
      );
      assert.equal(calls.length, 0);
    }
  });

  test("declines while the fill is pending, before the floor, or past the cap", async () => {
    for (const window of [
      { rolled: false, whole_from: "2026-01-01" },
      { rolled: true, whole_from: null },
      // The widest window starts 2026-08-11: a floor whose next day is later
      // leaves that window's first day partly unheld.
      { rolled: true, whole_from: "2026-08-12" },
      null,
    ]) {
      const { calls, env } = coreStore(window);
      assert.equal(
        await loadChainCoreTopHolderFlows(
          env,
          "mainnet",
          NOW,
          ["5A"],
          TOP_HOLDERS_FLOW_WINDOW_DAYS,
        ),
        null,
        JSON.stringify(window),
      );
      assert.equal(calls.length, 1);
    }
    const edge = coreStore({ rolled: true, whole_from: "2026-08-11" });
    assert.ok(
      await loadChainCoreTopHolderFlows(
        edge.env,
        "mainnet",
        NOW,
        ["5A"],
        TOP_HOLDERS_FLOW_WINDOW_DAYS,
      ),
    );
    const over = coreStore(ROLLED);
    assert.equal(
      await loadChainCoreTopHolderFlows(
        over.env,
        "mainnet",
        NOW,
        accounts(TOP_HOLDER_FLOW_ACCOUNT_CAP + 1),
        TOP_HOLDERS_FLOW_WINDOW_DAYS,
      ),
      null,
    );
    assert.equal(over.calls.length, 0);
  });

  test("an empty set reads the window alone, and no store reads nothing", async () => {
    const { calls, env } = coreStore(ROLLED);
    assert.deepEqual(
      await loadChainCoreTopHolderFlows(
        env,
        "mainnet",
        NOW,
        [],
        TOP_HOLDERS_FLOW_WINDOW_DAYS,
      ),
      [],
    );
    assert.equal(calls.length, 1);
    assert.equal(
      await loadChainCoreTopHolderFlows(
        {},
        "mainnet",
        NOW,
        ["5A"],
        TOP_HOLDERS_FLOW_WINDOW_DAYS,
      ),
      null,
    );
  });

  test("a failed read declines and says so", async () => {
    const env = {
      NATIVE_CHAIN_READ_STORE: {
        store: {
          query: async () => {
            throw new Error("core down");
          },
        },
      },
    };
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (line: string) => warned.push(line);
    try {
      assert.equal(
        await loadChainCoreTopHolderFlows(
          env,
          "mainnet",
          NOW,
          ["5A"],
          TOP_HOLDERS_FLOW_WINDOW_DAYS,
        ),
        null,
      );
    } finally {
      console.warn = warn;
    }
    assert.equal(JSON.parse(warned[0]!).event, "top-holder-flows-unread");
    assert.equal(JSON.parse(warned[0]!).message, "core down");
  });

  test("a failure that is not an Error is still reported by its text", async () => {
    const env = {
      NATIVE_CHAIN_READ_STORE: {
        store: {
          query: async () => {
            throw "socket closed";
          },
        },
      },
    };
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (line: string) => warned.push(line);
    try {
      assert.equal(
        await loadChainCoreTopHolderFlows(
          env,
          "mainnet",
          NOW,
          ["5A"],
          TOP_HOLDERS_FLOW_WINDOW_DAYS,
        ),
        null,
      );
    } finally {
      console.warn = warn;
    }
    assert.equal(JSON.parse(warned[0]!).message, "socket closed");
  });
});
