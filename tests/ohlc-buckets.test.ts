import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { ohlcBucketOrigin, ohlcBucketStart } from "../src/ohlc-buckets.ts";
import { OHLC_INTERVALS } from "../src/subnet-ohlc.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

describe("candle bucket alignment", () => {
  test("a week starts Monday 00:00 UTC, whatever day the instant is", () => {
    // Saturday 2026-12-05 09:30Z is in the week from Monday 2026-11-30.
    const monday = Date.UTC(2026, 10, 30);
    assert.equal(new Date(monday).getUTCDay(), 1);
    assert.equal(ohlcBucketStart(Date.UTC(2026, 11, 5, 9, 30), WEEK), monday);
    // Monday's first instant opens its own week; Sunday's last closes the prior one.
    assert.equal(ohlcBucketStart(monday, WEEK), monday);
    assert.equal(ohlcBucketStart(monday - 1, WEEK), monday - WEEK);
  });

  test("every width that divides a day counts from the epoch", () => {
    const at = Date.UTC(2026, 11, 5, 9, 30);
    assert.equal(ohlcBucketStart(at, HOUR / 12), at);
    assert.equal(
      ohlcBucketStart(at + 7 * 60_000, HOUR / 4),
      Date.UTC(2026, 11, 5, 9, 30),
    );
    assert.equal(ohlcBucketStart(at, HOUR), Date.UTC(2026, 11, 5, 9));
    assert.equal(ohlcBucketStart(at, 4 * HOUR), Date.UTC(2026, 11, 5, 8));
    assert.equal(ohlcBucketStart(at, DAY), Date.UTC(2026, 11, 5));
    for (const ms of [HOUR / 12, HOUR / 4, HOUR, 4 * HOUR, DAY])
      assert.equal(ohlcBucketOrigin(ms), 0);
  });

  test("the route serves exactly these widths", () => {
    assert.deepEqual(OHLC_INTERVALS, {
      "5m": HOUR / 12,
      "15m": HOUR / 4,
      "1h": HOUR,
      "4h": 4 * HOUR,
      "1d": DAY,
      "1w": WEEK,
    });
  });
});
