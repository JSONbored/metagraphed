// Held registrations against the chain's own add and remove events.
import assert from "node:assert/strict";
import { test } from "vitest";
import {
  readReceiptMismatches,
  receiptMismatches,
  RECEIPT_WINDOW_BLOCKS,
} from "../src/db/subnet-receipts.ts";

const receipt = (
  netuid: number,
  method: string,
  block: number,
  event_index = 1,
) => ({ netuid, method, block, event_index });

test("a removal and a later addition of one netuid agree with the new registration", () => {
  const receipts = [
    receipt(7, "NetworkAdded", 121),
    receipt(7, "NetworkRemoved", 100),
    // Pruned and registered in one block: the event order decides.
    receipt(57, "NetworkAdded", 90, 50),
    receipt(57, "NetworkRemoved", 90, 20),
  ];
  assert.deepEqual(
    receiptMismatches(
      new Map([
        [7, 121],
        [57, 90],
        [3, 5],
      ]),
      receipts,
      50,
    ),
    [],
  );
});

test("a missed birth, a missed removal, an old tenure and an unwitnessed one are named", () => {
  assert.deepEqual(
    receiptMismatches(
      new Map([
        [1, 40],
        [2, 60],
        [4, 80],
      ]),
      [
        receipt(9, "NetworkRemoved", 70),
        receipt(1, "NetworkRemoved", 95),
        receipt(2, "NetworkAdded", 97),
        receipt(142, "NetworkAdded", 99),
      ],
      50,
    ),
    [
      "1 removed at 95 and still held since 40",
      "2 added at 97 and held since 60",
      "142 added at 99 and held since never",
      "4 held since 80 with no added event",
    ],
  );
});

test("an uncovered or overflowing window is unknown, never agreement", async () => {
  const query = (rows: unknown[]) => ({
    query: async <T>(_text: string, values: unknown[]) => {
      assert.deepEqual(values, [0, 500, 0, 500]);
      return rows as T[];
    },
  });
  const held = new Map([[7, 400]]);
  assert.equal(await readReceiptMismatches(query([]), held, 500), null);
  const row = {
    method: "NetworkAdded",
    block: "400",
    event_index: 1,
    args: [[7], 1],
  };
  assert.equal(
    await readReceiptMismatches(query(Array(4097).fill(row)), held, 500),
    null,
  );
  assert.deepEqual(await readReceiptMismatches(query([row]), held, 500), []);
  assert.deepEqual(
    await readReceiptMismatches(query([{ ...row, args: [7, 1] }]), held, 500),
    [],
  );
  assert.deepEqual(
    await readReceiptMismatches(query([{ ...row, args: null }]), held, 500),
    [
      "0 added at 400 and held since never",
      "7 held since 400 with no added event",
    ],
  );
  assert.ok(RECEIPT_WINDOW_BLOCKS > 500);
});
