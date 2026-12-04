// src/burn-uids.ts -- the UIDs whose miner incentive the runtime withholds
// (#13609): every UID the subnet owner's keys hold, not only the
// SubnetOwnerHotkey one, and not gated on MinerBurned.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { burnOwner, isBurnSink, isBurnUid } from "../src/burn-uids.ts";

const owner = { hotkey: "5OwnerHot", coldkey: "5OwnerCold" };

describe("burnOwner", () => {
  test("keeps each non-empty string key and drops the rest", () => {
    assert.deepEqual(burnOwner("5H", "5C"), { hotkey: "5H", coldkey: "5C" });
    assert.deepEqual(burnOwner(null, "5C"), { hotkey: null, coldkey: "5C" });
    assert.deepEqual(burnOwner("5H", ""), { hotkey: "5H", coldkey: null });
    assert.deepEqual(burnOwner(7, undefined), null);
    assert.equal(burnOwner("", null), null);
  });
});

describe("isBurnUid", () => {
  test("the owner hotkey's UID and every UID the owner coldkey owns", () => {
    assert.equal(
      isBurnUid({ hotkey: "5OwnerHot", coldkey: "5X" }, owner),
      true,
    );
    assert.equal(
      isBurnUid({ hotkey: "5Other", coldkey: "5OwnerCold" }, owner),
      true,
    );
    assert.equal(isBurnUid({ hotkey: "5Other", coldkey: "5X" }, owner), false);
  });

  test("a missing key matches nothing, never a missing cell", () => {
    assert.equal(
      isBurnUid({ hotkey: "5Other" }, { hotkey: "5OwnerHot", coldkey: null }),
      false,
    );
    assert.equal(
      isBurnUid(
        { coldkey: undefined },
        { hotkey: null, coldkey: "5OwnerCold" },
      ),
      false,
    );
    assert.equal(isBurnUid(null, owner), false);
    assert.equal(isBurnUid({ hotkey: "5OwnerHot" }, null), false);
    assert.equal(isBurnUid({ hotkey: "5OwnerHot" }, undefined), false);
  });
});

describe("isBurnSink", () => {
  test("an owner validator keeps its dividends; the owner hotkey and owner miners burn", () => {
    const val = { hotkey: "5Val", coldkey: "5OwnerCold" };
    assert.equal(isBurnSink({ ...val, validator_permit: true }, owner), false);
    assert.equal(isBurnSink({ ...val, validator_permit: 1 }, owner), false);
    assert.equal(isBurnSink({ ...val, validator_permit: false }, owner), true);
    assert.equal(isBurnSink({ ...val, validator_permit: 0 }, owner), true);
    assert.equal(
      isBurnSink(
        { hotkey: "5OwnerHot", coldkey: "5X", validator_permit: true },
        owner,
      ),
      true,
    );
  });

  test("a row outside the owner's keys, or no owner, is never a sink", () => {
    assert.equal(
      isBurnSink({ hotkey: "5Other", validator_permit: false }, owner),
      false,
    );
    assert.equal(isBurnSink({ hotkey: "5OwnerHot" }, null), false);
    assert.equal(isBurnSink(undefined, owner), false);
  });
});
