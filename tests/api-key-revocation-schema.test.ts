import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { test } from "vitest";

test("the native account schema stores revocation intent and enforces key identity", async () => {
  const db = new PGlite();
  try {
    await db.exec(
      readFileSync("migrations/postgres/0010_account_state.sql", "utf8"),
    );
    await db.exec("SET search_path TO app");
    await db.exec(
      "INSERT INTO api_keys (unkey_key_id,owner_contact,tier,created_at,revoked_at) VALUES ('key_active','synthetic','free',1,NULL),('key_revoked','synthetic','free',2,3)",
    );
    assert.deepEqual(
      (
        await db.query(
          "SELECT unkey_key_id,revoked_at,revocation_requested_at FROM api_keys ORDER BY unkey_key_id",
        )
      ).rows,
      [
        {
          unkey_key_id: "key_active",
          revoked_at: null,
          revocation_requested_at: null,
        },
        {
          unkey_key_id: "key_revoked",
          revoked_at: 3,
          revocation_requested_at: null,
        },
      ],
    );
    await db.exec(
      "UPDATE api_keys SET revocation_requested_at=4 WHERE unkey_key_id='key_active'",
    );
    assert.equal(
      (
        await db.query<{ revocation_requested_at: number }>(
          "SELECT revocation_requested_at FROM api_keys WHERE unkey_key_id='key_active'",
        )
      ).rows[0]!.revocation_requested_at,
      4,
    );
    await assert.rejects(
      db.exec(
        "INSERT INTO api_keys (unkey_key_id,owner_contact,tier,created_at) VALUES ('key_active','synthetic','free',5)",
      ),
      /duplicate key/,
    );
  } finally {
    await db.close();
  }
});
