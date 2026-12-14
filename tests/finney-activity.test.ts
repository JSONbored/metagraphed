import assert from "node:assert/strict";
import { test } from "vitest";
import { compareChange, compareDays } from "../scripts/lib/finney-activity.ts";

test("the feed checks the event, payload and resume token", () => {
  const entry = {
    netuid: 92,
    kind: "owner_changed",
    block_exact: true,
    block_number: 9722595,
    event_index: 344,
    observed_at: "2026-12-14T19:11:00.001Z",
  };
  const page = {
    complete_from: 0,
    count: 1,
    total: 1,
    entries: [entry],
    next_cursor: null,
  };
  const check = (other: Record<string, unknown>) =>
    compareChange([page, other, page], 92, 9722595, "owner_changed", 1);
  assert.equal(check(page).entry.event_index, 344);
  assert.throws(() => check({ ...page, count: null }));
  assert.throws(() => check({ ...page, next_cursor: "another" }));
  assert.throws(() =>
    check({ ...page, entries: [{ ...entry, event_index: 2 }] }),
  );
  assert.throws(() =>
    check({ ...page, entries: [{ ...entry, block_exact: false }] }),
  );
});

test("only the current UTC day may advance between market reads", () => {
  const latest = {
    observed_at: "2026-12-14T04:31:00Z",
    block_number: 5,
    tao_in: "123",
  };
  const prior = {
    observed_at: "2026-12-13T23:59:00Z",
    block_number: 2,
    tao_in: "99",
  };
  const page = {
    window: "30d",
    resolution: "utc_day",
    captured_from: prior.observed_at,
    captured_to: latest.observed_at,
    point_count: 2,
    window_truncated: true,
    history: [latest, prior],
  };
  const check = (other: Record<string, unknown>) =>
    compareDays([page, page, other], 30, "tao_in");
  const next = { ...latest, block_number: 6, tao_in: "124" };
  assert.match(check({ ...page, history: [next, prior] }), /2026-12-13/);
  assert.throws(() => check({ ...page, window_truncated: false }));
  assert.throws(() => check({ ...page, history: [latest, latest] }));
  assert.throws(() =>
    check({ ...page, history: [latest, { ...prior, tao_in: "3" }] }),
  );
});
