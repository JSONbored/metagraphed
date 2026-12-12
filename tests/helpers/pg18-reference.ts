import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/** Preserve the recorded response fields and check coverage against its dates. */
export function assertDailyHistoryCoverage(
  body: string,
  recorded: unknown,
  label: string,
): void {
  assert(typeof recorded === "string", label);
  const actual = JSON.parse(body) as Record<string, unknown>;
  const original = JSON.parse(recorded) as {
    points: { snapshot_date: unknown }[];
    window: string | null;
  };
  const dates = original.points
    .map((point) => point.snapshot_date)
    .filter(
      (date): date is string =>
        typeof date === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(date) &&
        new Date(`${date}T00:00:00Z`).toJSON()?.slice(0, 10) === date,
    );
  const days = [...new Set(dates)].sort();
  const dayWindow = original.window?.match(/^([1-9]\d*)d$/);
  const requestedDays =
    original.window === "1y" ? 365 : dayWindow ? Number(dayWindow[1]) : null;
  const evidence = {
    oldest_day: days[0] ?? null,
    newest_day: days.at(-1) ?? null,
    days_covered: days.length,
    captured_from: days[0] ?? null,
    window_truncated:
      requestedDays !== null && days.length > 0
        ? days.length < requestedDays
        : null,
  };
  for (const [field, expected] of Object.entries(evidence)) {
    assert.equal(actual[field], expected, `${label}: ${field}`);
    if (!Object.hasOwn(original, field)) delete actual[field];
  }
  assert.equal(JSON.stringify(actual), recorded, label);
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
