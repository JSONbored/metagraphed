// Migration 0094 on PostgreSQL 18: the x402 payment-attempt journal's
// constraints refuse every row the protocol cannot act on, and the store
// (src/x402-attempt-store-pg.ts) binds one envelope per signed payment and
// claims it once, under concurrent requests presenting the same payment.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import {
  createPgStoreRuntime,
  type PgStoreRuntime,
} from "../src/pg-store-runtime.ts";
import { createPgX402AttemptStore } from "../src/x402-attempt-store-pg.ts";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";

const url = pg18FixtureUrl();
const database = `x402_attempts_${randomUUID().replaceAll("-", "")}`;
const target = new URL(url);
target.pathname = `/${database}`;
const admin = new Client({
  connectionString: url.toString(),
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000,
});
const control = new Client({
  connectionString: target.toString(),
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000,
});
let created = false;
let runtime: PgStoreRuntime;

const hex = (char: string) => char.repeat(64);
const input = (key: string, print = hex("b"), envelope = "{}") => ({
  identityKey: key,
  requestFingerprint: print,
  facilitatorUrl: "https://facilitator.payai.network",
  envelope,
  payer: "0xpayer",
});

describe("the x402 payment-attempt journal on PostgreSQL 18", () => {
  before(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${database}`);
    created = true;
    await control.connect();
    await control.query("CREATE SCHEMA app");
    await control.query(
      readFileSync(
        new URL(
          "../migrations/postgres/0094_x402_payment_attempts.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    runtime = createPgStoreRuntime({
      connectionString: target.toString(),
      maxConnections: 8,
      connectionTimeoutMillis: 2000,
      idleTimeoutMillis: 1000,
      statementTimeoutMillis: 5000,
      onIdleError(error) {
        throw error;
      },
    });
  });

  after(async () => {
    try {
      await runtime?.close();
      await control.end();
      if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });

  it("refuses rows outside the two states the protocol acts on", async () => {
    const insert = (columns: string, values: unknown[]) =>
      control.query(
        `INSERT INTO app.x402_payment_attempts (${columns}) VALUES (${values
          .map((_, i) => `$${i + 1}`)
          .join(", ")})`,
        values,
      );
    const base = "identity_key, request_fingerprint, facilitator_url, payer";
    for (const [columns, values] of [
      // A key or fingerprint that is not 64 lowercase hex.
      [
        `${base}, envelope`,
        [hex("A"), hex("b"), "https://f.example", "p", "{}"],
      ],
      [
        `${base}, envelope`,
        [hex("a"), "b".repeat(63), "https://f.example", "p", "{}"],
      ],
      // A facilitator that is not an http(s) URL.
      [`${base}, envelope`, [hex("a"), hex("b"), "ftp://f.example", "p", "{}"]],
      // Pending without its envelope; consumed without a receipt or with one.
      [base, [hex("a"), hex("b"), "https://f.example", "p"]],
      [
        `${base}, state`,
        [hex("a"), hex("b"), "https://f.example", "p", "consumed"],
      ],
      [
        `${base}, state, envelope, receipt`,
        [hex("a"), hex("b"), "https://f.example", "p", "consumed", "{}", "r"],
      ],
      [
        `${base}, envelope, receipt`,
        [hex("a"), hex("b"), "https://f.example", "p", "{}", "r"],
      ],
      [
        `${base}, state, envelope`,
        [hex("a"), hex("b"), "https://f.example", "p", "settled", "{}"],
      ],
    ] as const)
      await assert.rejects(insert(columns, [...values]), /check constraint/);
    assert.equal(
      (
        await control.query(
          "SELECT count(*)::int AS n FROM app.x402_payment_attempts",
        )
      ).rows[0].n,
      0,
    );
  });

  it("binds one envelope per signed payment and claims it exactly once", async () => {
    const store = createPgX402AttemptStore(runtime);
    const key = hex("c");
    const bound = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        store.bind(input(key, i === 0 ? hex("b") : hex("d"), `{"n":${i}}`)),
      ),
    );
    // Every caller reads back the one row that won.
    assert.equal(new Set(bound.map((row) => row.envelope)).size, 1);
    const winner = bound[0]!;
    assert.equal(winner.state, "pending");
    const claims = await Promise.all(
      Array.from({ length: 6 }, () =>
        store.consume(key, winner.requestFingerprint, "receipt"),
      ),
    );
    assert.equal(claims.filter(Boolean).length, 1);
    const consumed = await store.get(key);
    assert.deepEqual(
      {
        state: consumed?.state,
        envelope: consumed?.envelope,
        receipt: consumed?.receipt,
      },
      { state: "consumed", envelope: null, receipt: "receipt" },
    );
    // A consumed payment is never claimed again or re-bound.
    assert.equal(
      await store.consume(key, winner.requestFingerprint, "x"),
      false,
    );
    assert.equal((await store.bind(input(key))).state, "consumed");
    const { rows } = await control.query(
      "SELECT updated_at >= created_at AS ordered FROM app.x402_payment_attempts WHERE identity_key = $1",
      [key],
    );
    assert.equal(rows[0].ordered, true);
  });

  it("a claim for another request's fingerprint leaves the attempt pending", async () => {
    const store = createPgX402AttemptStore(runtime);
    const key = hex("e");
    await store.bind(input(key));
    assert.equal(await store.consume(key, hex("f"), "r"), false);
    assert.equal((await store.get(key))?.state, "pending");
    assert.equal(await store.get(hex("9")), null);
  });
});
