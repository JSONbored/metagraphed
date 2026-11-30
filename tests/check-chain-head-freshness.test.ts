import assert from "node:assert/strict";
import { test } from "vitest";
import {
  evaluateHeadFreshness,
  newestBlock,
} from "../scripts/check-chain-head-freshness.ts";

const MINUTE = 60_000;
const NOW = Date.parse("2026-11-30T22:04:00.000Z");
const MAX_AGE = 30 * MINUTE;

function at(minutesAgo: number): string {
  return new Date(NOW - minutesAgo * MINUTE).toISOString();
}

test("a head a minute old is fresh", () => {
  const verdict = evaluateHeadFreshness({
    blockNumber: 9622678,
    observedAt: at(1),
    now: NOW,
    maxAgeMs: MAX_AGE,
  });
  assert.equal(verdict.status, "fresh");
  assert.ok(verdict.status === "fresh" && verdict.blockNumber === 9622678);
});

test("a head that stopped an hour ago is stale", () => {
  const verdict = evaluateHeadFreshness({
    blockNumber: 9622378,
    observedAt: at(60),
    now: NOW,
    maxAgeMs: MAX_AGE,
  });
  assert.equal(verdict.status, "stale");
  assert.ok(verdict.status === "stale" && verdict.ageMs === 60 * MINUTE);
});

test("age exactly at the threshold is fresh, one millisecond past is stale", () => {
  const observed = (ms: number) =>
    evaluateHeadFreshness({
      blockNumber: 1,
      observedAt: new Date(NOW - ms).toISOString(),
      now: NOW,
      maxAgeMs: MAX_AGE,
    }).status;
  assert.equal(observed(MAX_AGE), "fresh");
  assert.equal(observed(MAX_AGE + 1), "stale");
});

test("a missing or unparseable observed_at is unknown, never fresh", () => {
  for (const observedAt of [undefined, null, "", "  ", "not-a-date", 42]) {
    const verdict = evaluateHeadFreshness({
      blockNumber: 1,
      observedAt,
      now: NOW,
      maxAgeMs: MAX_AGE,
    });
    assert.equal(verdict.status, "unknown", String(observedAt));
  }
});

test("a block with no usable number is unknown", () => {
  for (const blockNumber of [undefined, null, "9622678", -1, 1.5]) {
    const verdict = evaluateHeadFreshness({
      blockNumber,
      observedAt: at(1),
      now: NOW,
      maxAgeMs: MAX_AGE,
    });
    assert.equal(verdict.status, "unknown", String(blockNumber));
  }
});

test("a head from the future is unknown, not the freshest possible", () => {
  const verdict = evaluateHeadFreshness({
    blockNumber: 1,
    observedAt: at(-5),
    now: NOW,
    maxAgeMs: MAX_AGE,
  });
  assert.equal(verdict.status, "unknown");
});

test("the newest block is read from the feed's first row", () => {
  assert.deepEqual(
    newestBlock({
      ok: true,
      data: {
        blocks: [
          { block_number: 9622678, observed_at: "2026-11-30T22:03:24.000Z" },
          { block_number: 9622677, observed_at: "2026-11-30T22:03:12.000Z" },
        ],
      },
    }),
    { blockNumber: 9622678, observedAt: "2026-11-30T22:03:24.000Z" },
  );
});

test("an empty or malformed feed names why, so it reads as unknown", () => {
  for (const body of [
    null,
    {},
    { data: null },
    { data: { blocks: "nope" } },
    { data: { blocks: [] } },
    { data: { blocks: [null] } },
  ]) {
    assert.ok("reason" in newestBlock(body), JSON.stringify(body));
  }
});
