import { expect, it } from "vitest";
import { earlyStart } from "./delegation-window";

it("says how early a period starts only when it is well before the one asked for", () => {
  expect(earlyStart(11, 7)).toBe(
    " It starts 11.0 hours before the 7 days asked for, at the nearest epoch.",
  );
  expect(earlyStart(10.75, 1)).toContain("hours before the day asked for");
  for (const hours of [null, undefined, 0, 7.9]) expect(earlyStart(hours, 7)).toBe("");
});
