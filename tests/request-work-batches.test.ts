import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { loadSubnetSnapshotCards } from "../workers/data-api.ts";
import { buildConcentration } from "../src/concentration.ts";
import { buildSubnetPerformance } from "../src/subnet-performance.ts";
import {
  buildSubnetValidators,
  NEURON_COLUMNS,
} from "../src/metagraph-neurons.ts";
import { FEATURED_HOTKEY_SET } from "../generated/featured-validators.ts";
import { loadValidatorDetailBatchTier } from "../src/validator-detail-batch-tier.ts";
import { loadSubnetSnapshotCardsTier } from "../src/subnet-snapshot-cards-tier.ts";
import { currentDataApiTierFallbackGeneration } from "../workers/data-api-tier.ts";
import { dataApiEnv } from "./helpers/worker-env.ts";
import type { Row } from "./row-type.ts";
import type { PgSql } from "../src/pg-sql.ts";
const at = Date.now();
const columns = NEURON_COLUMNS.split(", ");
/** One accepted population per subnet, in the snapshot reader's row shape:
 * every neuron column, booleans as 0/1 and absent metrics as null. */
const population = new Map<number, Row[]>();
function accept(netuid: number, rows: Record<string, unknown>[]) {
  population.set(
    netuid,
    rows
      .map((row) =>
        Object.fromEntries(
          columns.map((column) => {
            const value = row[column];
            return [
              column,
              typeof value === "boolean" ? Number(value) : (value ?? null),
            ];
          }),
        ),
      )
      .sort((left, right) => Number(left.uid) - Number(right.uid)),
  );
}
const accepted = (netuid: number, validatorsOnly = false) =>
  (population.get(netuid) ?? []).filter(
    (row) => !validatorsOnly || row.validator_permit === 1,
  );
accept(
  7,
  Array.from({ length: 16 }, (_, uid) => ({
    uid,
    hotkey: `validator${uid}`,
    coldkey: `owner${uid}`,
    validator_permit: uid !== 15,
    active: uid % 2 === 0,
    stake_tao: uid === 14 || uid === 12 ? null : uid === 5 ? 4 : uid,
    emission_tao: uid / 100,
    incentive: uid / 100,
    dividends: 0.01,
    trust: 0.5,
    consensus: 0.4,
    validator_trust: 0.3,
    captured_at: at,
    block_number: 9000000,
    take: 0.1,
  })),
);
/** The portable SQL path's reader, answered from the same population. */
const portableSql = {
  unsafe: async (text: string, values: unknown[] = []) =>
    accepted(Number(values[0]), /validator_permit = TRUE/.test(text)),
} as unknown as PgSql;
/** Validators by stake, descending, with null stakes last (native) or first
 * (portable SQL), then by uid. */
function byStake(rows: Row[], nullsLast: boolean) {
  return rows
    .filter((row) => row.validator_permit === 1)
    .sort((left, right) => {
      if (left.stake_tao == null || right.stake_tao == null) {
        if (left.stake_tao !== right.stake_tao)
          return (left.stake_tao == null) === nullsLast ? 1 : -1;
      } else {
        const delta = Number(right.stake_tao) - Number(left.stake_tao);
        if (delta) return delta;
      }
      return Number(left.uid) - Number(right.uid);
    });
}

/** A native snapshot store answering from the same accepted population. */
function nativeSnapshot() {
  const calls: unknown[][] = [];
  const store = {
    async subnetRows(netuid: number, validatorsOnly = false) {
      calls.push([netuid, validatorsOnly]);
      return accepted(netuid, validatorsOnly);
    },
    async burnHotkey() {
      return null;
    },
  };
  // The store binding is process-owned, so the worker's typed env omits it.
  const env = Object.assign(dataApiEnv({}), { NEURON_SNAPSHOT_STORE: store });
  return { calls, env };
}

test("compound cards read one accepted population and preserve standalone full/miner/validator scopes", async () => {
  const native = nativeSnapshot();
  const env = native.env;
  const cards = await loadSubnetSnapshotCards(portableSql, env, 7);
  assert.deepEqual(native.calls, [[7, false]]);
  const rows = accepted(7);
  assert.deepEqual(cards.concentration, buildConcentration(rows, 7));
  assert.deepEqual(cards.performance, buildSubnetPerformance(rows, 7));
  assert.deepEqual(
    cards.validators,
    buildSubnetValidators(byStake(rows, true), 7, {
      featuredHotkeys: FEATURED_HOTKEY_SET,
    }),
  );
  const portable = await loadSubnetSnapshotCards(
    portableSql,
    dataApiEnv({}),
    7,
  );
  assert.deepEqual(
    portable.validators,
    buildSubnetValidators(byStake(rows, false), 7, {
      featuredHotkeys: FEATURED_HOTKEY_SET,
    }),
  );
  assert.ok(Array.isArray(cards.validators.validators));
  assert.equal(cards.validators.validators.length, 15);
  assert.equal(cards.validators.validators[0].hotkey, "validator13");
  assert.deepEqual(await loadSubnetSnapshotCards(portableSql, env, 999), {
    concentration: buildConcentration([], 999),
    performance: buildSubnetPerformance([], 999),
    validators: buildSubnetValidators([], 999, {
      featuredHotkeys: FEATURED_HOTKEY_SET,
    }),
  });
});

test("service batches cost one call while malformed/old owners preserve bounded per-card and per-key failures", async () => {
  const calls: string[] = [];
  let shared = true;
  const env = {
    METAGRAPH_NEURONS_SOURCE: "data-api",
    DATA_API: {
      fetch: vi.fn(async (request: Request) => {
        const path = new URL(request.url).pathname;
        calls.push(path);
        if (path.endsWith("validator-details"))
          return Response.json(
            shared
              ? { details: [{ hotkey: "a" }, { hotkey: "b" }] }
              : { details: [] },
          );
        if (path.endsWith("snapshot-cards"))
          return shared
            ? Response.json({
                concentration: { netuid: 7 },
                performance: { netuid: 7 },
                validators: { netuid: 7 },
              })
            : new Response("old", { status: 404 });
        if (path.endsWith("/b") || path.endsWith("/performance"))
          return new Response("failed", { status: 502 });
        return Response.json(
          path.endsWith("/a")
            ? { hotkey: "a", marker: "kept" }
            : { netuid: 7, marker: "kept" },
        );
      }),
    },
  } as unknown as Env;
  assert.equal((await loadValidatorDetailBatchTier(env, ["a", "b"])).length, 2);
  assert.equal(calls.length, 1);
  calls.length = 0;
  assert.equal(
    (await loadSubnetSnapshotCardsTier(env, 7)).concentration.netuid,
    7,
  );
  assert.equal(calls.length, 1);
  calls.length = 0;
  shared = false;
  const details = await loadValidatorDetailBatchTier(env, ["a", "b"]);
  assert.equal(calls.length, 4);
  assert.equal(details[0].marker, "kept");
  assert.equal(details[1].hotkey, "b");
  calls.length = 0;
  const cards = await loadSubnetSnapshotCardsTier(env, 7);
  assert.equal(calls.length, 5);
  assert.equal(cards.concentration.marker, "kept");
  assert.equal(cards.performance.netuid, 7);
});

test("malformed batch identities and mismatched subnet cards cannot become cacheable mixed results", async () => {
  const malformed = [
    { details: [null, { hotkey: "b" }] },
    { details: ["a", { hotkey: "b" }] },
    { details: [{ hotkey: "wrong" }, { hotkey: "b" }] },
  ];
  for (const body of malformed) {
    const paths: string[] = [];
    const env = {
      METAGRAPH_NEURONS_SOURCE: "data-api",
      DATA_API: {
        fetch: async (request: Request) => {
          const path = new URL(request.url).pathname;
          paths.push(path);
          return Response.json(
            path.endsWith("validator-details")
              ? body
              : { hotkey: path.split("/").at(-1), marker: "correct" },
          );
        },
      },
    } as unknown as Env;
    const before = currentDataApiTierFallbackGeneration();
    const result = await loadValidatorDetailBatchTier(env, ["a", "b"]);
    assert.equal(paths.length, 3);
    assert.deepEqual(
      result.map((r) => r.hotkey),
      ["a", "b"],
    );
    assert.ok(currentDataApiTierFallbackGeneration() > before);
  }
  for (const body of [
    {
      concentration: { netuid: 8 },
      performance: { netuid: 7 },
      validators: { netuid: 7 },
    },
    {
      concentration: { netuid: 7 },
      performance: null,
      validators: { netuid: 7 },
    },
  ]) {
    const paths: string[] = [];
    const env = {
      METAGRAPH_NEURONS_SOURCE: "data-api",
      DATA_API: {
        fetch: async (request: Request) => {
          const path = new URL(request.url).pathname;
          paths.push(path);
          return Response.json(
            path.endsWith("snapshot-cards")
              ? body
              : { netuid: 7, marker: "correct" },
          );
        },
      },
    } as unknown as Env;
    const before = currentDataApiTierFallbackGeneration();
    const cards = await loadSubnetSnapshotCardsTier(env, 7);
    assert.equal(paths.length, 4);
    assert.equal(cards.concentration.marker, "correct");
    assert.equal(cards.performance.marker, "correct");
    assert.equal(cards.validators.marker, "correct");
    assert.ok(currentDataApiTierFallbackGeneration() > before);
  }
});

test("two-position nullable stake ordering matches both native and portable SQL in either UID order", async () => {
  for (const [netuid, stakes] of [
    [8, [null, 10]],
    [9, [10, null]],
  ] as const) {
    accept(
      netuid,
      stakes.map((stake_tao, uid) => ({
        uid,
        hotkey: `null-order-${netuid}-${uid}`,
        coldkey: "owner",
        validator_permit: true,
        stake_tao,
        captured_at: at,
        block_number: 9000000,
      })),
    );
    for (const native of [true, false]) {
      const env = native ? nativeSnapshot().env : dataApiEnv({});
      const cards = await loadSubnetSnapshotCards(portableSql, env, netuid);
      const expected = byStake(accepted(netuid), native);
      assert.deepEqual(
        cards.validators,
        buildSubnetValidators(expected, netuid, {
          featuredHotkeys: FEATURED_HOTKEY_SET,
        }),
      );
    }
  }
});
