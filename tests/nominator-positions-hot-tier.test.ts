// The read for /accounts/{ss58}/positions (#9273) and the honest-zero
// primitives it shares with every caller.
//
// The read answers from the chain-derived state tables alone since the app
// ledger and the lakehouse cold tier retired with the stake sync lanes
// (MET-7467). The properties that matter: an unobserved state declines so the
// caller serves the labelled unavailable card, a coldkey with no rows in an
// observed state is a real live zero and carries the observation's stamp
// rather than a null, and every failure declines rather than publishing a
// total that is quietly too small.
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "vitest";

import {
  POSITION_SCAN_CAP,
  loadAccountPositionsFromStore,
} from "../src/nominator-positions-hot-tier.ts";
import type { StakeStateRead } from "../src/stake-state-store.ts";
import { handleRequest } from "../workers/api.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { MCP_TOOLS } from "../src/mcp-server.ts";
import { AccountPositionsArtifactSchema } from "../schemas-src/routes/account-positions.ts";
import type { Row } from "./row-type.ts";
import {
  POSITIONS_DEGRADED_SNAPSHOT_PREDATES_ACTIVITY,
  POSITIONS_DEGRADED_TIER_UNAVAILABLE,
  annotatePositionsSnapshot,
  buildAccountPositions,
  unavailableAccountPositions,
} from "../src/account-nominator-positions.ts";

const COLDKEY = "5Df7xwEPkZm4itD3PfSzHsV9extvnQpTFBiNCSgBCJtxEP9e";
const HOTKEY_A = "5FyVinYphF6JS5FZHzhMQffxtgbz1WxwUEBAxTRo9nABwb5g";
const HOTKEY_B = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";
const CAPTURED_AT = 1_785_634_702_670;

const asked: { coldkey: string; limit: number }[] = [];

function stakeEnv(
  accountPositions: (
    coldkey: string,
    limit: number,
  ) => Promise<StakeStateRead | null>,
) {
  const unused = async () => null;
  return {
    STAKE_STATE_STORE: {
      subnetHolders: unused,
      chainHolders: unused,
      validatorNominators: unused,
      topHoldings: unused,
      accountPositions: async (coldkey: string, limit: number) => {
        asked.push({ coldkey, limit });
        return accountPositions(coldkey, limit);
      },
    },
  } as unknown as Env;
}

/** An observed state answering `rows` for the coldkey. */
const observed = (rows: Record<string, unknown>[], capturedAt = CAPTURED_AT) =>
  stakeEnv(async () => ({ rows, capturedAt }));

function positionRow(hotkey: string, netuid: number, fraction: number) {
  return {
    hotkey,
    netuid,
    share_fraction: fraction,
    captured_at: CAPTURED_AT,
  };
}

/** A state row: the position's own alpha, already priced by the state read. */
function stateRow(hotkey: string, netuid: number, alpha: number) {
  return { ...positionRow(hotkey, netuid, 0.5), alpha };
}

beforeEach(() => {
  asked.length = 0;
});

describe("loadAccountPositionsFromStore", () => {
  test("REST, GraphQL and MCP expose the same pool quantity and block", async () => {
    const env = observed([
      { ...stateRow(HOTKEY_A, 18, 4.1250000004), observed_block: 123 },
    ]);
    const response = await handleRequest(
      new Request(
        `https://api.metagraph.sh/api/v1/accounts/${COLDKEY}/positions`,
      ),
      env,
      {},
    );
    assert.equal(response.status, 200);
    const rest = AccountPositionsArtifactSchema.parse(
      ((await response.json()) as Row).data,
    );
    assert.deepEqual(rest.positions, [
      {
        hotkey: HOTKEY_A,
        netuid: 18,
        share_fraction: 0.5,
        quantity_basis: "pool_shares",
        stake_alpha: 4.1250000004,
        stake_tao: 4.125,
        observed_block: 123,
      },
    ]);
    const tool = MCP_TOOLS.find((t) => t.name === "get_account_positions")!;
    const mcp = await tool.handler(
      { ss58: COLDKEY } as never,
      { env } as never,
    );
    assert.deepEqual(
      AccountPositionsArtifactSchema.parse(mcp).positions,
      rest.positions,
    );
    const gql = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: `{ account_positions(ss58:"${COLDKEY}") { positions { hotkey netuid share_fraction quantity_basis stake_alpha stake_tao observed_block } } }`,
        }),
      }),
      env,
    );
    const body = (await gql.json()) as Row;
    assert.equal(body.errors, undefined);
    assert.deepEqual(body.data.account_positions.positions, rest.positions);
  });
  test("carries each position's own alpha, asking one row past the cap", async () => {
    const result = await loadAccountPositionsFromStore(
      observed([stateRow(HOTKEY_A, 18, 400), stateRow(HOTKEY_B, 64, 50)]),
      COLDKEY,
    );
    assert.equal(result?.position_count, 2);
    assert.equal(result?.total_stake_alpha, 450);
    assert.equal(result?.captured_at, new Date(CAPTURED_AT).toISOString());
    assert.deepEqual(asked, [
      { coldkey: COLDKEY, limit: POSITION_SCAN_CAP + 1 },
    ]);
  });

  test("a rowless coldkey in an observed state is a live zero with a real stamp", async () => {
    const result = await loadAccountPositionsFromStore(observed([]), COLDKEY);
    assert.equal(result?.position_count, 0);
    assert.equal(result?.total_stake_alpha, 0);
    assert.equal(result?.captured_at, new Date(CAPTURED_AT).toISOString());
    assert.ok(result && !("degraded" in result));
  });

  test("declines a coldkey past the scan cap rather than under-reporting its total", async () => {
    const rows = Array.from({ length: POSITION_SCAN_CAP + 1 }, (_, i) =>
      stateRow(HOTKEY_A, i, 1),
    );
    assert.equal(
      await loadAccountPositionsFromStore(observed(rows), COLDKEY),
      null,
    );
    // Exactly at the cap still answers.
    assert.equal(
      (
        await loadAccountPositionsFromStore(
          observed(rows.slice(0, POSITION_SCAN_CAP)),
          COLDKEY,
        )
      )?.position_count,
      POSITION_SCAN_CAP,
    );
  });

  test("declines with no store, an unobserved state, an unstamped read or a throwing read", async () => {
    assert.equal(await loadAccountPositionsFromStore(undefined, COLDKEY), null);
    assert.equal(await loadAccountPositionsFromStore(null, COLDKEY), null);
    assert.equal(await loadAccountPositionsFromStore({} as Env, COLDKEY), null);
    assert.equal(
      await loadAccountPositionsFromStore(
        stakeEnv(async () => null),
        COLDKEY,
      ),
      null,
    );
    assert.equal(
      await loadAccountPositionsFromStore(
        stakeEnv(async () => ({ rows: [], capturedAt: null })),
        COLDKEY,
      ),
      null,
    );
    assert.equal(
      await loadAccountPositionsFromStore(
        stakeEnv(async () => {
          throw new Error("state down");
        }),
        COLDKEY,
      ),
      null,
    );
  });
});

describe("the honest-zero primitives", () => {
  test("unavailableAccountPositions labels a zero that is really a read failure", () => {
    const data = unavailableAccountPositions(COLDKEY);
    assert.equal(data.ss58, COLDKEY);
    assert.equal(data.position_count, 0);
    assert.equal(data.total_stake_alpha, 0);
    assert.deepEqual(data.degraded, {
      reason: POSITIONS_DEGRADED_TIER_UNAVAILABLE,
      snapshot_captured_at: null,
      latest_stake_event_at: null,
    });
  });

  test("a non-empty result is returned untouched", () => {
    const built = buildAccountPositions(
      [positionRow(HOTKEY_A, 18, 1)],
      new Map([[`${HOTKEY_A}|18`, 5]]),
      COLDKEY,
    );
    const annotated = annotatePositionsSnapshot(built, {
      snapshotCapturedAtMs: 1,
      latestStakeEventMs: Number.MAX_SAFE_INTEGER,
    });
    assert.equal(
      annotated,
      built,
      "same object, no snapshot fields grafted on",
    );
    assert.ok(!("degraded" in annotated));
  });

  test("a zero gains the LEDGER's stamp even with no rows to derive one from", () => {
    const annotated = annotatePositionsSnapshot(
      buildAccountPositions([], new Map(), COLDKEY),
      { snapshotCapturedAtMs: CAPTURED_AT, latestStakeEventMs: null },
    );
    assert.equal(annotated.captured_at, new Date(CAPTURED_AT).toISOString());
    assert.ok(
      !("degraded" in annotated),
      "an uncontradicted zero is still a measurement",
    );
  });

  test("a stake event NEWER than the snapshot contradicts the zero", () => {
    // The #9273 failure in one assertion: four of five coldkeys sampled from a
    // live nominators response were provably delegating and got a confident
    // `positions: 0` from a ledger frozen before they started.
    const stakeAt = CAPTURED_AT + 60_000;
    const annotated = annotatePositionsSnapshot(
      buildAccountPositions([], new Map(), COLDKEY),
      { snapshotCapturedAtMs: CAPTURED_AT, latestStakeEventMs: stakeAt },
    );
    assert.deepEqual(annotated.degraded, {
      reason: POSITIONS_DEGRADED_SNAPSHOT_PREDATES_ACTIVITY,
      snapshot_captured_at: new Date(CAPTURED_AT).toISOString(),
      latest_stake_event_at: new Date(stakeAt).toISOString(),
    });
  });

  test("a stake event OLDER than the snapshot leaves the zero alone", () => {
    // The account stopped delegating before the snapshot; the zero is real.
    const annotated = annotatePositionsSnapshot(
      buildAccountPositions([], new Map(), COLDKEY),
      {
        snapshotCapturedAtMs: CAPTURED_AT,
        latestStakeEventMs: CAPTURED_AT - 60_000,
      },
    );
    assert.ok(!("degraded" in annotated));
  });

  test("an unstamped ledger cannot rescue a zero a stake event contradicts", () => {
    const annotated = annotatePositionsSnapshot(
      buildAccountPositions([], new Map(), COLDKEY),
      { snapshotCapturedAtMs: null, latestStakeEventMs: CAPTURED_AT },
    );
    assert.equal(annotated.captured_at, null);
    assert.equal(
      annotated.degraded!.reason,
      POSITIONS_DEGRADED_SNAPSHOT_PREDATES_ACTIVITY,
    );
    assert.equal(annotated.degraded!.snapshot_captured_at, null);
  });

  test("an existing captured_at is never overwritten by the ledger stamp", () => {
    // A result whose own rows were all dropped by the stake join still knows
    // when it was captured; the ledger stamp only FILLS a null.
    const zeroWithStamp = {
      ...buildAccountPositions([], new Map(), COLDKEY),
      captured_at: "2020-01-01T00:00:00.000Z",
    };
    const annotated = annotatePositionsSnapshot(zeroWithStamp, {
      snapshotCapturedAtMs: CAPTURED_AT,
      latestStakeEventMs: null,
    });
    assert.equal(annotated.captured_at, "2020-01-01T00:00:00.000Z");
  });
});
