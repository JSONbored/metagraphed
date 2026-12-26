// Miner readiness: reading the deployment's method, and what a subnet's
// economics earn under one. The method here is made up (tests/helpers).
import assert from "node:assert/strict";
import { afterEach, describe, test, vi } from "vitest";
import {
  computeMinerReadiness,
  minerReadinessMethod,
} from "../src/miner-readiness.ts";
import {
  TEST_READINESS_METHOD,
  TEST_READINESS_METHOD_ENV,
} from "./helpers/miner-readiness-method.ts";

const readiness = (
  economics: Record<string, unknown> | null | undefined,
  openSlots: unknown = null,
  emissionShare: unknown = null,
) =>
  computeMinerReadiness(
    economics,
    openSlots,
    emissionShare,
    TEST_READINESS_METHOD,
  );

describe("the deployment's readiness method", () => {
  afterEach(() => vi.restoreAllMocks());

  test("is read from its setting, and is none without one", () => {
    assert.deepEqual(
      minerReadinessMethod(TEST_READINESS_METHOD_ENV),
      TEST_READINESS_METHOD,
    );
    assert.equal(minerReadinessMethod({}), null);
    assert.equal(
      minerReadinessMethod({ MINER_READINESS_METHOD_PARAMETERS: "" }),
      null,
    );
  });

  test("a malformed one is none, reported without its content", () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const { active, ...rest } = TEST_READINESS_METHOD;
    const malformed = [
      "not json",
      JSON.stringify(rest),
      JSON.stringify({ ...TEST_READINESS_METHOD, extra: 1 }),
      JSON.stringify({ ...rest, active: active + 0.5 }),
      JSON.stringify({
        ...TEST_READINESS_METHOD,
        cost_steps: [...TEST_READINESS_METHOD.cost_steps].reverse(),
      }),
    ];
    for (const text of malformed)
      assert.equal(
        minerReadinessMethod({ MINER_READINESS_METHOD_PARAMETERS: text }),
        null,
        text,
      );
    assert.equal(report.mock.calls.length, malformed.length);
    for (const [message] of report.mock.calls)
      assert.equal(
        message,
        "MINER_READINESS_METHOD_PARAMETERS is malformed; miner readiness is null.",
      );
  });
});

describe("computeMinerReadiness", () => {
  test("is null without a method or without economics", () => {
    assert.equal(
      computeMinerReadiness({ registration_allowed: true }, 5, 0.1, null),
      null,
    );
    assert.equal(readiness(null), null);
    assert.equal(readiness(undefined), null);
    assert.equal(
      readiness("not-an-object" as unknown as Record<string, unknown>),
      null,
    );
  });

  test("adds what each condition earns", () => {
    const closed = { registration_allowed: false, registration_cost_tao: 31 };
    assert.equal(readiness(closed, 0, 0), 0);
    assert.equal(readiness({ ...closed, registration_allowed: true }), 1);
    assert.equal(readiness(closed, 5), 2);
    assert.equal(readiness(closed, "5"), 0);
    assert.equal(readiness(closed, null, 0.1), 32);
    assert.equal(readiness({ ...closed, total_stake_alpha: 5 }), 32);
    assert.equal(readiness({ ...closed, total_stake_alpha: 0 }), 0);
    assert.equal(
      readiness(
        {
          registration_allowed: true,
          registration_cost_tao: 0.5,
          total_stake_alpha: 5,
        },
        5,
        0.1,
      ),
      1 + 2 + 16 + 32,
    );
  });

  test("a cost earns the first step it fits under", () => {
    const at = (cost: unknown) => readiness({ registration_cost_tao: cost });
    assert.equal(at(3), 16);
    assert.equal(at(3.1), 8);
    assert.equal(at(30), 8);
    assert.equal(at(30.1), 0);
  });

  test("a missing or non-finite cost is unknown, not free", () => {
    assert.equal(readiness({}), 4);
    for (const cost of [Number.NaN, Number.POSITIVE_INFINITY, "1", null])
      assert.equal(readiness({ registration_cost_tao: cost }), 4);
  });

  test("never passes 100", () => {
    assert.equal(
      computeMinerReadiness({ registration_allowed: true }, 5, 0.1, {
        ...TEST_READINESS_METHOD,
        registration_open: 90,
      }),
      100,
    );
  });
});
