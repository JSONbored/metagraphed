import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/** Preserve the recorded response fields and check coverage against its dates. */
export function assertDailyHistoryCoverage(
  body: string,
  recorded: unknown,
  label: string,
): void {
  assert(typeof recorded === "string", label);
  const { oldest_day, newest_day, days_covered, ...original } =
    JSON.parse(body);
  assert.equal(JSON.stringify(original), recorded, label);
  const { points } = JSON.parse(recorded) as {
    points: { snapshot_date: string }[];
  };
  const dates = points
    .map((point) => point.snapshot_date)
    .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date));
  const days = [...new Set(dates)].sort();
  assert.deepEqual(
    { oldest_day, newest_day, days_covered },
    {
      oldest_day: days[0] ?? null,
      newest_day: days.at(-1) ?? null,
      days_covered: days.length,
    },
    label,
  );
}

/**
 * The answers one suite's retired D1 reference produced, recorded once on CI
 * (MET-7472) and replayed in the order the suite asks for them. The native
 * store is the only thing left to compare against them: the D1 reader that
 * produced them retires with the Cloudflare runtime (ADR 0029).
 *
 * Each recorded entry carries the label it was taken under, so a suite that
 * asks in a different order, or asks for one more answer than was recorded,
 * fails on the entry rather than comparing against a neighbour's answer.
 */
export function pg18Reference(suite: string): {
  next(label: string): unknown;
  done(): void;
} {
  const entries = JSON.parse(
    readFileSync(
      new URL(`../fixtures/pg18-reference/${suite}.json`, import.meta.url),
      "utf8",
    ),
  ) as { label: string; value: unknown }[];
  let cursor = 0;
  return {
    next(label) {
      const entry = entries[cursor];
      assert.ok(entry, `${suite}: no recorded reference for ${label}`);
      assert.equal(
        entry.label,
        label,
        `${suite}: recorded reference ${cursor} was taken for ${entry.label}`,
      );
      cursor += 1;
      return entry.value;
    },
    done() {
      assert.equal(
        cursor,
        entries.length,
        `${suite}: ${entries.length - cursor} recorded reference(s) unread`,
      );
    },
  };
}
