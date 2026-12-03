// The relation families' complete storage reads kept as validity ranges in
// the state schema (migration 0095), on PostgreSQL itself (PGlite).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test } from "vitest";
import {
  createPgRelationRanges,
  publicKeyHex,
  withRelationRanges,
} from "../src/pg-relation-ranges.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import {
  StateSnapshotSchema,
  type StateSnapshot,
} from "../schemas-src/state-snapshot.ts";

const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

const A = "5GsbTgfvgCH4xdqSkiPb7EaBBFLHjWH5vfEALhJaewSFpZX9";
const B = "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u";
const read = (block: number) => ({
  block_number: block,
  block_hash: `0x${"ab".repeat(32)}`,
  captured_at: 1_795_952_000_000 + block,
});
const identity = (name: string) => ({
  coldkey: A,
  name,
  url: "https://a.example",
  github_repo: "",
  image: "",
  discord: "a#1",
  description: "",
  additional: "",
});

describe("relation validity ranges", () => {
  let db: PGlite;
  const query =
    (target: { query: PGlite["query"] }) =>
    async <T>(text: string, values: unknown[] = []) =>
      (await target.query<T>(toPositionalPlaceholders(text), values)).rows;
  const database = () => ({
    transaction: <T>(
      callback: (tx: {
        query<R>(text: string, values?: unknown[]): Promise<R[]>;
      }) => Promise<T>,
    ) =>
      db.transaction((tx) =>
        callback({ query: query(tx as unknown as PGlite) }),
      ),
  });
  const observe = (snapshot: unknown) =>
    createPgRelationRanges(database()).observe(
      StateSnapshotSchema.parse(snapshot),
    );
  const rows = async (sql: string) => (await db.query(sql)).rows;

  beforeEach(async () => {
    db = new PGlite();
    for (const name of [
      "0057_chain_core.sql",
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0095_state_relations.sql",
    ])
      await db.exec(migration(name));
    await db.exec("SET search_path TO state");
  });

  test("an identity costs a row per change, not per read, and closes when it leaves the map", async () => {
    await observe({
      family: "identities",
      ...read(100),
      rows: [identity("a")],
    });
    await observe({
      family: "identities",
      ...read(200),
      rows: [identity("a")],
    });
    await observe({
      family: "identities",
      ...read(300),
      rows: [identity("b")],
    });
    await observe({
      family: "identities",
      ...read(400),
      rows: [{ ...identity("b"), coldkey: B }],
    });
    assert.deepEqual(
      await rows(
        "SELECT encode(coldkey, 'hex') AS coldkey, valid_from::int, valid_to::int, name FROM identities ORDER BY 1, 2",
      ),
      [
        {
          coldkey: publicKeyHex(B),
          valid_from: 400,
          valid_to: null,
          name: "b",
        },
        { coldkey: publicKeyHex(A), valid_from: 100, valid_to: 300, name: "a" },
        { coldkey: publicKeyHex(A), valid_from: 300, valid_to: 400, name: "b" },
      ].sort((x, y) =>
        x.coldkey === y.coldkey
          ? x.valid_from - y.valid_from
          : x.coldkey < y.coldkey
            ? -1
            : 1,
      ),
    );
    assert.deepEqual(
      await rows("SELECT family, block_number::int FROM observations"),
      [{ family: "identities", block_number: 400 }],
    );
  });

  test("a NUL in any identity field is removed, never the batch's failure", async () => {
    // As finney held on 2026-12-03: a discord opening with a NUL, beside an
    // image URL. Here every field carries one, and another identity rides
    // the same batch.
    const hostile = {
      coldkey: A,
      name: "n\u0000ame",
      url: "https://a.example/\u0000",
      github_repo: "\u0000org/repo",
      image: "https://a.example/brand/profile.png\u0000",
      discord: "\u0000handle",
      description: "de\u0000scr\u0000iption",
      additional: "\u0000",
    };
    const plain = { ...identity("b"), coldkey: B };
    await observe({
      family: "identities",
      ...read(100),
      rows: [hostile, plain],
    });
    assert.deepEqual(
      await rows(
        "SELECT encode(coldkey, 'hex') AS coldkey, name, url, github_repo, image, discord, description, additional " +
          `FROM identities WHERE valid_to IS NULL AND coldkey = decode('${publicKeyHex(A)}', 'hex')`,
      ),
      [
        {
          coldkey: publicKeyHex(A),
          name: "name",
          url: "https://a.example/",
          github_repo: "org/repo",
          image: "https://a.example/brand/profile.png",
          discord: "handle",
          description: "description",
          additional: "",
        },
      ],
    );
    assert.deepEqual(
      await rows(
        `SELECT name FROM identities WHERE valid_to IS NULL AND coldkey = decode('${publicKeyHex(B)}', 'hex')`,
      ),
      [{ name: "b" }],
    );
    // The same NULs on the next read are no change.
    await observe({
      family: "identities",
      ...read(200),
      rows: [hostile, plain],
    });
    assert.deepEqual(
      await rows(
        "SELECT valid_from::int, valid_to::int FROM identities ORDER BY coldkey, valid_from",
      ),
      [
        { valid_from: 100, valid_to: null },
        { valid_from: 100, valid_to: null },
      ],
    );
  });

  test("a read the family has already passed changes nothing", async () => {
    await observe({
      family: "identities",
      ...read(300),
      rows: [identity("b")],
    });
    assert.deepEqual(
      await observe({
        family: "identities",
        ...read(200),
        rows: [identity("a")],
      }),
      {},
    );
    assert.deepEqual(
      await observe({
        family: "identities",
        ...read(300),
        rows: [identity("a")],
      }),
      {},
    );
    assert.deepEqual(await rows("SELECT name FROM identities"), [
      { name: "b" },
    ]);
  });

  test("proxies, coldkey swaps and EVM associations land in their own tables", async () => {
    await observe({
      family: "proxies",
      ...read(100),
      rows: [
        {
          delegator: A,
          delegate: B,
          proxy_type: "Staking",
          delay: 0,
          deposit: "18446744073709551615",
        },
        {
          delegator: A,
          delegate: B,
          proxy_type: "Any",
          delay: 5,
          deposit: "18446744073709551615",
        },
      ],
    });
    await observe({
      family: "proxies",
      ...read(200),
      rows: [
        {
          delegator: A,
          delegate: B,
          proxy_type: "Any",
          delay: 5,
          deposit: "18446744073709551615",
        },
      ],
    });
    assert.deepEqual(
      await rows(
        "SELECT proxy_type, delay::int, valid_from::int, valid_to::int, deposit::text FROM proxies ORDER BY 1",
      ),
      [
        {
          proxy_type: "Any",
          delay: 5,
          valid_from: 100,
          valid_to: null,
          deposit: "18446744073709551615",
        },
        {
          proxy_type: "Staking",
          delay: 0,
          valid_from: 100,
          valid_to: 200,
          deposit: "18446744073709551615",
        },
      ],
    );
    const swaps = (block: number, executeAt: number) => ({
      family: "coldkey-swaps",
      ...read(block),
      policy: { announcement_delay: 7200, reannouncement_delay: 36000 },
      announcements: [
        {
          coldkey: A,
          new_coldkey: B,
          announcement_hash: `0x${"cd".repeat(32)}`,
          execute_at: executeAt,
          disputed: true,
          disputed_at: 0,
          policy_snapshot: null,
        },
      ],
      successors: [
        { key: A, kind: "coldkey", netuid: null, successor: B, root: null },
        { key: B, kind: "hotkey", netuid: 7, successor: null, root: A },
      ],
    });
    const outcome = await observe(swaps(100, 9_620_000));
    assert.deepEqual(outcome, {
      "state.coldkey_swap_announcements": 1,
      "state.coldkey_swap_policy": 1,
      "state.coldkey_successors": 1,
      "state.hotkey_successors": 1,
    });
    assert.deepEqual(await observe(swaps(200, 9_620_000)), {
      "state.coldkey_swap_announcements": 0,
      "state.coldkey_swap_policy": 0,
      "state.coldkey_successors": 0,
      "state.hotkey_successors": 0,
    });
    await observe(swaps(300, 9_630_000));
    assert.deepEqual(
      await rows(
        "SELECT execute_at::int, disputed_at::int, encode(announcement_hash, 'hex') AS hash, valid_from::int, valid_to::int FROM coldkey_swap_announcements ORDER BY valid_from",
      ),
      [
        {
          execute_at: 9_620_000,
          disputed_at: 0,
          hash: "cd".repeat(32),
          valid_from: 100,
          valid_to: 300,
        },
        {
          execute_at: 9_630_000,
          disputed_at: 0,
          hash: "cd".repeat(32),
          valid_from: 300,
          valid_to: null,
        },
      ],
    );
    assert.deepEqual(
      await rows(
        "SELECT netuid, encode(root, 'hex') AS root, successor FROM hotkey_successors",
      ),
      [{ netuid: 7, root: publicKeyHex(A), successor: null }],
    );
    await observe({
      family: "evm-associations",
      ...read(100),
      rows: [
        {
          netuid: 5,
          uid: 3,
          evm_key: `0x${"ab".repeat(20)}`,
          associated_block: 99,
          hotkey: B,
        },
      ],
    });
    assert.deepEqual(
      await rows(
        "SELECT netuid, uid, encode(evm_key, 'hex') AS evm_key, associated_block::int, encode(hotkey, 'hex') AS hotkey FROM evm_associations",
      ),
      [
        {
          netuid: 5,
          uid: 3,
          evm_key: "ab".repeat(20),
          associated_block: 99,
          hotkey: publicKeyHex(B),
        },
      ],
    );
  });

  test("a storage item's entries are ranges told changed by their digest", async () => {
    const entry = (suffix: string, digest: string, value: unknown) => ({
      key_suffix: `0x${suffix}`,
      key: [A],
      value,
      digest: `0x${digest.repeat(64)}`,
    });
    const storage = (block: number, entries: unknown[]) =>
      observe({
        family: "storage",
        ...read(block),
        pallet: "Proxy",
        item: "Announcements",
        entries,
      });
    assert.deepEqual(
      await storage(100, [
        entry("aa", "1", { a: 1 }),
        entry("bb", "2", { b: 2 }),
      ]),
      { "state.storage_entries": 2 },
    );
    assert.deepEqual(
      await storage(200, [
        entry("aa", "1", { a: 1 }),
        entry("bb", "3", { b: 3 }),
      ]),
      { "state.storage_entries": 2 },
    );
    assert.deepEqual(await storage(300, [entry("aa", "1", { a: 1 })]), {
      "state.storage_entries": 1,
    });
    assert.deepEqual(
      await storage(250, []),
      {},
      "a block already passed changes nothing",
    );
    assert.deepEqual(
      await rows(
        "SELECT encode(key_suffix, 'hex') AS k, valid_from::int, valid_to::int, value FROM storage_entries ORDER BY 1, 2",
      ),
      [
        { k: "aa", valid_from: 100, valid_to: null, value: { a: 1 } },
        { k: "bb", valid_from: 100, valid_to: 200, value: { b: 2 } },
        { k: "bb", valid_from: 200, valid_to: 300, value: { b: 3 } },
      ],
    );
    assert.deepEqual(
      await rows(
        "SELECT pallet, item, block_number::int, entries FROM storage_observations",
      ),
      [
        {
          pallet: "Proxy",
          item: "Announcements",
          block_number: 300,
          entries: 1,
        },
      ],
    );
    await assert.rejects(
      storage(400, [entry("aa", "1", 1), entry("aa", "2", 2)]),
      /repeats a key/,
    );
    // A chunked pass answers for its own key range only.
    const chunk = (
      block: number,
      from: string | null,
      to: string | null,
      entries: unknown[],
    ) =>
      observe({
        family: "storage",
        ...read(block),
        pallet: "Proxy",
        item: "Announcements",
        range: { from: from && `0x${from}`, to: to && `0x${to}` },
        entries,
      });
    await chunk(500, null, "b0", [entry("aa", "1", { a: 1 })]);
    await chunk(500, "b0", null, [entry("cc", "4", { c: 4 })]);
    assert.deepEqual(
      await rows(
        "SELECT encode(key_suffix, 'hex') AS k, valid_from::int FROM storage_entries WHERE valid_to IS NULL ORDER BY 1",
      ),
      [
        { k: "aa", valid_from: 100 },
        { k: "cc", valid_from: 500 },
      ],
    );
    await assert.rejects(
      chunk(600, "b0", null, [entry("aa", "1", 1)]),
      /outside its range/,
    );
    assert.deepEqual(await rows("SELECT entries FROM storage_observations"), [
      { entries: 2 },
    ]);
  });

  test("a NUL in a storage entry's decoded key or value is removed, never the batch's failure", async () => {
    assert.deepEqual(
      await observe({
        family: "storage",
        ...read(100),
        pallet: "SubtensorModule",
        item: "IdentitiesV2",
        entries: [
          {
            key_suffix: "0xaa",
            key: [`${A}\u0000`],
            value: { discord: "\u0000handle", list: ["x\u0000"] },
            digest: `0x${"1".repeat(64)}`,
          },
          {
            key_suffix: "0xbb",
            key: [B],
            value: { discord: "plain" },
            digest: `0x${"2".repeat(64)}`,
          },
        ],
      }),
      { "state.storage_entries": 2 },
    );
    assert.deepEqual(
      await rows(
        "SELECT encode(key_suffix, 'hex') AS k, key, value FROM storage_entries ORDER BY 1",
      ),
      [
        {
          k: "aa",
          key: [A],
          value: { discord: "handle", list: ["x"] },
        },
        { k: "bb", key: [B], value: { discord: "plain" } },
      ],
    );
  });

  test("the snapshot store keeps the app tables and the ranges both, the app first", async () => {
    const order: string[] = [];
    const store = withRelationRanges(
      {
        async replace(snapshot: StateSnapshot) {
          order.push(`app:${snapshot.family}`);
          return {
            family: snapshot.family,
            block_number: snapshot.block_number,
            rows: { proxies: 1 },
          };
        },
      },
      {
        async observe(snapshot) {
          order.push(`ranges:${snapshot.family}`);
          return { "state.proxies": 1 };
        },
      },
    );
    const receipt = await store.replace(
      StateSnapshotSchema.parse({
        family: "proxies",
        ...read(100),
        rows: [
          {
            delegator: A,
            delegate: B,
            proxy_type: "Any",
            delay: 0,
            deposit: "1",
          },
        ],
      }),
    );
    assert.deepEqual(receipt.rows, { proxies: 1, "state.proxies": 1 });
    await store.replace(
      StateSnapshotSchema.parse({
        family: "swap",
        ...read(100),
        rows: [
          { netuid: 1, tao_reservoir: "1", alpha_reservoir: "1", fee_rate: 1 },
        ],
      }),
    );
    assert.deepEqual(order, ["app:proxies", "ranges:proxies", "app:swap"]);
  });
});
