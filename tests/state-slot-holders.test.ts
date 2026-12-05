// Each slot's holder before a block: migration 0070's
// state.neuron_registrations read on PGlite through the state store
// (src/db/state-slot-holders.ts), and the env seam the deregistration lane
// selects it by (src/slot-holder-store.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test } from "vitest";
import {
  createStateSlotHoldersStore,
  SLOT_HOLDER_BATCH,
} from "../src/db/state-slot-holders.ts";
import { selectedSlotHolderStore } from "../src/slot-holder-store.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";

const hex = (byte: string) => byte.repeat(32);
const ss58 = (key: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(key, "hex"))) as string;
const A = hex("0a");
const B = hex("0b");
const C = hex("0c");

let db: PGlite;
const run =
  (runner: PGlite) =>
  async <T>(text: string, values: unknown[] = []) =>
    (await runner.query(toPositionalPlaceholders(text), values)).rows as T[];

async function holder(
  netuid: number,
  uid: number,
  hotkey: string,
  validFrom: number,
  validTo: number | null,
  registeredAt: number,
) {
  await db.query(
    "INSERT INTO neuron_registrations " +
      "(netuid, uid, valid_from, valid_to, hotkey, coldkey, registered_at_block) " +
      "VALUES ($1, $2, $3, $4, decode($5, 'hex'), decode($6, 'hex'), $7)",
    [netuid, uid, validFrom, validTo, hotkey, hex("ff"), registeredAt],
  );
}

beforeEach(async () => {
  db = new PGlite();
  for (const name of [
    "0060_subnet_emission_state.sql",
    "0061_subnet_commitments.sql",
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

describe("state slot holders", () => {
  test("the holder a registration displaced is the newest row opened before its block", async () => {
    // A held UID 7 from the walk at 100 (registered at 40), B took it at
    // 300 (seen by the walk at 310), and C at 700 (seen at 705).
    await holder(1, 7, A, 100, 310, 40);
    await holder(1, 7, B, 310, 705, 300);
    await holder(1, 7, C, 705, null, 700);
    const store = createStateSlotHoldersStore({ query: run(db) });
    assert.deepEqual(
      await store.predecessors([{ netuid: 1, uid: 7, block_number: 300 }]),
      [{ netuid: 1, uid: 7, hotkey: ss58(A), registered_at_block: 40 }],
    );
    // C's registration at 700: B's row (opened at 310) is the newest before it.
    assert.deepEqual(
      await store.predecessors([{ netuid: 1, uid: 7, block_number: 700 }]),
      [{ netuid: 1, uid: 7, hotkey: ss58(B), registered_at_block: 300 }],
    );
  });

  test("a slot the walk first saw at or after the block has no holder", async () => {
    await holder(1, 7, B, 310, null, 300);
    await holder(2, 9, A, 50, null, 10);
    const store = createStateSlotHoldersStore({ query: run(db) });
    assert.deepEqual(
      await store.predecessors([
        { netuid: 1, uid: 7, block_number: 310 },
        { netuid: 1, uid: 8, block_number: 900 },
        { netuid: 2, uid: 9, block_number: 51 },
      ]),
      [{ netuid: 2, uid: 9, hotkey: ss58(A), registered_at_block: 10 }],
    );
  });

  test("malformed slots are not asked, and an empty ask reads nothing", async () => {
    await holder(1, 7, A, 100, null, 40);
    let statements = 0;
    const store = createStateSlotHoldersStore({
      query: async <T>(text: string, values?: unknown[]) => {
        statements += 1;
        return run(db)<T>(text, values);
      },
    });
    assert.deepEqual(
      await store.predecessors([
        { netuid: -1, uid: 7, block_number: 500 },
        { netuid: 1, uid: 70000, block_number: 500 },
        { netuid: 1, uid: 7, block_number: 0 },
        { netuid: 1.5, uid: 7, block_number: 500 },
      ]),
      [],
    );
    assert.equal(statements, 0);
    await assert.rejects(
      store.predecessors(null as unknown as []),
      /Invalid native slot holder query/,
    );
  });

  test("a large ask is split into bounded statements", async () => {
    await holder(3, 0, A, 10, null, 5);
    let statements = 0;
    const store = createStateSlotHoldersStore({
      query: async <T>(text: string, values?: unknown[]) => {
        statements += 1;
        return run(db)<T>(text, values);
      },
    });
    const slots = Array.from({ length: SLOT_HOLDER_BATCH + 1 }, (_, uid) => ({
      netuid: 3,
      uid,
      block_number: 100,
    }));
    const holders = await store.predecessors(slots);
    assert.equal(statements, 2);
    assert.deepEqual(holders, [
      { netuid: 3, uid: 0, hotkey: ss58(A), registered_at_block: 5 },
    ]);
  });

  test("a row whose key or block cannot be read is dropped", async () => {
    const store = createStateSlotHoldersStore({
      query: async <T>() =>
        [
          { netuid: 1, uid: 1, hotkey: "zz", registered_at_block: "5" },
          { netuid: 1, uid: 2, hotkey: A, registered_at_block: "x" },
          { netuid: 1, uid: 3, hotkey: B, registered_at_block: "9" },
        ] as T[],
    });
    assert.deepEqual(
      await store.predecessors([{ netuid: 1, uid: 3, block_number: 10 }]),
      [{ netuid: 1, uid: 3, hotkey: ss58(B), registered_at_block: 9 }],
    );
  });
});

describe("selectedSlotHolderStore", () => {
  test("an absent key is no store; a wrong shape is a configuration error", () => {
    assert.equal(selectedSlotHolderStore({}), null);
    assert.equal(selectedSlotHolderStore(null), null);
    const store = { predecessors: async () => [] };
    assert.equal(selectedSlotHolderStore({ SLOT_HOLDER_STORE: store }), store);
    assert.throws(
      () => selectedSlotHolderStore({ SLOT_HOLDER_STORE: {} }),
      /Invalid native slot holder store/,
    );
  });
});
