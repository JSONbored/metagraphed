// Each weight setter's hotkey: the UID's holder at the block of its last set,
// from state.neuron_registrations (src/db/state-uid-hotkeys.ts) on a real
// engine holding the state migration, and the lane's rows carrying it
// (src/uid-hotkeys-store.ts withSetterHotkeys).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import {
  createStateUidHotkeysStore,
  UID_HOTKEYS_READ_CAP,
} from "../src/db/state-uid-hotkeys.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import {
  selectedUidHotkeysStore,
  withSetterHotkeys,
  type UidHotkeysStore,
} from "../src/uid-hotkeys-store.ts";

const key = (n: number) => n.toString(16).padStart(64, "0");
const ss58 = (n: number) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(key(n), "hex")))!;

describe("the UID holder at a block", () => {
  let db: PGlite;
  const store = () =>
    createStateUidHotkeysStore({
      query: async <T>(text: string, values: unknown[] = []) =>
        (await db.query(toPositionalPlaceholders(text), values)).rows as T[],
    });
  /** (netuid, uid, valid_from, valid_to, hotkey, registered_at_block) */
  const held = async (
    rows: [number, number, number, number | null, number, number][],
  ) => {
    for (const [netuid, uid, from, to, hotkey, registered] of rows)
      await db.query(
        "INSERT INTO state.neuron_registrations (netuid, uid, valid_from, valid_to, " +
          "hotkey, coldkey, registered_at_block) VALUES ($1, $2, $3, $4, " +
          "decode($5, 'hex'), decode($6, 'hex'), $7)",
        [netuid, uid, from, to, key(hotkey), key(900), registered],
      );
  };

  beforeEach(async () => {
    db = new PGlite();
    // 0060 creates the state schema 0070's tables live in.
    for (const name of [
      "0060_subnet_emission_state.sql",
      "0070_state_subnets_and_stake.sql",
    ])
      await db.exec(
        readFileSync(
          new URL(`../migrations/postgres/${name}`, import.meta.url),
          "utf8",
        ),
      );
    await db.exec("SET search_path TO state");
  });
  afterEach(() => db.close());

  test("each pair resolves to the hotkey the chain had registered there at the block", async () => {
    await held([
      // 1/1: one holder since block 100, first observed at 500.
      [1, 1, 500, null, 11, 100],
      // 1/2: H12 until a re-registration at 1500 (observed at 2000), then H13.
      [1, 2, 500, 2000, 12, 100],
      [1, 2, 2000, null, 13, 1500],
      // 1/3: a hotkey swap seen at 3000 (one registration, two hotkeys).
      [1, 3, 500, 3000, 14, 200],
      [1, 3, 3000, null, 15, 200],
      // 2/1: registered at 5000, after every block asked below.
      [2, 1, 5000, null, 16, 5000],
    ]);
    const found = await store().hotkeysAt([
      { netuid: 1, uid: 1, block: 300 },
      // Before the re-registration: the old holder, though its row was
      // replaced at an observation after this block.
      { netuid: 1, uid: 2, block: 1400 },
      { netuid: 3, uid: 9, block: 1400 },
      { netuid: 1, uid: 3, block: 2500 },
      { netuid: 2, uid: 1, block: 4000 },
    ]);
    assert.deepEqual(
      Object.fromEntries(found),
      { "1:1": ss58(11), "1:2": ss58(12), "1:3": ss58(14) },
      "2/1 had no holder at 4000 and 3/9 none recorded: never today's holder",
    );
    // After the re-registration, observed or not yet: the new holder.
    const later = await store().hotkeysAt([
      { netuid: 1, uid: 2, block: 1800 },
      { netuid: 1, uid: 2, block: 2500 },
    ]);
    assert.equal(later.get("1:2"), ss58(13));
  });

  test("an unusable pair is dropped rather than widened, and none reads nothing", async () => {
    const statements: string[] = [];
    const counted = createStateUidHotkeysStore({
      query: async <T>(text: string, values: unknown[] = []) => {
        statements.push(text);
        return (await db.query(toPositionalPlaceholders(text), values))
          .rows as T[];
      },
    });
    assert.equal(
      (
        await counted.hotkeysAt([
          { netuid: -1, uid: 1, block: 1 },
          { netuid: 1, uid: 70000, block: 1 },
          { netuid: 1, uid: 1, block: Number.NaN },
        ])
      ).size,
      0,
    );
    assert.equal(statements.length, 0);
    // A negative or unsafe block is dropped too, never read as block 0.
    assert.equal(
      (
        await counted.hotkeysAt([
          { netuid: 1, uid: 1, block: -1 },
          { netuid: 1, uid: 1, block: Number.MAX_SAFE_INTEGER + 2 },
        ])
      ).size,
      0,
    );
    assert.equal(statements.length, 0);
  });

  test("a holder that is not a 32-byte account is dropped, not published", async () => {
    const stub = createStateUidHotkeysStore({
      query: async <T>() =>
        [
          { netuid: 1, uid: 1, hotkey: "abcd" },
          { netuid: 1, uid: 2, hotkey: key(12) },
        ] as T[],
    });
    const found = await stub.hotkeysAt([
      { netuid: 1, uid: 1, block: 10 },
      { netuid: 1, uid: 2, block: 10 },
    ]);
    assert.deepEqual(Object.fromEntries(found), { "1:2": ss58(12) });
  });

  test("a read past the setter population's bound is refused, not truncated", async () => {
    const pairs = Array.from({ length: UID_HOTKEYS_READ_CAP + 1 }, (_, i) => ({
      netuid: 1,
      uid: i % 65536,
      block: 1,
    }));
    await assert.rejects(
      store().hotkeysAt(pairs),
      /Too many native UID hotkey pairs/,
    );
  });
});

describe("the setter rows carry each pair's hotkey", () => {
  afterEach(() => vi.restoreAllMocks());
  const rows = [
    { netuid: 1, uid: 2, weight_sets: 9, last_block: 1400 },
    { netuid: 1, uid: 3, weight_sets: 4, last_block: 2500 },
    // The event table's rows carry no block: nothing to resolve.
    { netuid: 2, uid: 5, weight_sets: 1 },
  ];

  test("the holder joins its own pair, and the block leaves the row", async () => {
    const asked: unknown[] = [];
    const store: UidHotkeysStore = {
      async hotkeysAt(pairs) {
        asked.push(...pairs);
        return new Map([["1:2", "5Holder"]]);
      },
    };
    assert.deepEqual(await withSetterHotkeys(store, rows), [
      { netuid: 1, uid: 2, weight_sets: 9, hotkey: "5Holder" },
      { netuid: 1, uid: 3, weight_sets: 4 },
      { netuid: 2, uid: 5, weight_sets: 1 },
    ]);
    assert.deepEqual(asked, [
      { netuid: 1, uid: 2, block: 1400 },
      { netuid: 1, uid: 3, block: 2500 },
    ]);
  });

  test("a failed resolution publishes the counts without hotkeys, and says so", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failing: UidHotkeysStore = {
      hotkeysAt: async () => {
        throw new Error("relation does not exist");
      },
    };
    assert.deepEqual(await withSetterHotkeys(failing, rows), [
      { netuid: 1, uid: 2, weight_sets: 9 },
      { netuid: 1, uid: 3, weight_sets: 4 },
      { netuid: 2, uid: 5, weight_sets: 1 },
    ]);
    assert.equal(warn.mock.calls.length, 1);
    assert.match(
      String(warn.mock.calls[0]![0]),
      /weight-setter-hotkeys-unresolved/,
    );
    // No store: the same bare rows, and no read.
    assert.deepEqual(await withSetterHotkeys(null, rows.slice(2)), [
      { netuid: 2, uid: 5, weight_sets: 1 },
    ]);
  });

  test("rows with no usable pair ask the store nothing", async () => {
    let asked = 0;
    const store: UidHotkeysStore = {
      async hotkeysAt() {
        asked += 1;
        return new Map();
      },
    };
    const unusable = [
      { netuid: true, uid: 1, weight_sets: 1, last_block: 10 },
      { netuid: -1, uid: 1, weight_sets: 1, last_block: 10 },
      { netuid: 1, uid: 1, weight_sets: 1, last_block: null },
    ];
    assert.deepEqual(await withSetterHotkeys(store, unusable), [
      { netuid: true, uid: 1, weight_sets: 1 },
      { netuid: -1, uid: 1, weight_sets: 1 },
      { netuid: 1, uid: 1, weight_sets: 1 },
    ]);
    assert.equal(asked, 0);
  });

  test("an unusable row beside a usable one keeps no hotkey", async () => {
    const store: UidHotkeysStore = {
      hotkeysAt: async () => new Map([["1:2", "5Holder"]]),
    };
    assert.deepEqual(
      await withSetterHotkeys(store, [
        { netuid: 1, uid: 2, weight_sets: 9, last_block: 1400 },
        { netuid: null, uid: 2, weight_sets: 1, last_block: 1400 },
      ]),
      [
        { netuid: 1, uid: 2, weight_sets: 9, hotkey: "5Holder" },
        { netuid: null, uid: 2, weight_sets: 1 },
      ],
    );
  });

  test("numeric strings and bigints from the driver resolve like numbers", async () => {
    const asked: unknown[] = [];
    const store: UidHotkeysStore = {
      async hotkeysAt(pairs) {
        asked.push(...pairs);
        return new Map([["4:7", "5Driver"]]);
      },
    };
    assert.deepEqual(
      await withSetterHotkeys(store, [
        { netuid: "4", uid: 7n, weight_sets: 2, last_block: "900" },
      ]),
      [{ netuid: "4", uid: 7n, weight_sets: 2, hotkey: "5Driver" }],
    );
    assert.deepEqual(asked, [{ netuid: 4, uid: 7, block: 900 }]);
  });

  test("a non-Error failure is still logged by its text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failing: UidHotkeysStore = {
      hotkeysAt: async () => {
        throw "store offline";
      },
    };
    await withSetterHotkeys(failing, rows.slice(0, 1));
    assert.match(String(warn.mock.calls[0]![0]), /store offline/);
  });

  test("an absent key is no store; a malformed one is a configuration error", () => {
    assert.equal(selectedUidHotkeysStore({}), null);
    assert.equal(selectedUidHotkeysStore(null), null);
    assert.equal(selectedUidHotkeysStore("env"), null);
    for (const UID_HOTKEYS_STORE of [{}, null, { hotkeysAt: 1 }])
      assert.throws(
        () => selectedUidHotkeysStore({ UID_HOTKEYS_STORE }),
        /Invalid native UID hotkeys store/,
      );
    const store: UidHotkeysStore = { hotkeysAt: async () => new Map() };
    assert.equal(selectedUidHotkeysStore({ UID_HOTKEYS_STORE: store }), store);
  });
});
