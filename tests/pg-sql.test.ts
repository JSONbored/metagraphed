// The Postgres placeholder helpers (metagraphed-infra#336).
//
// THE BUG THIS FILE EXISTS FOR is not a crash. SQLite placeholders carry no
// index; Postgres placeholders are `$1, $2, ...` and the numbering must line up
// with the value order exactly. An off-by-one there does not throw -- it binds
// values to the WRONG COLUMNS and returns a confident wrong answer, which is
// the failure mode this repo's column-order tests keep guarding against.
//
// So the assertions are about the built TEXT and the value order, not merely
// that a query ran.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  isPgExceptionalTextKey,
  pgTextKeyMatch,
  pgStatementText,
  toPositionalPlaceholders,
} from "../src/pg-sql.ts";

describe("pgStatementText", () => {
  test("numbers placeholders from $1, interleaved with the literals", () => {
    // The tagged template `SELECT ${a} WHERE b = ${c}` arrives as three chunks
    // and two values; the placeholders belong BETWEEN them, 1-based.
    assert.equal(
      pgStatementText(["SELECT * FROM t WHERE a = ", " AND b = ", ""]),
      "SELECT * FROM t WHERE a = $1 AND b = $2",
    );
  });

  test("a statement with no values is unchanged", () => {
    assert.equal(pgStatementText(["SELECT 1"]), "SELECT 1");
  });

  test("placeholder count matches value count, at width", () => {
    // Three placeholders for three values -- the property that actually has to
    // hold, asserted rather than eyeballed at one size.
    const chunks = ["a ", " b ", " c ", " d"];
    const text = pgStatementText(chunks);
    assert.deepEqual(text.match(/\$\d+/g), ["$1", "$2", "$3"]);
  });

  test("does NOT emit SQLite's placeholder", () => {
    // The whole point of this function: `strings.join("?")` is correct for D1
    // and silently wrong here.
    assert.equal(pgStatementText(["x = ", ""]).includes("?"), false);
  });
});

describe("toPositionalPlaceholders", () => {
  test("numbers each ? in order", () => {
    assert.equal(
      toPositionalPlaceholders(
        "SELECT * FROM t WHERE a = ? AND b = ? ORDER BY c LIMIT ?",
      ),
      "SELECT * FROM t WHERE a = $1 AND b = $2 ORDER BY c LIMIT $3",
    );
  });

  test("leaves a ? inside a string literal alone", () => {
    // THE CASE THAT SILENTLY CORRUPTS. Renumbering a `?` that is data shifts
    // every placeholder after it, so values bind one column off -- and the
    // query still runs.
    assert.equal(
      toPositionalPlaceholders(
        "SELECT ? WHERE label = 'why? really' AND b = ?",
      ),
      "SELECT $1 WHERE label = 'why? really' AND b = $2",
    );
  });

  test("handles a doubled quote inside a literal", () => {
    // SQLite escapes a quote by doubling it. Read as close-then-open the state
    // still lands correct, which this pins rather than leaves to luck.
    assert.equal(
      toPositionalPlaceholders("SELECT ? WHERE s = 'it''s ok' AND t = ?"),
      "SELECT $1 WHERE s = 'it''s ok' AND t = $2",
    );
  });

  test("handles double-quoted identifiers", () => {
    assert.equal(
      toPositionalPlaceholders('SELECT "od?d" FROM t WHERE a = ?'),
      'SELECT "od?d" FROM t WHERE a = $1',
    );
  });

  test("a statement with no placeholders is unchanged", () => {
    const s = "SELECT count(*) FROM neuron_daily";
    assert.equal(toPositionalPlaceholders(s), s);
  });

  test("placeholder count is preserved exactly", () => {
    // The property that actually has to hold at any width: n placeholders in,
    // n numbered placeholders out, numbered 1..n with no gaps or repeats.
    const sql = "a=? b=? c=? d=? e=? f=? g=? h=? i=? j=? k=?";
    const out = toPositionalPlaceholders(sql);
    assert.deepEqual(
      out.match(/\$\d+/g),
      Array.from({ length: 11 }, (_, i) => `$${i + 1}`),
    );
    assert.equal(out.includes("?"), false);
  });
});

// The PostgreSQL-untypable text key, and the protocol for comparing one.
//
// Four native read paths each carried their own copy of this detection, three
// naming the result `exceptional`. The call sites live behind the pinned
// document decoder and so only execute in CI's image; the extracted logic is
// testable here, which is where it belongs.
describe("isPgExceptionalTextKey", () => {
  test("NUL and lone surrogates are exceptional", () => {
    assert.equal(isPgExceptionalTextKey("a\u0000b"), true);
    // A high surrogate with no low one, and a low with no high: neither is
    // valid UTF-8, which is what `text` demands.
    assert.equal(isPgExceptionalTextKey("a\uD800b"), true);
    assert.equal(isPgExceptionalTextKey("a\uDFFFb"), true);
  });

  test("ordinary keys, including non-ASCII and real pairs, are not", () => {
    // The negative cases carry the weight: a detector that flags everything
    // would send every key down the bytea path and still pass a positive test.
    assert.equal(isPgExceptionalTextKey("5GrwvaEF5zXb26Fz9rcQpDWS57Ct"), false);
    assert.equal(isPgExceptionalTextKey(""), false);
    assert.equal(isPgExceptionalTextKey("validator-ü-名"), false);
    // A WELL-FORMED surrogate pair is one emoji, not a lone surrogate, and
    // `text` carries it fine -- the regex must not fire on the pair.
    assert.equal(isPgExceptionalTextKey("ok-\u{1F600}"), false);
  });
});

describe("pgTextKeyMatch", () => {
  test("an ordinary key compares as text and binds the string", () => {
    const match = pgTextKeyMatch("m.hotkey", "5Grwva", "$3");
    assert.equal(match.predicate, "m.hotkey=$3::text");
    assert.equal(match.value, "5Grwva");
  });

  test("an exceptional key compares through convert_to and binds bytea", () => {
    const match = pgTextKeyMatch("m.hotkey", "a\u0000b", "$1");
    assert.equal(match.predicate, "convert_to(m.hotkey,'UTF8')=$1::bytea");
    assert.ok(Buffer.isBuffer(match.value));
    // Round-trips: the bytes are the key's UTF-8, so the comparison is exact
    // rather than a lossy rendering of it.
    assert.equal((match.value as Buffer).toString("utf8"), "a\u0000b");
  });

  test("the column and placeholder are the caller's, not invented", () => {
    // Placeholder numbering belongs to whoever accumulates the values array,
    // so this must thread both through untouched.
    assert.equal(
      pgTextKeyMatch("c.hotkey", "k", "$12").predicate,
      "c.hotkey=$12::text",
    );
    assert.equal(
      pgTextKeyMatch("account", "a\uD800", "$2").predicate,
      "convert_to(account,'UTF8')=$2::bytea",
    );
  });
});
