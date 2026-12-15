import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { test } from "vitest";
import { buildAlphaPoolHistory } from "../src/alpha-pools.ts";
import { createStateAlphaPoolsStore } from "../src/db/state-alpha-pools.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";

test("pool history follows stored blocks through the first epoch as the head moves", async () => {
  const db = new PGlite();
  try {
    for (const migration of [
      "0060_subnet_emission_state.sql",
      "0070_state_subnets_and_stake.sql",
    ])
      await db.exec(
        readFileSync(
          new URL(`../migrations/postgres/${migration}`, import.meta.url),
          "utf8",
        ),
      );
    await db.exec(`SET search_path TO state;
      INSERT INTO observations VALUES ('hotkey_alpha', 482, now());
      INSERT INTO hotkey_alpha_epochs
      SELECT 7, b, now(), b - 1, ARRAY[decode(repeat('01', 32), 'hex')],
        ARRAY[9007199254740993::bigint], ARRAY[123.00000000000000001::numeric]
      FROM generate_series(0, 241) i
      CROSS JOIN LATERAL (SELECT 2 * i + 2 AS b) e;`);
    const store = createStateAlphaPoolsStore({
      query: async <T>(text: string, values: unknown[] = []) =>
        (await db.query(toPositionalPlaceholders(text), values)).rows as T[],
    });
    const hotkey = encodeAccountId32(new Uint8Array(32).fill(1))!;
    const first = (await store.history(7, hotkey))!;
    assert.equal(first.oldest_block, 2);
    assert.equal(first.newest_block, 482);
    assert.equal(first.points.length, 240);
    assert.equal(first.points[0]!.block_number, 482);
    assert.equal(first.points[0]!.alpha, "9007199254740993");
    assert.equal(first.points[0]!.shares, "123.00000000000000001");
    const before = buildAlphaPoolHistory(first, 7, hotkey).next_before;
    assert.equal(before, 4);
    await db.exec("UPDATE observations SET block_number = 484");
    const last = (await store.history(7, hotkey, { before }))!;
    assert.equal(last.newest_block, 484);
    assert.equal(buildAlphaPoolHistory(last, 7, hotkey).next_before, null);
    assert.deepEqual(
      [...first.points, ...last.points].map((p) => p.block_number),
      Array.from({ length: 241 }, (_, i) => 482 - 2 * i),
    );
    for (const boundary of [0, 1, 2])
      assert.deepEqual(
        (await store.history(7, hotkey, { before: boundary }))!.points,
        [],
      );
    const other = (await store.history(8, hotkey))!;
    assert.equal(other.oldest_block, null);
    assert.equal(other.newest_block, null);
    assert.deepEqual(other.points, []);
    const newer = (await store.history(7, hotkey, { before: 600, limit: 1 }))!;
    assert.equal(newer.points[0]!.block_number, 484);
  } finally {
    await db.close();
  }
});
