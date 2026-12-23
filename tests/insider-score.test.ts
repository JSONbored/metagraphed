// The insider score: method insider-v2's weights and anchors, the scoring of
// measured and missing signals, its decline, and the REST handler, router
// and MCP mirror.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  buildSubnetInsiderScore,
  INSIDER_SCORE_CANNOT_SEE,
  INSIDER_SCORE_FACTORS,
  INSIDER_SCORE_METHOD,
  INSIDER_SCORE_MIN_COVERAGE,
  INSIDER_YOUNG_DAYS,
  insiderFactorPoints,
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

// Every scored factor measured: each value's points, times its weight, sum
// to 50 of 100.
const MEASURED: Record<string, number> = {
  C1: 0.5, // 0.5 x 11
  C2: 0.8, // 1 x 9
  C3: 0.2, // 0 x 7
  D1: 0.35, // 0.5 x 11
  D2: 0.1, // 0 x 6
  D3: 5, // 1 x 5
  D4: 0.5, // 0.5 x 8
  D6: 0.475, // 0.45 x 10
  E1: 0.3, // 0.5 x 15
  E2: 1, // 0.5 x 6
  G2: 0.18, // 0 x 2
  G3: 0.4, // 1 x 2
  G4: 3, // 1 x 4
  O1: 0, // 0 x 4
};
const signals = (overrides: Record<string, number | null> = {}) => [
  ...Object.entries({ ...MEASURED, ...overrides }).map(([id, value]) =>
    sig(id, value),
  ),
  // Shown only: never a factor, whatever its value.
  sig("D5", 1),
  sig("E3", 1_000_000),
  sig("E5", 9),
];

describe("method insider-v2", () => {
  test("the weights sum to 100: control 27, self-dealing 40, exit 21, levers 8, ownership 4", () => {
    const byGroup = new Map<string, number>();
    for (const [id, factor] of Object.entries(INSIDER_SCORE_FACTORS))
      byGroup.set(id[0]!, (byGroup.get(id[0]!) ?? 0) + factor.weight);
    assert.deepEqual(Object.fromEntries(byGroup), {
      C: 27,
      D: 40,
      E: 21,
      G: 8,
      O: 4,
    });
    assert.equal(INSIDER_SCORE_METHOD, "insider-v2");
  });

  test("a value scores linearly between its anchors, clamped to [0, 1]", () => {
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
    const scored = scoreInsiderSignals(signals(), 400);
    assert.equal(scored.score, 50);
    assert.equal(scored.band, "elevated");
    assert.equal(scored.coverage, 1);
    assert.equal(scored.withheld_reason, null);
    assert.equal(scored.young, false);
    assert.deepEqual(
      scored.factors.map((f) => f.id),
      Object.keys(INSIDER_SCORE_FACTORS),
    );
    const e1 = scored.factors.find((f) => f.id === "E1")!;
    assert.deepEqual(
      [e1.value, e1.weight, e1.low, e1.high],
      [0.3, 15, 0.1, 0.5],
    );
    assert.ok(Math.abs(e1.points! - 0.5) < 1e-9);
  });

  test("an unmeasured factor scores nothing and the rest rescale", () => {
    const scored = scoreInsiderSignals(signals({ C2: null }), 400);
    // (50 - 9) / 91
    assert.equal(scored.score, 45.1);
    assert.equal(scored.band, "moderate");
    assert.equal(scored.coverage, 0.91);
    assert.equal(scored.factors.find((f) => f.id === "C2")!.points, null);
  });

  test("below the coverage floor the score is withheld with its reason", () => {
    const missing = Object.fromEntries(
      ["E1", "E2", "G2", "G3", "G4", "O1"].map((id) => [id, null]),
    );
    const scored = scoreInsiderSignals(signals(missing), 400);
    assert.ok(scored.coverage < INSIDER_SCORE_MIN_COVERAGE);
    assert.equal(scored.score, null);
    assert.equal(scored.band, null);
    assert.match(scored.withheld_reason!, /67% of the method's weight/);
  });

  test("a young subnet's control factors weigh half", () => {
    const scored = scoreInsiderSignals(signals(), INSIDER_YOUNG_DAYS - 30);
    assert.equal(scored.young, true);
    assert.deepEqual(
      scored.factors.filter((f) => f.group === "control").map((f) => f.weight),
      [5.5, 4.5, 3.5],
    );
    // (2.75 + 4.5 + 0 + 35.5) / 86.5
    assert.equal(scored.score, 49.4);
    // An unknown age is not young.
    assert.equal(scoreInsiderSignals(signals(), null).young, false);
  });

  test("the bands split at 25, 50 and 75", () => {
    const at = (points: number) =>
      scoreInsiderSignals(
        signals(
          Object.fromEntries(
            Object.entries(INSIDER_SCORE_FACTORS).map(([id, f]) => [
              id,
              f.low + points * (f.high - f.low),
            ]),
          ),
        ),
        400,
      );
    assert.equal(at(0).band, "low");
    assert.equal(at(0.249).band, "low");
    assert.equal(at(0.25).band, "moderate");
    assert.equal(at(0.5).band, "elevated");
    assert.equal(at(0.75).band, "high");
    assert.equal(at(1).score, 100);
  });
});

// A minimal subnet for the surfaces: the owner holds the one permitted
// validator; one outside miner earns all the paid incentive; nothing else
// is observed, so most of the method's weight is unmeasured.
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
  INSIDER_SIGNALS_STORE: {
    inputs: async () => READ,
    levers: async () => LEVERS,
  } satisfies InsiderSignalsStore,
  OWNER_LINKS_STORE: { links: async () => LINKS } satisfies OwnerLinksStore,
});

describe("buildSubnetInsiderScore", () => {
  test("no read is the decline: no score, no factors, the reason and the method stated", () => {
    const data = buildSubnetInsiderScore(null, 7);
    assert.equal(data.netuid, 7);
    assert.equal(data.method, "insider-v2");
    assert.equal(data.score, null);
    assert.equal(data.band, null);
    assert.equal(data.coverage, null);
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
    );
    // C1, C3, D1 and G3 measured: 31 of 100.
    assert.equal(data.coverage, 0.31);
    assert.equal(data.score, null);
    assert.match(data.withheld_reason as string, /31%/);
    assert.equal((data.factors as Row[]).length, 14);
    assert.equal(data.observed_block, 9_000_000);
    assert.equal(data.young, false);
    SubnetInsiderScoreArtifactSchema.parse(data);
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
    assert.equal((data.factors as Row[]).length, 13);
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
    assert.equal(data.method, "insider-v2");
    assert.equal(data.coverage, 0.34);
  });
});
