// src/burn-uids.ts -- the UIDs whose miner incentive the runtime withholds
// (#13609): every UID the subnet owner's keys hold, not only the
// SubnetOwnerHotkey one, and not gated on MinerBurned.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { burnOwner, isBurnUid } from "../src/burn-uids.ts";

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
