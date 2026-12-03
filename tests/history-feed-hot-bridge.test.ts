import { expect, it } from "vitest";
import {
  feedRangeClauses,
  hotHistoryNumbers,
} from "../src/history-feed-hot-bridge.ts";

it("parses decimal/null cells without replacing bad data", () => {
  expect(
    hotHistoryNumbers({ a: "1.25", b: null, c: 2 }, ["a", "b", "c"]),
  ).toEqual({ a: 1.25, b: null, c: 2 });
  expect(() => hotHistoryNumbers({ a: "" }, ["a"])).toThrow("numeric cell");
  expect(() => hotHistoryNumbers({ a: {} }, ["a"])).toThrow("numeric cell");
});

it("states every bound of a feed range, an open end as the widest value", () => {
  expect(feedRangeClauses({}).values).toEqual([
    0,
    0xffffffff,
    0,
    Number.MAX_SAFE_INTEGER,
  ]);
  expect(
    feedRangeClauses({
      blockStart: 5,
      blockEnd: 9,
      observedStart: 10,
      observedEnd: 20,
    }),
  ).toEqual({
    clauses: [
      "block_number >= ?",
      "block_number <= ?",
      "observed_at >= ?",
      "observed_at <= ?",
    ],
    values: [5, 9, 10, 20],
  });
});
