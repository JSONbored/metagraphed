// The reviewed runtime notes (registry/runtime-notes.json, src/runtime-notes.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "vitest";
import { specVersionFromTag } from "../src/upgrade-radar.ts";
import { parseRuntimeNotes, runtimeNotes } from "../src/runtime-notes.ts";

const file = JSON.parse(
  readFileSync(
    new URL("../registry/runtime-notes.json", import.meta.url),
    "utf8",
  ),
);
const entry = (spec_version: number, change: Record<string, unknown> = {}) => ({
  spec_version,
  releases: [],
  commit: null,
  skipped: [],
  references: [],
  points: [],
  ...change,
});
const wrap = (...versions: unknown[]) => ({
  schema_version: 1,
  repository: "https://github.com/RaoFoundation/subtensor",
  versions,
});

describe("the registry file", () => {
  const entries = [...parseRuntimeNotes(file).values()];

  test("covers every Finney runtime from 101 to 602", () => {
    assert.equal(entries.length, 199);
    assert.equal(entries[0].spec_version, 101);
    assert.equal(entries.at(-1)?.spec_version, 602);
  });

  test("every note names a source, and an entry without one has no notes", () => {
    for (const { spec_version, points, releases, commit } of entries) {
      if (points.length > 0)
        assert.ok(releases.length > 0 || commit, `spec ${spec_version}`);
      // A development branch does not prove what ran.
      if (commit && !commit.on_main)
        assert.deepEqual(points, [], `spec ${spec_version}`);
    }
  });

  test("no release is listed under a version its tag contradicts", () => {
    for (const { spec_version, releases, skipped } of entries) {
      for (const release of releases) {
        const named = specVersionFromTag(release.tag);
        assert.ok(named === null || named === spec_version, release.tag);
      }
      for (const other of skipped)
        assert.ok(other.spec_version < spec_version, other.tag);
    }
  });

  test("notes are plain sentences: no markup, no links", () => {
    for (const { spec_version, points } of entries)
      for (const { text, audiences } of points) {
        assert.doesNotMatch(text, /[<>`]|https?:|\]\(/, `spec ${spec_version}`);
        assert.match(text, /^[A-Z].*\.$/, `spec ${spec_version}: ${text}`);
        assert.ok(audiences.length > 0);
      }
  });
});

describe("parseRuntimeNotes", () => {
  test("a version before its review has no entry", () => {
    assert.equal(runtimeNotes(9_999), undefined);
    assert.equal(runtimeNotes(602)?.releases[0].tag, "v602");
  });

  test("refuses a repeated or misplaced version", () => {
    assert.throws(
      () => parseRuntimeNotes(wrap(entry(102), entry(101))),
      /out of order at spec 101/,
    );
    assert.throws(
      () => parseRuntimeNotes(wrap(entry(101), entry(101))),
      /out of order at spec 101/,
    );
  });

  test("refuses any link that is not https", () => {
    for (const url of ["javascript:alert(1)", "http://example.com/x"])
      assert.throws(() =>
        parseRuntimeNotes(
          wrap(entry(101, { references: [{ title: "x", url }] })),
        ),
      );
  });
});
