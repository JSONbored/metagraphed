// src/jsonb-param.ts: the `?::jsonb` text a writer of chain-sourced strings
// sends, against PostgreSQL's own jsonb input (PGlite).
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { describe, test } from "vitest";
import { jsonbParam } from "../src/jsonb-param.ts";

describe("a jsonb parameter of chain-sourced strings", () => {
  test("PostgreSQL refuses the plain JSON, and takes the parameter with every NUL removed", async () => {
    const rows = [
      {
        coldkey: "ab".repeat(32),
        name: "\u0000lead",
        url: "mid\u0000dle",
        discord: "\u0000\u0000",
        nested: { list: ["tail\u0000", 7, null, true] },
        surrogate: "a\ud800b",
        deposit: "1000",
      },
    ];
    const db = new PGlite();
    await assert.rejects(
      db.query("SELECT $1::jsonb", [JSON.stringify(rows)]),
      /unsupported Unicode escape sequence/,
    );
    await assert.rejects(
      db.query("SELECT $1::jsonb", [
        JSON.stringify([{ surrogate: "a\ud800b" }]),
      ]),
    );
    const [row] = (
      await db.query<{ v: unknown }>("SELECT $1::jsonb AS v", [
        jsonbParam(rows),
      ])
    ).rows;
    assert.deepEqual(row!.v, [
      {
        coldkey: "ab".repeat(32),
        name: "lead",
        url: "middle",
        discord: "",
        nested: { list: ["tail", 7, null, true] },
        surrogate: "a\ufffdb",
        deposit: "1000",
      },
    ]);
    await db.close();
  });

  test("a value with nothing to remove is JSON.stringify's own text", () => {
    const value = [{ a: "x", b: 1, c: null, d: [true, "y"], e: "é\u{1f600}" }];
    assert.equal(jsonbParam(value), JSON.stringify(value));
  });
});
