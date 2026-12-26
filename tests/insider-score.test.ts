// The insider score: reading the deployment's method, the scoring of measured
// and missing signals under one, its decline, and the REST handler, router
// and MCP mirror. The method here is made up (tests/helpers).
import assert from "node:assert/strict";
import { afterEach, describe, test, vi } from "vitest";
import { z } from "zod";
import {
  buildSubnetInsiderScore,
  INSIDER_SCORE_CANNOT_SEE,
  insiderFactorPoints,
  insiderScoreMethod,
  scoreInsiderSignals,
} from "../src/insider-score.ts";
import type { InsiderSignal } from "../src/insider-signals.ts";
import type {
  InsiderLeversRead,
  InsiderSignalsRead,
  InsiderSignalsStore,
} from "../src/insider-signals-store.ts";
import type {
  OwnerLinksRead,
  OwnerLinksStore,
} from "../src/owner-links-store.ts";
import { SubnetInsiderScoreArtifactSchema } from "../schemas-src/routes/subnet-insider-score.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { handleSubnetInsiderScore } from "../workers/request-handlers/entities.ts";
import { handleRequest } from "../workers/api.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import {
  TEST_INSIDER_METHOD,
  TEST_INSIDER_METHOD_ENV,
} from "./helpers/insider-score-method.ts";
import type { Row } from "./row-type.ts";

const GROUPS: Record<string, InsiderSignal["group"]> = {
  C: "control",
  D: "self-dealing",
  E: "exit",
  G: "levers",
  O: "ownership",
};

const sig = (id: string, value: number | null): InsiderSignal => ({
  id,
  group: GROUPS[id[0]!]!,
  label: id,
  value,
  unit: "share",
  display_only: ["D5", "E3", "E5"].includes(id),
  current: null,
  window_days: null,
  basis: "",
  missing: value === null ? "unmeasured" : null,
  evidence: [],
  figures: [],
  detail: null,
});

// Every scored factor measured: 32 + 8 + 5 + 5 of 100.
const MEASURED: Record<string, number> = { C1: 0.8, D4: 0.2, D6: 0.5, E1: 0.3 };
const signals = (overrides: Record<string, number | null> = {}) => [
  ...Object.entries({ ...MEASURED, ...overrides }).map(([id, value]) =>
    sig(id, value),
  ),
  // In no factor of the method, whatever its value.
  sig("D5", 1),
  sig("E3", 1_000_000),
];
const score = (
  overrides: Record<string, number | null> = {},
  age: number | null = 400,
) => scoreInsiderSignals(signals(overrides), age, TEST_INSIDER_METHOD);

describe("the deployment's method", () => {
  afterEach(() => vi.restoreAllMocks());

  test("is read from its setting, once per value", () => {
    const method = insiderScoreMethod(TEST_INSIDER_METHOD_ENV);
    assert.deepEqual(method, TEST_INSIDER_METHOD);
    assert.equal(insiderScoreMethod({ ...TEST_INSIDER_METHOD_ENV }), method);
    assert.equal(insiderScoreMethod({}), null);
  });

  test("a malformed one is none, reported once without its content", () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const { factors, ...rest } = TEST_INSIDER_METHOD;
    const malformed = [
      "not json",
      JSON.stringify({ ...rest }),
      JSON.stringify({ ...rest, factors: {} }),
      JSON.stringify({ ...TEST_INSIDER_METHOD, extra: 1 }),
      JSON.stringify({
        ...rest,
        factors: { ...factors, C1: { weight: 40, low: 1, high: 1 } },
      }),
      JSON.stringify({
        ...TEST_INSIDER_METHOD,
        bands: { moderate: 40, elevated: 40, high: 60 },
      }),
    ];
    for (const text of malformed) {
      const env = { INSIDER_SCORE_METHOD_PARAMETERS: text };
      assert.equal(insiderScoreMethod(env), null, text);
      assert.equal(insiderScoreMethod(env), null, text);
    }
    assert.equal(report.mock.calls.length, malformed.length);
    for (const [message] of report.mock.calls)
      assert.equal(
        message,
        "INSIDER_SCORE_METHOD_PARAMETERS is malformed; insider scores are withheld.",
      );
  });

  test("a value scores linearly between its cut-offs, clamped to [0, 1]", () => {
    const factor = { weight: 1, low: 0.25, high: 0.75 };
    assert.equal(insiderFactorPoints(0.1, factor), 0);
    assert.equal(insiderFactorPoints(0.25, factor), 0);
    assert.equal(insiderFactorPoints(0.5, factor), 0.5);
    assert.equal(insiderFactorPoints(0.75, factor), 1);
    assert.equal(insiderFactorPoints(2, factor), 1);
  });
});

describe("scoreInsiderSignals", () => {
  test("every factor measured: the weight-averaged points times 100", () => {
    const scored = score();
    assert.equal(scored.score, 50);
    assert.equal(scored.band, "elevated");
    assert.equal(scored.withheld_reason, null);
    assert.equal(scored.young, false);
    // A factor states what was measured, and nothing of the method.
    assert.deepEqual(
      scored.factors.find((f) => f.id === "E1"),
      { id: "E1", group: "exit", label: "E1", value: 0.3, detail: null },
    );
    assert.deepEqual(
      scored.factors.map((f) => f.id),
      Object.keys(TEST_INSIDER_METHOD.factors),
    );
  });

  test("an unmeasured factor is left out and the rest rescale", () => {
    // (50 - 8) / 60
    const scored = score({ D4: null });
    assert.equal(scored.score, 70);
    assert.equal(scored.factors.find((f) => f.id === "D4")!.value, null);
  });

  test("with too little measured the score is withheld, without saying how much", () => {
    const reason = "Too few of the signals the score rests on are measured.";
    for (const scored of [
      score({ C1: null, D6: null, E1: null }),
      scoreInsiderSignals([], 400, { ...TEST_INSIDER_METHOD, min_coverage: 0 }),
    ]) {
      assert.equal(scored.score, null);
      assert.equal(scored.band, null);
      assert.equal(scored.withheld_reason, reason);
    }
  });

  test("without a method the score is withheld and the measured notices stay", () => {
    const scored = scoreInsiderSignals(signals({ D4: 1 }), 400, null);
    assert.equal(scored.score, null);
    assert.equal(
      scored.withheld_reason,
      "This deployment holds no scoring method.",
    );
    assert.deepEqual(scored.factors, []);
    assert.equal(scored.notices.length, 1);
    // Young is the method's judgement, so without one no subnet is.
    assert.equal(scoreInsiderSignals(signals(), 1, null).young, false);
  });

  test("a young subnet's control factors weigh less", () => {
    const scored = score({}, 29);
    assert.equal(scored.young, true);
    // (8 + 8 + 5 + 5) / 70
    assert.equal(scored.score, 37.1);
    assert.equal(score({}, 30).young, false);
    // An unknown age is not young.
    assert.equal(score({}, null).young, false);
  });

  test("a band starts where the method says", () => {
    const at = (points: number) =>
      score({ C1: points, D4: points, D6: points, E1: points * 0.6 });
    assert.equal(at(0).band, "low");
    assert.equal(at(0.299).band, "low");
    assert.equal(at(0.3).band, "moderate");
    assert.equal(at(0.4).band, "elevated");
    assert.equal(at(0.6).band, "high");
    assert.equal(at(1).score, 100);
  });
});

// A minimal subnet for the surfaces: the owner holds the one permitted
// validator; one outside miner earns all the paid incentive; nothing else
// is observed, so too little of the method is measured.
const hex = (byte: string) => byte.repeat(32);
const ss58 = (key: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(key, "hex"))) as string;
const OWNER = ss58(hex("0a"));
const OWNER_HOTKEY = ss58(hex("0b"));
const MINER = ss58(hex("3a"));
const MINER_HOTKEY = ss58(hex("3b"));
const CAPTURED_MS = 1_764_633_600_000;

const LINKS: OwnerLinksRead = {
  block_number: 9_000_000,
  captured_ms: CAPTURED_MS,
  owner_coldkey: OWNER,
  owner_hotkey: OWNER_HOTKEY,
  owner_hotkeys: [{ hotkey: OWNER_HOTKEY, uids: [0] }],
  accounts: [],
  child_keys: null,
  coverage: {
    relations_from: null,
    relations_through: null,
    relations_derived: false,
    stake_transfers_derived: false,
    transfers_from: null,
    transfers_through: null,
    transfers_folded: false,
  },
  transfers_capped: false,
  stake_transfers_capped: false,
};
const READ: InsiderSignalsRead = {
  block_number: 9_000_000,
  captured_ms: CAPTURED_MS,
  registered_at_block: null,
  days: [
    {
      day: "2025-12-02",
      block_number: 9_000_000,
      neurons: [
        {
          uid: 0,
          hotkey: OWNER_HOTKEY,
          coldkey: OWNER,
          validator_permit: true,
          stake: 100,
          dividends: 100,
          incentive: 0,
        },
        {
          uid: 1,
          hotkey: MINER_HOTKEY,
          coldkey: MINER,
          validator_permit: false,
          stake: 0,
          dividends: 0,
          incentive: 100,
        },
      ],
    },
  ],
  weights: null,
  registrants: [],
  registrants_capped: false,
  funders: null,
  funders_from: null,
};
const LEVERS: InsiderLeversRead = {
  holdings_alpha: null,
  emission: [],
  stake_days: null,
  stake_days_from: null,
  locks: null,
  decaying: null,
  outflows: null,
  outflows_capped: false,
  actions: null,
  entry_changes: null,
  split: null,
  split_before: null,
  burned_fractions: [],
  owner_events: null,
};
const stores = () => ({
  ...TEST_INSIDER_METHOD_ENV,
  INSIDER_SIGNALS_STORE: {
    inputs: async () => READ,
    levers: async () => LEVERS,
  } satisfies InsiderSignalsStore,
  OWNER_LINKS_STORE: { links: async () => LINKS } satisfies OwnerLinksStore,
});

describe("buildSubnetInsiderScore", () => {
  test("no read is the decline: no score, no factors, the reason and the method stated", () => {
    const data = buildSubnetInsiderScore(null, 7, TEST_INSIDER_METHOD);
    assert.equal(data.netuid, 7);
    assert.equal(data.method, "insider-test");
    assert.equal(data.score, null);
    assert.equal(data.band, null);
    assert.ok(data.withheld_reason);
    assert.deepEqual(data.factors, []);
    assert.deepEqual(data.notices, []);
    assert.deepEqual(data.cannot_see, [...INSIDER_SCORE_CANNOT_SEE]);
    SubnetInsiderScoreArtifactSchema.parse(data);
  });

  test("a read lists every factor; too little measured withholds the score", () => {
    const data = buildSubnetInsiderScore(
      { links: LINKS, inputs: READ, levers: LEVERS },
      7,
      TEST_INSIDER_METHOD,
    );
    // Only C1 is measured: 40 of 100.
    assert.equal(data.score, null);
    assert.match(data.withheld_reason as string, /^Too few/);
    assert.deepEqual(
      (data.factors as Row[]).map((f) => [f.id, f.value]),
      [
        ["C1", 1],
        ["D4", null],
        ["D6", null],
        ["E1", null],
      ],
    );
    assert.equal(data.observed_block, 9_000_000);
    assert.equal(data.young, false);
    SubnetInsiderScoreArtifactSchema.parse(data);
  });

  test("a deployment with no method names none and says why", () => {
    const data = buildSubnetInsiderScore(
      { links: LINKS, inputs: READ, levers: LEVERS },
      7,
      null,
    );
    assert.equal(data.method, null);
    assert.equal(data.score, null);
    assert.match(data.withheld_reason as string, /no scoring method/);
    SubnetInsiderScoreArtifactSchema.parse(data);
  });

  test("no answer carries the method's figures", () => {
    const schema = JSON.stringify(
      z.toJSONSchema(SubnetInsiderScoreArtifactSchema),
    );
    assert.doesNotMatch(schema, /"(weight|low|high|points|coverage)":/);
  });
});

describe("the REST handler and router", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;

  test("no bound store is the schema-stable decline", async () => {
    const res = await handleSubnetInsiderScore(
      new Request("https://api.metagraph.sh/api/v1/subnets/7/insider-score"),
      {} as unknown as Env,
      7,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as Row;
    assert.equal((body.data as Row).score, null);
    assert.equal(
      (body.meta as Row).artifact_path,
      "/metagraph/subnets/7/insider-score.json",
    );
  });

  test("the router dispatches the path to the bound stores", async () => {
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/subnets/7/insider-score"),
      stores() as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 200);
    const data = ((await res.json()) as Row).data as Row;
    assert.equal(data.method, "insider-test");
    assert.equal((data.factors as Row[]).length, 4);
  });

  test("a spent data budget is a 429 before any read", async () => {
    let limited = 0;
    let reads = 0;
    const count =
      <T>(value: T) =>
      async () => {
        reads += 1;
        return value;
      };
    const env = {
      INSIDER_SIGNALS_STORE: { inputs: count(READ), levers: count(LEVERS) },
      OWNER_LINKS_STORE: { links: count(LINKS) },
      DATA_RATE_LIMITER: {
        limit() {
          limited += 1;
          return Promise.resolve({ success: false });
        },
      },
    } as unknown as Env;
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/subnets/7/insider-score"),
      env,
      ctx,
    );
    assert.equal(res.status, 429);
    assert.equal(limited, 1);
    assert.equal(reads, 0);
  });

  test("testnet has no variant", async () => {
    const res = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/testnet/subnets/7/insider-score",
      ),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 404);
  });

  test("rejects a query parameter: the method is fixed", async () => {
    const res = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/subnets/7/insider-score?method=v2",
      ),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 400);
  });
});

describe("the MCP mirror", () => {
  test("get_subnet_insider_score answers the same reading", async () => {
    const res = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "get_subnet_insider_score",
            arguments: { netuid: 7 },
          },
        }),
      }),
      { ...createLocalArtifactEnv(), ...stores() } as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    const body = (await res.json()) as Row;
    const data = (body.result as Row).structuredContent as Row;
    assert.equal(data.method, "insider-test");
    assert.equal((data.factors as Row[]).length, 4);
  });
});
