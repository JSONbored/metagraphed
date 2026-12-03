// An empty portfolio card names the capture that found nothing.
//
// The native data API built an unregistered hotkey's card from zero rows, so
// its `captured_at` was null -- the same zeros and null the API tier serves
// when this tier is unreachable. "Not registered as of this pass" and "no pass
// was read" were one answer. The card now carries the completed pass's stamp
// when it has no rows of its own, and keeps its rows' stamp when it does.
import assert from "node:assert/strict";
import { test } from "vitest";
import dataApi from "../workers/data-api.ts";
import { dataApiEnv } from "./helpers/worker-env.ts";

const ctx = { waitUntil() {} } as unknown as ExecutionContext;

const REGISTERED = "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u";
const ABSENT = "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F";
const PASS_MS = Date.UTC(2026, 11, 3, 19, 4, 24);
const ROW_MS = Date.UTC(2026, 11, 3, 18, 52, 0);

function env(passStamp: number | null) {
  const stampReads = { count: 0 };
  const noRows = async () => [];
  return {
    stampReads,
    env: {
      ...dataApiEnv(),
      NEURON_VIEW_STORE: {
        rows: async ({ hotkey }: { hotkey?: string }) =>
          hotkey === REGISTERED
            ? [
                {
                  netuid: 64,
                  uid: 252,
                  stake_tao: 1,
                  emission_tao: 42,
                  rank: 0,
                  trust: 0,
                  incentive: 0,
                  dividends: 0.28,
                  validator_permit: 1,
                  active: 1,
                  captured_at: ROW_MS,
                },
              ]
            : [],
      },
      NEURON_LIVE_STORE: {
        newestCapture: async () => null,
        economicsRows: noRows,
        directoryRows: noRows,
      },
      NEURON_SUMMARY_STORE: {
        completeRows: noRows,
        nominatorCounts: noRows,
        dailyValidators: noRows,
        dailyTotals: noRows,
        subnetHistory: noRows,
      },
      VALIDATOR_ENRICHMENT_STORE: {
        prices: noRows,
        tempos: noRows,
        identities: noRows,
        latestCompletedCapture: async () => {
          stampReads.count += 1;
          return passStamp;
        },
      },
    },
  };
}

async function portfolio(ss58: string, passStamp: number | null) {
  const fixture = env(passStamp);
  const response = await dataApi.fetch(
    new Request(`https://example.com/api/v1/accounts/${ss58}/portfolio`),
    fixture.env as never,
    ctx,
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    captured_at: string | null;
    position_count: number;
    positions: unknown[];
  };
  return { body, stampReads: fixture.stampReads.count };
}

test("an unregistered hotkey's card is stamped with the pass that found nothing", async () => {
  const { body } = await portfolio(ABSENT, PASS_MS);
  assert.equal(body.captured_at, new Date(PASS_MS).toISOString());
  assert.equal(body.position_count, 0);
  assert.deepEqual(body.positions, []);
});

test("a registered hotkey keeps its rows' own stamp and reads no pass", async () => {
  const { body, stampReads } = await portfolio(REGISTERED, PASS_MS);
  assert.equal(body.captured_at, new Date(ROW_MS).toISOString());
  assert.equal(body.position_count, 1);
  assert.equal(stampReads, 0);
});

test("with no completed pass, an empty card stays unstamped", async () => {
  const { body } = await portfolio(ABSENT, null);
  assert.equal(body.captured_at, null);
  assert.equal(body.position_count, 0);
});
