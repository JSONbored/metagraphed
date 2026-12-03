// The holdings leg of /api/v1/accounts/top-holders (#9502).
//
// THE FAILURE THIS GUARDS is never a crash. It is a leaderboard that is
// well-formed, plausible and wrong. The pricing and the ranking of total_tao
// across the full tables are the state read's (src/db/state-stake-reads.ts,
// exercised against PostgreSQL in tests/state-stake-reads.test.ts); the app
// ledgers this leg priced before retired with their sync lanes (MET-7467).
// What stays here is what this module itself decides: which cells and sorts a
// read proves, and that every way the read cannot answer is a null leg -- which
// drops free_tao / delegated_tao / total_tao from the published artifact, read
// as "these sorts are unavailable" rather than as a broken read.
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "vitest";

import {
  topHoldersHoldings,
  TOP_HOLDERS_HOLDINGS_ROW_CAP,
} from "../src/top-holders-holdings.ts";
import type { StakeStateRead } from "../src/stake-state-store.ts";

const AT = 1_785_900_000_000;

const asked: number[] = [];

function stakeState(
  topHoldings: (cap: number) => Promise<StakeStateRead | null>,
) {
  const unused = async () => null;
  return {
    subnetHolders: unused,
    chainHolders: unused,
    validatorNominators: unused,
    accountPositions: unused,
    topHoldings: async (cap: number) => {
      asked.push(cap);
      return topHoldings(cap);
    },
  };
}

const env = (rows: unknown, capturedAt = AT) =>
  ({
    STAKE_STATE_STORE: stakeState(async () => ({
      rows: rows as StakeStateRead["rows"],
      capturedAt,
    })),
  }) as unknown as Env;

beforeEach(() => {
  asked.length = 0;
});

describe("topHoldersHoldings reads the stake state alone", () => {
  test("carries every proven column, its sorts and the read's stamp", async () => {
    const leg = await topHoldersHoldings(
      env([
        { ss58: "5A", free_tao: 10, delegated_tao: 5, total_tao: 15 },
        { ss58: "5B", free_tao: 0, delegated_tao: 40, total_tao: 40 },
      ]),
    );
    assert.deepEqual(leg?.sorts, ["free_tao", "delegated_tao", "total_tao"]);
    assert.deepEqual(leg?.cells.get("5A"), {
      free_tao: 10,
      delegated_tao: 5,
      total_tao: 15,
    });
    // A measured zero is a cell, not an absence.
    assert.equal(leg?.cells.get("5B")?.free_tao, 0);
    assert.equal(leg?.capturedAt, AT);
  });

  test("asks the state for the row cap, defaulting to the shared one", async () => {
    await topHoldersHoldings(env([{ ss58: "5A", free_tao: 1 }]));
    await topHoldersHoldings(env([{ ss58: "5A", free_tao: 1 }]), 7);
    assert.deepEqual(asked, [TOP_HOLDERS_HOLDINGS_ROW_CAP, 7]);
  });

  test("declares only the sorts some row carries", async () => {
    const leg = await topHoldersHoldings(
      env([{ ss58: "5A", delegated_tao: 3 }]),
    );
    assert.deepEqual(leg?.sorts, ["delegated_tao"]);
    assert.deepEqual(leg?.cells.get("5A"), { delegated_tao: 3 });
  });
});

describe("topHoldersHoldings declines rather than ranking on unproven inputs", () => {
  test("no stake state store is a null leg", async () => {
    assert.equal(await topHoldersHoldings(null), null);
    assert.equal(await topHoldersHoldings(undefined), null);
    assert.equal(await topHoldersHoldings({} as Env), null);
  });

  test("an unobserved state is a null leg", async () => {
    const unobserved = {
      STAKE_STATE_STORE: stakeState(async () => null),
    } as unknown as Env;
    assert.equal(await topHoldersHoldings(unobserved), null);
  });

  test("a failed state read is a null leg rather than a throw", async () => {
    const failing = {
      STAKE_STATE_STORE: stakeState(async () => {
        throw new Error("state down");
      }),
    } as unknown as Env;
    assert.equal(await topHoldersHoldings(failing), null);
  });

  test("an observed state with no rows is a null leg", async () => {
    assert.equal(await topHoldersHoldings(env([])), null);
  });

  test("skips unusable cells, and a negative holding is a broken read", async () => {
    const leg = await topHoldersHoldings(
      env([
        { ss58: "5Ok", delegated_tao: 7, free_tao: null },
        { ss58: "5Neg", delegated_tao: -1 },
        { ss58: "5NaN", delegated_tao: "nope" },
        { ss58: "5Inf", delegated_tao: Infinity },
        { ss58: 42, delegated_tao: 9 },
        null,
      ]),
    );
    assert.deepEqual([...leg!.cells.keys()], ["5Ok"]);
    assert.deepEqual(leg!.cells.get("5Ok"), { delegated_tao: 7 });
  });

  test("declines when every row dropped, rather than declaring a sort it cannot rank", async () => {
    assert.equal(
      await topHoldersHoldings(env([{ ss58: "5Neg", delegated_tao: -1 }])),
      null,
    );
  });
});
