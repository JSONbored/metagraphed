import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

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
