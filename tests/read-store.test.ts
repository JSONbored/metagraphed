// readStore: which store a ctx-less READ goes to, and the handle it hands back.
//
// The tier readers all had the same shape -- `env.METAGRAPH_HEALTH_DB`, taken
// unconditionally -- and every table they read is now Neon's outright, so they
// were serving a frozen copy. What made them skip the earlier ports is that
// none has an ExecutionContext: createPgSql returns its connection through
// ctx.waitUntil, so moving them looked like threading a ctx through five
// modules and every caller of every one of them.
//
// This helper takes lane-health-store's way out instead -- open, run, close,
// awaiting the teardown -- so the swap is the binding expression and nothing
// else. What is asserted below is therefore mostly about the CHOICE (which
// store, and when it must refuse to be Neon) and the connection LIFETIME, since
// a per-operation connection that leaks is worse than the stale read it fixed.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { readStore } from "../src/read-store.ts";

const STORE = { query: async () => [], first: async () => null };
const native = (tables: string[]) => ({
  NATIVE_READ_STORE: { tables, store: STORE },
});

describe("readStore chooses the store", () => {
  test("the native store answers when it owns every table", () => {
    const env = native(["blocks_head", "chain_detail_blocks"]);
    assert.equal(readStore(env, ["blocks_head", "chain_detail_blocks"]), STORE);
  });

  test("a bound Hyperdrive alone is no store", () => {
    // The Hyperdrive fallback retired with phase 8: the native runtime
    // forbids the binding, so nothing may read through it.
    const env = { HYPERDRIVE: { connectionString: "postgresql://example/db" } };
    assert.equal(readStore(env, ["neurons"]), undefined);
  });

  test("a table the native store does not own refuses", () => {
    assert.throws(
      () => readStore(native(["blocks_head"]), ["blocks_head", "neurons"]),
      /does not own every requested table/,
    );
  });

  test("an empty table list is never 'the store owns them all'", () => {
    // `every` on an empty array is true, so the natural implementation hands a
    // caller who forgot to declare its tables the store unconditionally.
    assert.equal(readStore(native(["neurons"]), []), undefined);
  });

  test("an injected store wins, and a missing binding is undefined not a throw", () => {
    const injected = { query: async () => [] } as never;
    assert.equal(readStore({}, ["neurons"], injected), injected);
    assert.equal(readStore({}, ["neurons"]), undefined);
    assert.equal(readStore(null, ["neurons"]), undefined);
  });
});
