// src/uid-pay.ts -- what each UID was paid for, from its incentive and
// dividends rather than its validator permit.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { holdsPermit, uidPay, uidRole } from "../src/uid-pay.ts";

type Row = Record<string, unknown>;
const near = (actual: number, expected: number) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

describe("uidPay", () => {
  test("divides a UID that mined and validated by its part of the dividends", () => {
    const [both, miner, validator] = uidPay([
      { emission_tao: 40, incentive: 0.6, dividends: 0.2 },
      { emission_tao: 20, incentive: 0.4, dividends: 0 },
      { emission_tao: 40, incentive: 0, dividends: 0.8 },
    ]);
    near(both!.validator, 10);
    near(both!.miner, 30);
    assert.deepEqual(miner, { miner: 20, validator: 0 });
    assert.deepEqual(validator, { miner: 0, validator: 40 });
  });

  test("a validator's rounding is no miner pay, and a second mechanism's incentive is", () => {
    const [rounded, second] = uidPay([
      // 0.005 of 100 over what its dividends give.
      { emission_tao: 25.005, incentive: 0, dividends: 0.5 },
      // Mechanism 0 gave it nothing; 20 of its 44.995 is another's.
      { emission_tao: 44.995, incentive: 0, dividends: 0.5 },
      { emission_tao: 30, incentive: 1, dividends: null },
    ]);
    assert.deepEqual(rounded, { miner: 0, validator: 25.005 });
    near(second!.validator, 25);
    near(second!.miner, 19.995);
  });

  test("an epoch without incentive pays the whole set as validators", () => {
    assert.deepEqual(
      uidPay([
        { emission_tao: 75, incentive: 0, dividends: 0.75 },
        { emission_tao: 25, incentive: 0, dividends: 0.25 },
      ]),
      [
        { miner: 0, validator: 75 },
        { miner: 0, validator: 25 },
      ],
    );
  });

  test("a row recorded without either column is read by its permit", () => {
    const rows: Row[] = [
      { emission_tao: 5, validator_permit: 1 },
      { emission_tao: 3, validator_permit: false },
      { validator_permit: true },
    ];
    assert.deepEqual(uidPay(rows), [
      { miner: 0, validator: 5 },
      { miner: 3, validator: 0 },
      { miner: 0, validator: 0 },
    ]);
    assert.equal(holdsPermit(rows[0]!), true);
    assert.equal(holdsPermit(rows[1]!), false);
  });
});

describe("uidRole", () => {
  test("is what a UID was paid for, and its permit only when it was paid nothing", () => {
    const permit = { validator_permit: true };
    assert.equal(uidRole(permit, { miner: 4, validator: 0 }), "miner");
    assert.equal(uidRole({}, { miner: 4, validator: 1 }), "validator");
    assert.equal(uidRole(permit, { miner: 0, validator: 0 }), "validator");
    assert.equal(uidRole({}, { miner: 0, validator: 0 }), "miner");
  });
});
