// The slot cap (scripts/validate-subnet-slot-cap.ts) counts manifests per
// registration of a netuid: a previous team's manifest and the current
// team's may stand side by side, each naming its own registration block,
// while two for one registration, or a second beside one naming none, are
// refused.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  REVIEWED_BASELINE_MAX_NETUID,
  slotCapProblems,
  type SlotManifest,
} from "../scripts/validate-subnet-slot-cap.ts";

/** Root and the reviewed baseline, each with one manifest. */
const baseline = (): SlotManifest[] =>
  Array.from({ length: REVIEWED_BASELINE_MAX_NETUID + 1 }, (_, netuid) => ({
    file: `sn-${netuid}.json`,
    netuid,
    registered_at_block: 1_000 + netuid,
  }));
const native = new Set(
  Array.from(
    { length: REVIEWED_BASELINE_MAX_NETUID + 1 },
    (_, netuid) => netuid,
  ),
);
const without = (netuid: number) =>
  baseline().filter((manifest) => manifest.netuid !== netuid);

describe("the subnet slot cap", () => {
  test("the baseline passes", () => {
    assert.deepEqual(slotCapProblems(baseline(), native), []);
  });

  test("a previous registration's manifest stands beside the current one", () => {
    assert.deepEqual(
      slotCapProblems(
        [
          ...without(90),
          {
            file: "degenbrain.json",
            netuid: 90,
            registered_at_block: 7_063_126,
          },
          { file: "kubetee.json", netuid: 90, registered_at_block: 8_618_670 },
        ],
        native,
      ),
      [],
    );
  });

  test("two manifests for one registration are refused, naming both files", () => {
    assert.deepEqual(
      slotCapProblems(
        [
          ...without(90),
          { file: "a.json", netuid: 90, registered_at_block: 8_618_670 },
          { file: "b.json", netuid: 90, registered_at_block: 8_618_670 },
        ],
        native,
      ),
      [
        "registry has more than one overlay for one registration of netuid(s): 90 (a.json, b.json)",
      ],
    );
  });

  test("a second manifest beside one that names no registration is refused", () => {
    assert.deepEqual(
      slotCapProblems(
        [
          ...without(90),
          { file: "a.json", netuid: 90 },
          { file: "b.json", netuid: 90, registered_at_block: 8_618_670 },
        ],
        native,
      ),
      [
        "registry has more than one overlay for one registration of netuid(s): 90 (a.json, b.json)",
      ],
    );
  });

  test("a missing baseline netuid, an orphan and a missing root are each named", () => {
    assert.deepEqual(
      slotCapProblems(
        [
          ...baseline().filter(
            (manifest) => manifest.netuid !== 0 && manifest.netuid !== 7,
          ),
          { file: "gone.json", netuid: 9_999, registered_at_block: 5 },
        ],
        native,
      ),
      [
        "registry is missing reviewed baseline netuid(s): 7",
        "registry has overlay netuid(s) absent from the Finney snapshot: 9999",
        "registry has no root subnet (netuid 0)",
      ],
    );
  });
});
