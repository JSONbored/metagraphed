// The slot cap (scripts/validate-subnet-slot-cap.ts) counts manifests per
// tenure of a netuid: a previous team's manifest and the current team's may
// stand side by side, each naming its own registration block or, within one
// registration, its own closed or open tenure, while two open tenures of one
// registration, or a second beside one naming none, are refused.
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
        "registry has more than one overlay for one tenure of netuid(s): 90 (a.json, b.json)",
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
        "registry has more than one overlay for one tenure of netuid(s): 90 (a.json, b.json)",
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

  // A subnet can change hands within one registration (SN72's owner key moved;
  // SN39 relaunched as a new project under the same key): the previous team's
  // tenure is closed and the successor's opens in the same registration.
  const tenure = (
    file: string,
    extra: Partial<SlotManifest>,
  ): SlotManifest => ({
    file,
    netuid: 72,
    registered_at_block: 5_064_327,
    ...extra,
  });

  test("a closed tenure stands beside its successor in one registration", () => {
    assert.deepEqual(
      slotCapProblems(
        [
          ...without(72),
          tenure("natix.json", { held_until_block: 9_000_000 }),
          tenure("coldev.json", { held_from_block: 9_000_000 }),
        ],
        native,
      ),
      [],
    );
  });

  test("two open tenures, or overlapping ones, are refused", () => {
    const refused =
      "registry has more than one overlay for one tenure of netuid(s): 72 (coldev.json, natix.json)";
    assert.deepEqual(
      slotCapProblems(
        [
          ...without(72),
          tenure("natix.json", {}),
          tenure("coldev.json", { held_from_block: 9_000_000 }),
        ],
        native,
      ),
      [refused],
    );
    assert.deepEqual(
      slotCapProblems(
        [
          ...without(72),
          tenure("natix.json", { held_until_block: 9_000_001 }),
          tenure("coldev.json", { held_from_block: 9_000_000 }),
        ],
        native,
      ),
      [refused],
    );
  });

  test("a tenure outside its registration is refused", () => {
    assert.deepEqual(
      slotCapProblems(
        [...without(72), tenure("early.json", { held_from_block: 5_000_000 })],
        native,
      ),
      [
        "registry has a tenure that does not lie within its registration (held_from_block before registered_at_block, or held_until_block not after the tenure's start): early.json",
      ],
    );
    assert.deepEqual(
      slotCapProblems(
        [...without(72), tenure("empty.json", { held_until_block: 5_064_327 })],
        native,
      ),
      [
        "registry has a tenure that does not lie within its registration (held_from_block before registered_at_block, or held_until_block not after the tenure's start): empty.json",
      ],
    );
  });
});
