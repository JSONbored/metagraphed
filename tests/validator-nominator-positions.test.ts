// The positions basis for /validators/{hotkey}/nominators (#9617).
//
// THE POINT IS THAT FLOW CANNOT SEE A DORMANT DELEGATOR. The default basis
// derives the nominator list from StakeAdded/StakeRemoved over a 7d/30d/90d
// window, so someone who staked before the window and has not touched it since
// does not appear at all, and a long-standing nominator reads as smaller than
// they are because only in-window movement counts. That is the same defect
// #9557 fixed one level up, with the window doing the missing instead of a
// registered-only table.
//
// So the assertions here are about the two bases being DIFFERENT QUESTIONS
// rather than two qualities of one answer: the default must not move, `window`
// and `sort` must be REJECTED on the positions basis rather than silently
// ignored, and alpha must never be summed across subnets.
//
// The app ledgers this basis read before retired with their sync lanes
// (MET-7467): it answers from the STAKE_STATE_STORE seam alone, whose SQL is
// exercised against PostgreSQL in tests/state-stake-reads.test.ts. A fake
// store stands in for it here.
import assert from "node:assert/strict";
import { beforeEach, describe, test, vi } from "vitest";
import { pgMockEnv } from "./helpers/pg-mock.ts";

// The ROUTE still builds a PostgreSQL client for its envelope reads; the module
// mock keeps that offline. See tests/helpers/pg-mock.ts.
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

import {
  DEFAULT_NOMINATOR_BASIS,
  NOMINATOR_BASES,
  buildNominatorPositions,
  loadNominatorPositions,
  type NominatorPositionsRead,
} from "../src/validator-nominator-positions.ts";
import type { StakeStateRead } from "../src/stake-state-store.ts";
import { handleRequest } from "../workers/api.ts";
import { parseJsonBody, type Row } from "./row-type.ts";
import { successEnvelopeSchema } from "../schemas-src/envelope.ts";
import {
  ValidatorNominatorPositionsSchema,
  ValidatorNominatorsArtifactSchema,
} from "../schemas-src/routes/validator-nominators.ts";

const HOTKEY = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const OTHER_HOTKEY = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty";
const PASS = 1_785_900_000_000;
const POSITIONS_AT = 1_785_953_674_407;
const ck = (n: number) => `5Coldkey${String(n).padStart(40, "0")}`;

/** Every (coldkey, hotkey, netuid) position the fake state holds, already
 * priced; null until the producer has "observed" stake. */
let positions: Row[] | null = null;
const asked: string[] = [];

function stakeState(
  validatorNominators: (hotkey: string) => Promise<StakeStateRead | null>,
) {
  const unused = async () => null;
  return {
    subnetHolders: unused,
    chainHolders: unused,
    validatorNominators,
    accountPositions: unused,
    topHoldings: unused,
  };
}

/** What the state read answers: one hotkey's rows, one per (coldkey, netuid). */
async function heldNominators(hotkey: string) {
  asked.push(hotkey);
  if (!positions) return null;
  return {
    rows: positions.filter((row) => row.hotkey === hotkey),
    capturedAt: PASS,
  };
}

/** The route's env: the stake state seam over `positions`. */
const env = (overrides: Record<string, unknown> = {}) =>
  ({
    ...pgMockEnv(),
    STAKE_STATE_STORE: stakeState(heldNominators),
    ...overrides,
  }) as unknown as Env;

function position(
  coldkey: string,
  hotkey: string,
  netuid: number,
  alpha: number,
) {
  positions ??= [];
  positions.push({
    coldkey,
    hotkey,
    netuid,
    alpha,
    // Each subnet's own answer block.
    observed_block: 1000 + netuid,
    positions_captured_at: POSITIONS_AT,
  });
}

beforeEach(() => {
  positions = null;
  asked.length = 0;
  pg.control.queries.length = 0;
  pg.control.answers = [];
  pg.control.rows = null;
  pg.control.failNext = null;
  pg.control.onQuery = null;
});

describe("the positions basis reads the stake state", () => {
  test("returns every current delegator, per subnet", async () => {
    position(ck(1), HOTKEY, 1, 500);
    position(ck(1), HOTKEY, 2, 200);
    position(ck(2), HOTKEY, 1, 250);
    const read = await loadNominatorPositions(HOTKEY, env());
    assert.equal(read.decline, null);
    assert.equal(read.capturedAt, PASS);
    assert.deepEqual(asked, [HOTKEY]);
    const card = buildNominatorPositions(read, HOTKEY);
    assert.equal(card.basis, "positions");
    assert.equal(card.nominator_count, 2);
    const [first, second] = card.nominators as Row[];
    // Ranked by BREADTH first: ck(1) holds on two subnets.
    assert.equal(first.coldkey, ck(1));
    assert.equal(first.subnet_count, 2);
    assert.deepEqual(first.subnets, [
      { netuid: 1, alpha: 500, observed_block: 1001 },
      { netuid: 2, alpha: 200, observed_block: 1002 },
    ]);
    // The largest single holding carries its netuid, because an alpha figure
    // is only comparable within one subnet.
    assert.deepEqual(first.largest_position, {
      netuid: 1,
      alpha: 500,
      observed_block: 1001,
    });
    assert.equal(second.coldkey, ck(2));
  });

  test("NEVER publishes a cross-subnet alpha total", async () => {
    // Each subnet's alpha is a different token; #8803 is what summing them
    // produced last time.
    position(ck(1), HOTKEY, 1, 500);
    position(ck(1), HOTKEY, 2, 500);
    const card = buildNominatorPositions(
      await loadNominatorPositions(HOTKEY, env()),
      HOTKEY,
    );
    const nominator = (card.nominators as Row[])[0];
    assert.equal("total_alpha" in nominator, false);
    assert.equal("alpha" in nominator, false);
    assert.equal("total_alpha" in card, false);
  });

  test("answers only the requested hotkey's delegators", async () => {
    position(ck(1), HOTKEY, 1, 500);
    position(ck(2), OTHER_HOTKEY, 1, 500);
    const card = buildNominatorPositions(
      await loadNominatorPositions(HOTKEY, env()),
      HOTKEY,
    );
    assert.equal(card.nominator_count, 1);
    assert.equal((card.nominators as Row[])[0].coldkey, ck(1));
  });
});

describe("the positions basis declines rather than guessing", () => {
  test("an unobserved state declines", async () => {
    assert.equal(
      (await loadNominatorPositions(HOTKEY, env())).decline,
      "pool_totals_unproven",
    );
  });

  test("no stake state store is unavailable", async () => {
    assert.equal(
      (await loadNominatorPositions(HOTKEY, undefined)).decline,
      "unavailable",
    );
    assert.equal(
      (await loadNominatorPositions(HOTKEY, {})).decline,
      "unavailable",
    );
  });

  test("a failing state read declines", async () => {
    const failing = env({
      STAKE_STATE_STORE: stakeState(async () => {
        throw new Error("store read failed");
      }),
    });
    assert.equal(
      (await loadNominatorPositions(HOTKEY, failing)).decline,
      "unavailable",
    );
  });

  test("a decline nulls the count rather than reporting zero delegators", () => {
    const card = buildNominatorPositions(
      { rows: [], capturedAt: null, decline: "pool_totals_unproven" },
      HOTKEY,
      { limit: 20 },
    );
    assert.deepEqual(card.nominators, []);
    assert.deepEqual(card.degraded, { reason: "pool_totals_unproven" });
    assert.equal(card.nominator_count, null);
    assert.equal(card.captured_at, null);
  });
});

describe("buildNominatorPositions edges", () => {
  const read = (rows: Row[]): NominatorPositionsRead => ({
    rows,
    capturedAt: PASS,
    decline: null,
  });

  test("an unreadable row is skipped without dropping its coldkey's others", () => {
    const card = buildNominatorPositions(
      read([
        {
          coldkey: ck(1),
          netuid: 1,
          alpha: 100,
          positions_captured_at: POSITIONS_AT,
        },
        { coldkey: ck(1), netuid: null, alpha: 50 },
        // Explicit nulls, which Number() would turn into 0 -- a netuid of 0 is
        // ROOT and an alpha of 0 is a real holding, so both must be dropped
        // rather than coerced.
        { coldkey: ck(1), netuid: 2, alpha: null },
        { coldkey: ck(1), netuid: 2, alpha: -5 },
        // A negative netuid is not a subnet index. Number() accepts it and
        // Number.isInteger agrees, so the >= 0 arm is what rejects it.
        { coldkey: ck(1), netuid: -1, alpha: 10 },
        { coldkey: ck(1), netuid: 1.5, alpha: 10 },
        { coldkey: 42, netuid: 3, alpha: 10 },
      ]),
      HOTKEY,
    );
    assert.equal(card.nominator_count, 1);
    // A row naming no block (or not a block) is kept, its block null.
    assert.deepEqual((card.nominators as Row[])[0].subnets, [
      { netuid: 1, alpha: 100, observed_block: null },
    ]);
  });

  test("limit and offset page the delegator set without moving the count", () => {
    const rows = [1, 2, 3, 4, 5].map((n) => ({
      coldkey: ck(n),
      netuid: 1,
      alpha: 100 - n,
      positions_captured_at: POSITIONS_AT,
    }));
    const card = buildNominatorPositions(read(rows), HOTKEY, {
      limit: 2,
      offset: 1,
    });
    assert.equal((card.nominators as Row[]).length, 2);
    assert.equal(card.nominator_count, 5);
    assert.equal(card.offset, 1);
    assert.equal((card.nominators as Row[])[0].coldkey, ck(2));
  });

  test("an absent limit returns everything from the offset", () => {
    const rows = [1, 2, 3].map((n) => ({
      coldkey: ck(n),
      netuid: 1,
      alpha: 10 - n,
      positions_captured_at: POSITIONS_AT,
    }));
    const card = buildNominatorPositions(read(rows), HOTKEY);
    assert.equal((card.nominators as Row[]).length, 3);
    assert.equal(card.limit, null);
  });

  test("ties break on coldkey so the page is stable", () => {
    const card = buildNominatorPositions(
      read([
        {
          coldkey: ck(9),
          netuid: 1,
          alpha: 100,
          positions_captured_at: POSITIONS_AT,
        },
        {
          coldkey: ck(2),
          netuid: 1,
          alpha: 100,
          positions_captured_at: POSITIONS_AT,
        },
      ]),
      HOTKEY,
    );
    assert.deepEqual(
      (card.nominators as Row[]).map((n) => n.coldkey),
      [ck(2), ck(9)],
    );
  });

  test("carries the newest positions stamp and an out-of-range one is null", () => {
    const ok = buildNominatorPositions(
      read([
        {
          coldkey: ck(1),
          netuid: 1,
          alpha: 1,
          positions_captured_at: POSITIONS_AT,
        },
        {
          coldkey: ck(2),
          netuid: 1,
          alpha: 1,
          positions_captured_at: POSITIONS_AT + 5,
        },
      ]),
      HOTKEY,
    );
    assert.equal(
      ok.positions_captured_at,
      new Date(POSITIONS_AT + 5).toISOString(),
    );
    const bad = buildNominatorPositions(
      { rows: [], capturedAt: 1e300, decline: null },
      HOTKEY,
    );
    assert.equal(bad.captured_at, null);
    assert.equal(bad.positions_captured_at, null);
  });

  test("the basis vocabulary is what the contract publishes", () => {
    assert.deepEqual([...NOMINATOR_BASES], ["flow", "positions"]);
    assert.equal(DEFAULT_NOMINATOR_BASIS, "flow");
  });
});

describe("GET /api/v1/validators/{hotkey}/nominators?basis=", () => {
  const get = (p: string, e?: Env) =>
    handleRequest(
      new Request(`https://api.metagraph.sh${p}`),
      e ?? env(),
      {} as unknown as ExecutionContext,
    );
  const body = async (res: Response) => {
    assert.equal(res.status, 200, `expected 200, got ${res.status}`);
    return (
      await parseJsonBody(
        res,
        successEnvelopeSchema(ValidatorNominatorPositionsSchema),
      )
    ).data;
  };

  test("serves the positions basis", async () => {
    position(ck(1), HOTKEY, 1, 500);
    const data = await body(
      await get(`/api/v1/validators/${HOTKEY}/nominators?basis=positions`),
    );
    assert.equal(data.basis, "positions");
    assert.equal(data.nominator_count, 1);
  });

  test("the DEFAULT basis is unchanged", async () => {
    // The flow basis must keep answering as it always has: changing the default
    // would silently change what every existing caller's numbers mean.
    const res = await get(`/api/v1/validators/${HOTKEY}/nominators`);
    assert.equal(res.status, 200);
    const { data } = await parseJsonBody(
      res,
      successEnvelopeSchema(ValidatorNominatorsArtifactSchema),
    );
    assert.equal(Object.hasOwn(data, "basis"), false);
    assert.equal(Array.isArray(data.nominators), true);
  });

  test("window and sort are REJECTED on the positions basis", async () => {
    // Accepting them silently would imply the snapshot honoured them.
    for (const q of ["window=30d", "sort=net_staked"]) {
      const res = await get(
        `/api/v1/validators/${HOTKEY}/nominators?basis=positions&${q}`,
      );
      assert.equal(res.status, 400, `${q} must be rejected`);
    }
  });

  test("an unsupported basis is a 400", async () => {
    assert.equal(
      (await get(`/api/v1/validators/${HOTKEY}/nominators?basis=vibes`)).status,
      400,
    );
  });

  test("an over-ceiling limit is rejected on the positions basis", async () => {
    assert.equal(
      (
        await get(
          `/api/v1/validators/${HOTKEY}/nominators?basis=positions&limit=99999`,
        )
      ).status,
      400,
    );
  });

  test("a negative offset is rejected", async () => {
    assert.equal(
      (
        await get(
          `/api/v1/validators/${HOTKEY}/nominators?basis=positions&offset=-1`,
        )
      ).status,
      400,
    );
  });

  test("an unobserved stake state declines with a stated reason", async () => {
    const data = await body(
      await get(`/api/v1/validators/${HOTKEY}/nominators?basis=positions`),
    );
    assert.deepEqual(data.degraded, { reason: "pool_totals_unproven" });
    assert.equal(data.nominator_count, null);
  });

  test("no store bound declines rather than 500ing", async () => {
    const data = await body(
      await get(
        `/api/v1/validators/${HOTKEY}/nominators?basis=positions`,
        {} as Env,
      ),
    );
    assert.deepEqual(data.degraded, { reason: "unavailable" });
  });
});
