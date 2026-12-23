import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  ALPHA_PRICE_HISTORY_LOOKBACK_DAYS,
  alphaPriceHistoryCutoff,
} from "../scripts/lib/load-alpha-price-history.ts";

const now = () => Date.parse("2026-08-08T00:00:00Z");

describe("alphaPriceHistoryCutoff", () => {
  test("defaults to the lookback the live refresh reads, as a plain UTC day", () => {
    assert.equal(ALPHA_PRICE_HISTORY_LOOKBACK_DAYS, 40);
    // 40 days before 2026-08-08.
    assert.equal(alphaPriceHistoryCutoff(undefined, now), "2026-06-29");
  });

  test("truncates a fractional lookback", () => {
    // 7 days, not 7.9: a fractional day would land mid-day and shift the
    // boundary by the time of day the read happened to run.
    assert.equal(alphaPriceHistoryCutoff(7.9, now), "2026-08-01");
  });
});
