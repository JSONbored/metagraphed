import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiFetch } from "./client";
import { DEFINITIONS } from "./definitions";
import { subnetScreenQuery } from "./queries/subnet-screener";
import {
  buildCondition,
  describeCondition,
  formatMetric,
  missingReasons,
  parseNetuidList,
  parseScreenFilter,
  readScreens,
  SCREEN_COLUMNS,
  SCREEN_DEFINITIONS,
  writeScreens,
  type ScreenedSubnet,
} from "./subnet-screen";

vi.mock("./client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./client")>();
  return { ...actual, apiFetch: vi.fn() };
});

const condition = (metric: string, value: string, op: "gte" | "lte" = "gte") =>
  buildCondition({ metric, op, value });

describe("filters", () => {
  it("sends a percentage as the exact fraction it is", () => {
    expect(condition("delegation_tao_return", "5")).toBe("delegation_tao_return:gte:0.05");
    expect(condition("delegation_tao_return", "0.1")).toBe("delegation_tao_return:gte:0.001");
    expect(condition("max_drawdown", "-12.5")).toBe("max_drawdown:gte:-0.125");
    expect(condition("endpoints_ok_share", "100", "lte")).toBe("endpoints_ok_share:lte:1");
    expect(condition("volatility", "0")).toBe("volatility:gte:0");
    expect(condition("pool_tao", " 1000 ")).toBe("pool_tao:gte:1000");
    expect(condition("alpha_price_tao", "0.0250")).toBe("alpha_price_tao:gte:0.025");
  });

  it("refuses what is no number and what is no metric", () => {
    for (const value of ["", "abc", "1e3", "1,000", "5%"])
      expect(condition("pool_tao", value)).toBeNull();
    expect(condition("score", "1")).toBeNull();
  });

  it("keeps a link's known conditions and drops the rest", () => {
    expect(parseScreenFilter("pool_tao:gte:1000,score:gt:1,nonsense,max_drawdown:lt:-0.2")).toEqual(
      ["pool_tao:gte:1000", "max_drawdown:lt:-0.2"],
    );
    expect(parseScreenFilter("")).toEqual([]);
    expect(parseScreenFilter(Array(20).fill("pool_tao:gte:1").join(","))).toHaveLength(12);
  });

  it("keeps the netuids of a typed list", () => {
    expect(parseNetuidList("1, 7,64")).toBe("1,7,64");
    expect(parseNetuidList("7, x, -1, 65536, 1.5,")).toBe("7");
    expect(parseNetuidList("")).toBe("");
  });

  it("reads back in the reader's units", () => {
    expect(describeCondition("max_drawdown:gte:-0.125")).toBe("Drawdown ≥ -12.50%");
    expect(describeCondition("validators:lt:9")).toBe("Validators < 9");
  });
});

it("prints every unit, and a dash for a missing reading", () => {
  for (const { unit } of SCREEN_COLUMNS) {
    expect(formatMetric(unit, null)).toBe("—");
    expect(formatMetric(unit, 0.5)).toMatch(/\d/);
  }
});

it("defines every column in one sentence and collides with no other term", () => {
  expect(Object.keys(SCREEN_DEFINITIONS)).toHaveLength(SCREEN_COLUMNS.length);
  for (const [term, sentence] of Object.entries(SCREEN_DEFINITIONS)) {
    expect(sentence.endsWith("."), term).toBe(true);
    expect(sentence.match(/\. /g), term).toBeNull();
    expect(term in DEFINITIONS, term).toBe(false);
  }
});

it("names a blank's reason in the table's own labels", () => {
  const row = {
    missing: [
      { reason: "immune", metrics: ["deregistration_rank"] },
      { reason: "something_new", metrics: ["a_new_metric"] },
    ],
  } as unknown as ScreenedSubnet;
  expect(missingReasons(row)).toEqual([
    {
      reason: "Immune subnets have no place in the pruning order.",
      labels: ["Deregistration rank"],
    },
    { reason: "Not available.", labels: ["a_new_metric"] },
  ]);
});

describe("saved screens", () => {
  let held: string | null = null;
  beforeEach(() => {
    held = null;
    vi.stubGlobal("window", {
      localStorage: {
        getItem: () => held,
        setItem: (_: string, value: string) => {
          held = value;
        },
      },
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the newest twenty and survives a damaged store", () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ name: `${i}`, search: "{}" }));
    expect(writeScreens(many)).toHaveLength(20);
    expect(readScreens()[0]!.name).toBe("0");
    held = "{";
    expect(readScreens()).toEqual([]);
    held = JSON.stringify([{ name: 1 }, null, { name: "a", search: "{}" }]);
    expect(readScreens()).toEqual([{ name: "a", search: "{}" }]);
    held = "{}";
    expect(readScreens()).toEqual([]);
  });

  it("says when the browser cannot keep one", () => {
    vi.stubGlobal("window", {
      localStorage: {
        setItem: () => {
          throw new Error("full");
        },
      },
    });
    expect(writeScreens([])).toBeNull();
  });
});

it("asks for the whole network and fails on an unavailable read", async () => {
  const client = new QueryClient();
  const screen = {
    window: "30d" as const,
    exit: 250,
    filter: "pool_tao:gte:1000",
    subnets: "1,7",
    sort: "turnover",
    order: "asc",
  };
  vi.mocked(apiFetch).mockResolvedValue({
    data: { total: 0, subnets: [] },
    meta: {},
    url: "/fixture",
  });
  await client.fetchQuery(subnetScreenQuery(screen));
  expect(vi.mocked(apiFetch).mock.lastCall![1]?.params).toEqual({
    window: "30d",
    exit_tao: 250,
    limit: 256,
    filter: "pool_tao:gte:1000",
    netuids: "1,7",
    sort: "turnover",
    order: "asc",
  });
  vi.mocked(apiFetch).mockResolvedValue({
    data: { total: null, subnets: [] },
    meta: {},
    url: "/fixture",
  });
  const bare = { ...screen, filter: "", subnets: "", sort: "" };
  await expect(client.fetchQuery(subnetScreenQuery(bare))).rejects.toThrow();
  expect(vi.mocked(apiFetch).mock.lastCall![1]?.params).toEqual({
    window: "30d",
    exit_tao: 250,
    limit: 256,
  });
});
