// The sampled economics answers held against chain storage at one block, from
// a recorded run (scripts/check-economics-parity.ts with
// ECONOMICS_PARITY_RECORD): finney at block 9,632,041, runtime spec 497, where
// the gamma spend totals, two subnets' pools and weight delegates and the
// chain's economics were all captured. Unlike tests/economics-parity-check.test.ts,
// nothing is stood in for: the capture's own readers decode the recorded
// storage, so what is under test is the served answer against the chain's
// bytes. Re-record when a reader or a served column moves; a read the run did
// not record fails by name rather than reaching the network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { checkEconomicsParity } from "../src/economics-parity-check.ts";

type Row = Record<string, unknown>;
interface Recorded {
  sample: number;
  summary: Record<string, number>;
  reasons: string[];
  rpc: Record<string, unknown>;
  api: Record<string, Row | null>;
}

const BLOCK = 9_632_041;
const recorded = (): Recorded =>
  JSON.parse(
    gunzipSync(
      readFileSync(
        new URL("./fixtures/economics-parity/finney.json.gz", import.meta.url),
      ),
    ).toString(),
  );

/** The routes the check reads that this recording predates. Each answers
 * as its route's decline, so its check is skipped. They are not re-recorded:
 * the public API serves only its newest captures, so no answer at the
 * recorded block exists to pair with that block's storage. They are held by
 * tests/economics-parity-check.test.ts, and live by the daily scheduled run
 * (.github/workflows/check-economics-parity.yml). Any other read the run did
 * not record still fails by name. */
const SINCE_RECORDING = [
  /^\/api\/v1\/subnets\/\d+\/(gamma|swap|alpha-assets|services)$/,
  /^\/api\/v1\/gamma\/deposits$/,
  /^\/api\/v1\/network\/tao-usd$/,
  /^\/api\/v1\/chain\/stake-flow\?limit=100$/,
];

function replay(run: Recorded) {
  return checkEconomicsParity({
    rpc: async (method, params) => {
      const key = JSON.stringify([method, params]);
      if (!(key in run.rpc)) throw new Error(`not recorded: ${key}`);
      return run.rpc[key];
    },
    api: async (path) => {
      if (!(path in run.api) && SINCE_RECORDING.some((re) => re.test(path)))
        return null;
      if (!(path in run.api)) throw new Error(`not recorded: ${path}`);
      return structuredClone(run.api[path]);
    },
    sample: run.sample,
    random: () => 0,
  });
}

beforeEach(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("the replay reached the network");
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("economics parity against a recorded block", () => {
  test("every answer the run compared names the one block", () => {
    const run = recorded();
    const blocks = new Set(
      Object.values(run.api).map(
        (answer) =>
          answer?.observed_block ??
          (answer?.latest as Row | null)?.block_number,
      ),
    );
    assert.deepEqual([...blocks], [BLOCK]);
  });

  test("the served answers match the chain's storage, every value read", async () => {
    const run = recorded();
    const { summary, reasons } = await replay(run);
    assert.deepEqual(reasons, []);
    // The recorded families compare as recorded; the ones it predates are
    // skipped.
    for (const [family, compared] of Object.entries(summary))
      assert.equal(compared, run.summary[family] ?? 0, family);
    // A floor on what was compared, so a reader that stopped returning a
    // column reads as less compared, not as a pass.
    assert.equal(summary.pools, 2);
    assert.equal(summary.spends, 2);
    assert.equal(summary.delegate_subnets, 2);
    assert.ok(summary.pool_values >= 72, `pool values ${summary.pool_values}`);
    assert.ok(
      summary.chain_values >= 14,
      `chain values ${summary.chain_values}`,
    );
  });

  test("a served value the chain does not hold is named, for every family", async () => {
    const run = recorded();
    const bump = (value: unknown) => `${String(value)}1`;
    const pool = run.api["/api/v1/subnets/0/pool"]!.latest as Row;
    pool.tao_in = bump(pool.tao_in);
    const economics = run.api["/api/v1/chain/economics"]!.latest as Row;
    economics.total_issuance = bump(economics.total_issuance);
    const spends = run.api["/api/v1/gamma/spends"]!;
    const spend = (spends.spends as Row[])[0];
    spend.amount = bump(spend.amount);
    const delegates = run.api["/api/v1/subnets/1/weight-delegates"]!;
    delegates.delegates = [
      ...(delegates.delegates as Row[]),
      { mechanism: 0, hotkey: spend.hotkey, delegate: spend.service },
    ];

    const { reasons } = await replay(run);
    const id = `${spend.netuid}:${spend.service}:${spend.hotkey}`;
    assert.deepEqual(
      reasons.map((reason) => reason.split(": served")[0]),
      [
        `spend ${id} at ${BLOCK}`,
        `subnet 0 tao_in at ${BLOCK}`,
        `subnet 1 weight delegates at ${BLOCK}`,
        `chain total_issuance at ${BLOCK}`,
      ],
    );
  });

  test("a spend count the chain does not hold is named", async () => {
    const run = recorded();
    const spends = run.api["/api/v1/gamma/spends"]!;
    spends.spend_count = Number(spends.spend_count) + 1;
    const { reasons } = await replay(run);
    assert.equal(reasons.length, 1);
    assert.match(
      reasons[0],
      new RegExp(`^spends: served \\d+ totals, chain holds \\d+ at ${BLOCK}$`),
    );
  });
});
