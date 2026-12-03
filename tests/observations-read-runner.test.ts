// Which store answers an observation read (src/observations-read-runner.ts).
//
// The property that matters is that the selector cannot hand back a store for
// a family Neon has not been DECLARED to own -- not partly, not without the
// binding to reach it, and not without somewhere to release the connection.
// Getting that wrong is silent: a read against a store that does not hold the
// rows returns an empty set, which every caller renders as "no data" rather
// than as an error.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  observationsReadDb,
  pgObservationsReadDb,
} from "../src/observations-read-runner.ts";
import { storeAll } from "../src/analytics-live.ts";

const HYPERDRIVE = { connectionString: "postgresql://example/db" };
const ctx = { waitUntil() {} };

describe("pgObservationsReadDb", () => {
  test("passes the statement through verbatim, with its params", async () => {
    // Verbatim is the point: createPgSql rewrites ? -> $n, so the two stores
    // are asked the SAME question and a difference cannot come from the text.
    const seen: { text: string; values: unknown[] }[] = [];
    const db = pgObservationsReadDb({
      unsafe: async (text: string, values: unknown[] = []) => {
        seen.push({ text, values });
        return [{ n: 1 }];
      },
    });
    const rows = await storeAll(db, "SELECT ? AS n FROM surface_checks", [7]);
    assert.deepEqual(seen, [
      { text: "SELECT ? AS n FROM surface_checks", values: [7] },
    ]);
    assert.deepEqual(rows, [{ n: 1 }]);
  });

  test("a bare array is read as rows, the shape Postgres returns", async () => {
    const db = pgObservationsReadDb({
      unsafe: async () => [{ a: 1 }, { a: 2 }],
    });
    assert.equal((await storeAll(db, "SELECT 1", [])).length, 2);
  });

  test("prepare().all() works WITHOUT a bind, the shape D1 also offers", async () => {
    // src/top-holders-holdings.ts calls `db.prepare(sql).all?.()` -- its
    // statement carries no parameters, so it never binds. An adapter offering
    // only the bind path would make `.all` undefined there; the `?.` would
    // swallow it into `undefined` rows and the route would serve an empty
    // holdings list rather than fail loudly.
    const seen: unknown[][] = [];
    const db = pgObservationsReadDb({
      unsafe: async (_text: string, values: unknown[] = []) => {
        seen.push(values);
        return [{ netuid: 1 }];
      },
    });
    // Rows, directly. The predecessor's divergence -- one adapter answering a
    // bare array where the other answered { results }, silently flipping a
    // successful read into a failure branch -- is unrepresentable now that
    // there is one verb and one shape (#10909).
    assert.deepEqual(await db.query("SELECT netuid FROM subnet_snapshots"), [
      { netuid: 1 },
    ]);
    assert.deepEqual(seen, [[]]);
  });

  test("the rows come back in order, so a caller can take the first", async () => {
    // The other half of the retired divergence (#10909): this adapter had no
    // `first()` where its twin did, so a caller that used one got "not a
    // function" -- swallowed by the try/catch these readers wrap their query
    // in and reported as a decline rather than as a broken read. With one verb
    // there is no second shape to be missing; a caller takes rows[0] itself,
    // and an empty read is an empty array rather than a shape question.
    const db = pgObservationsReadDb({
      unsafe: async () => [{ captured_at: 7 }, { captured_at: 6 }],
    });
    const rows = await db.query("SELECT 1", [1]);
    assert.deepEqual(rows[0], { captured_at: 7 });

    const empty = pgObservationsReadDb({ unsafe: async () => [] });
    assert.deepEqual(await empty.query("SELECT 1"), []);
  });

  test("a rejected read degrades to zero rows rather than throwing", async () => {
    // storeAll's contract, which the adapter must not break: these are serving
    // paths and a failed read is a schema-stable empty payload, not a 500.
    const db = pgObservationsReadDb({
      unsafe: async () => {
        throw new Error("relation missing");
      },
    });
    assert.deepEqual(await storeAll(db, "SELECT 1", []), []);
  });
});

describe("observationsReadDb", () => {
  // An undeclared store must produce NO store rather than a second one: the
  // read helpers treat undefined as zero rows and every caller declines on it.
  test("the native observation store answers", () => {
    const store = {
      nativePostgres: true as const,
      transaction: async () => undefined,
      unsafe: async () => [{ n: 1 }],
    };
    const db = observationsReadDb({ OBSERVATIONS_STORE: store });
    assert.ok(db?.query, "expected the native adapter");
  });

  test("an injected runner answers when no native store is bound", () => {
    const db = observationsReadDb({}, null, {
      sql: { unsafe: async () => [] },
    });
    assert.ok(db?.query, "expected the injected adapter");
  });

  test("a bound Hyperdrive alone is no store", () => {
    // The Hyperdrive runner retired with phase 8: the native runtime forbids
    // the binding, so nothing may read through it.
    const env = { HYPERDRIVE } as never;
    assert.equal(observationsReadDb(env, ctx), undefined);
  });

  test("an empty env is undefined, not an empty stub", () => {
    // Substituting an empty stub would turn "no store" into "a store that
    // answered nothing", which is the distinction #9754 was about.
    assert.equal(observationsReadDb({}, ctx), undefined);
    assert.equal(observationsReadDb(null, ctx), undefined);
  });
});
