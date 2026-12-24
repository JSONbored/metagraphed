// Call arguments too long for their row, over a real PostgreSQL (PGlite): the
// scan that finds them, and the producer's route (migration 0152).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { blake2b } from "@noble/hashes/blake2.js";
import { afterAll, beforeAll, beforeEach, describe, test } from "vitest";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { CHAIN_BLOBS_SYNC_PATH } from "../src/chain-blobs-receiver.ts";
import {
  CHAIN_BLOB_LIST_MORE,
  CHAIN_BLOB_MAX_BODY_BYTES,
  CHAIN_BLOB_MAX_RAW_BYTES,
  CHAIN_BLOB_SCAN_BLOCKS,
  CHAIN_BLOB_SCAN_MS,
  chainBlobReceiver,
  handleChainBlobsSync,
} from "../src/chain-blobs-sync.ts";
import {
  createPgChainBlobStore,
  selectedChainBlobStore,
  type ChainBlobStore,
} from "../src/chain-core-blobs.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { handleRequest } from "../workers/api.ts";
import dataApi from "../workers/data-api.ts";
import type { Row } from "./row-type.ts";

const SECRET = "chain-blobs-test-token";
const hashOf = (block: number) => `0x${block.toString(16).padStart(64, "0")}`;
const blobHash = (bytes: Uint8Array) =>
  `0x${Buffer.from(blake2b(bytes, { dkLen: 32 })).toString("hex")}`;
const CODE = new Uint8Array(70_000).fill(7);
const OTHER = new Uint8Array(66_000).map((_, i) => i % 251);
const cut = (bytes: Uint8Array) => ({
  elided_bytes: bytes.length,
  blake2_256: blobHash(bytes),
});
const arg = (value: unknown) => [{ name: "code", type: "Vec<u8>", value }];

let db: PGlite;
let store: ChainBlobStore;
let failing: RegExp | null = null;
const errors: unknown[] = [];

interface Tx {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}
const transaction = <R>(callback: (tx: Tx) => Promise<R>) =>
  db.transaction(async (tx) => {
    await tx.query("SET LOCAL search_path TO pg_catalog, chain, pg_temp");
    return callback({
      query: async <T>(text: string, values: unknown[] = []) => {
        if (failing?.test(text)) throw new Error("query refused");
        return (await tx.query<T>(toPositionalPlaceholders(text), values)).rows;
      },
    });
  });
const read: Tx = {
  query: (text, values) => transaction((tx) => tx.query(text, values)),
};

const env = (extra: Row = {}) =>
  ({
    ...createLocalArtifactEnv(),
    STATE_SNAPSHOT_SYNC_SECRET: SECRET,
    CHAIN_BLOB_STORE: store,
    CHAIN_BLOB_RECEIVER: chainBlobReceiver,
    ...extra,
  }) as unknown as Env;
const request = (method: string, body?: BodyInit, headers: Row = {}) =>
  new Request(`https://api.metagraph.sh${CHAIN_BLOBS_SYNC_PATH}`, {
    method,
    headers: { "x-state-snapshot-sync-token": SECRET, ...headers } as Record<
      string,
      string
    >,
    body,
  });
async function send(
  req: Request,
  environment: Env = env(),
  now?: () => number,
) {
  const response = await handleChainBlobsSync(req, environment, {
    onError: async (error) => errors.push(error),
    now,
  });
  return { status: response.status, body: (await response.json()) as Row };
}
const payload = (bytes: Uint8Array) => new Uint8Array(gzipSync(bytes));
const context = { waitUntil() {}, passThroughOnException() {} } as never;

/** Blocks [from, to], each with the arguments given for it, one a call. */
async function hold(from: number, to: number, args: Record<number, unknown[]>) {
  await db.query("SELECT chain.ensure_partitions('finney', $1, $2)", [
    from,
    to,
  ]);
  await db.query(
    `INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
       extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
     SELECT 'finney', g, decode(lpad(to_hex(g), 64, '0'), 'hex'), 101, 0, 0, 0, 0, now()
     FROM generate_series($1::integer, $2::integer) g`,
    [from, to],
  );
  for (const [block, list] of Object.entries(args))
    for (const [index, value] of list.entries())
      await db.query(
        `INSERT INTO chain.extrinsics (network_id, block_number, extrinsic_index, args)
         VALUES ('finney', $1, $2, $3::jsonb)`,
        [Number(block), index, JSON.stringify(value)],
      );
  await db.query(
    `INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
     VALUES ('finney', 'extrinsics', $1, $2) ON CONFLICT (network_id, family)
     DO UPDATE SET complete_from = least(coverage.complete_from, EXCLUDED.complete_from),
       complete_through = greatest(coverage.complete_through, EXCLUDED.complete_through)`,
    [from, to],
  );
}

beforeAll(async () => {
  db = new PGlite();
  for (const file of [
    "0057_chain_core.sql",
    "0058_chain_core_reads.sql",
    "0059_chain_core_block_time.sql",
    "0067_chain_core_block_headers.sql",
    "0152_chain_blobs.sql",
  ])
    await db.exec(
      readFileSync(
        new URL(`../migrations/postgres/${file}`, import.meta.url),
        "utf8",
      ),
    );
  store = createPgChainBlobStore({ read, transaction });
}, 120_000);
afterAll(() => db.close());
beforeEach(async () => {
  failing = null;
  errors.length = 0;
  await db.exec(`DELETE FROM chain.blobs; DELETE FROM chain.blob_uses; DELETE FROM chain.blob_scans;
    DELETE FROM chain.coverage; DELETE FROM chain.extrinsics; DELETE FROM chain.blocks;`);
});

describe("the scan", () => {
  test("finds each long argument at any depth, once, and names the first call", async () => {
    await hold(0, 9, {
      2: [
        arg("short"),
        arg({ call_module: "System", call_args: [{ value: [cut(CODE)] }] }),
      ],
      // Twice in one call, beside another; and again in a later block.
      5: [arg([cut(OTHER), { again: cut(OTHER) }, cut(CODE)])],
      // Names that only look like one.
      7: [
        arg('"elided_bytes"'),
        arg({ elided_bytes: "9", blake2_256: blobHash(CODE) }),
        arg({ elided_bytes: 9, blake2_256: "0x12" }),
        arg({ elided_bytes: 9 }),
      ],
    });
    assert.deepEqual(await store.scan(100), {
      scanned_through: 9,
      complete_through: 9,
    });
    const { rows } = await db.query(
      "SELECT block_number::integer AS block, extrinsic_index AS index, byte_length AS bytes FROM chain.blob_uses ORDER BY 1, 2, 3",
    );
    assert.deepEqual(rows, [
      { block: 2, index: 1, bytes: 70_000 },
      { block: 5, index: 0, bytes: 66_000 },
      { block: 5, index: 0, bytes: 70_000 },
    ]);
    assert.deepEqual(await store.missing(10), [
      {
        blake2_256: blobHash(CODE),
        byte_length: 70_000,
        block_number: 2,
        block_hash: hashOf(2),
        extrinsic_index: 1,
      },
      {
        blake2_256: blobHash(OTHER),
        byte_length: 66_000,
        block_number: 5,
        block_hash: hashOf(5),
        extrinsic_index: 0,
      },
    ]);
    assert.equal((await store.missing(1)).length, 1);
  });

  test("goes on from where it stopped as blocks land, and reads none twice", async () => {
    assert.deepEqual(await store.scan(5), {
      scanned_through: -1,
      complete_through: -1,
    });
    await hold(0, 9, { 3: [arg(cut(CODE))] });
    const through = async () => (await store.scan(4)).scanned_through;
    assert.deepEqual(
      [await through(), await through(), await through(), await through()],
      [3, 7, 9, 9],
    );
    assert.equal((await store.missing(10)).length, 1);
    // What it has passed is not read again.
    await db.query(
      "UPDATE chain.extrinsics SET args = $1::jsonb WHERE block_number = 3",
      [JSON.stringify(arg(cut(OTHER)))],
    );
    await hold(10, 12, { 11: [arg(cut(OTHER))] });
    assert.equal(await through(), 12);
    assert.deepEqual(
      (await store.missing(10)).map((row) => row.block_number),
      [3, 11],
    );
  });

  test("waits below a gap instead of counting it as read", async () => {
    await hold(0, 4, {});
    await store.scan(100);
    await db.exec(
      "UPDATE chain.coverage SET complete_from = 8, complete_through = 20",
    );
    assert.deepEqual(await store.scan(100), {
      scanned_through: 4,
      complete_through: 20,
    });
  });

  test("begins again where the core comes to hold blocks below the first read", async () => {
    // A hole at the head: the run is its last blocks alone, until it closes.
    await hold(8, 9, { 9: [arg(cut(OTHER))] });
    assert.equal((await store.scan(100)).scanned_through, 9);
    await hold(0, 7, { 3: [arg(cut(CODE))] });
    assert.equal((await store.scan(5)).scanned_through, 4);
    assert.equal((await store.scan(100)).scanned_through, 9);
    assert.deepEqual(
      (await store.missing(10)).map((row) => row.block_number),
      [3, 9],
    );
  });
});

describe("the route", () => {
  test("lists what is missing, takes it once, and then lists the rest", async () => {
    await hold(0, 5, { 2: [arg(cut(CODE))], 4: [arg(cut(OTHER))] });
    const listed = await send(request("GET"));
    assert.equal(listed.status, 200);
    assert.deepEqual(
      [
        listed.body.ok,
        listed.body.scanned_through,
        listed.body.complete_through,
      ],
      [true, 5, 5],
    );
    assert.equal(listed.body.missing.length, 2);
    assert.deepEqual((await send(request("POST", payload(CODE)))).body, {
      ok: true,
      written: 1,
    });
    assert.deepEqual((await send(request("POST", payload(CODE)))).body, {
      ok: true,
      written: 0,
      already_applied: true,
    });
    const { rows } = await db.query<{ bytes: Uint8Array }>(
      "SELECT bytes FROM chain.blobs",
    );
    assert.equal(rows.length, 1);
    assert.deepEqual(new Uint8Array(rows[0]!.bytes), CODE);
    assert.deepEqual(
      (await send(request("GET"))).body.missing.map((row: Row) => [
        row.blake2_256,
      ]),
      [[blobHash(OTHER)]],
    );
  });

  test("one request reads slice after slice until its time is up", async () => {
    const top = CHAIN_BLOB_SCAN_BLOCKS * 4;
    await hold(0, top, { [top]: [arg(cut(CODE))] });
    let clock = 0;
    const through = async () =>
      (await send(request("GET"), env(), () => (clock += 100))).body
        .scanned_through;
    // Read at 100, 200, 300 and 400 ms: the first slice, and three more before the end.
    assert.equal(CHAIN_BLOB_SCAN_MS, 400);
    assert.equal(await through(), CHAIN_BLOB_SCAN_BLOCKS * 4 - 1);
    assert.equal(await through(), top);
    // One that waits below a gap ends at once.
    await db.exec(
      "UPDATE chain.coverage SET complete_from = 9000, complete_through = 9999",
    );
    assert.equal(
      (await send(request("GET"), env(), () => 0)).body.scanned_through,
      top,
    );
  });

  test("lists more where the producer cannot use some", async () => {
    const asked: number[] = [];
    const counting = {
      ...store,
      missing: async (limit: number) => {
        asked.push(limit);
        return [];
      },
    };
    const get = (query: string) =>
      send(
        new Request(
          `https://api.metagraph.sh${CHAIN_BLOBS_SYNC_PATH}${query}`,
          { headers: { "x-state-snapshot-sync-token": SECRET } },
        ),
        env({ CHAIN_BLOB_STORE: counting }),
      );
    for (const query of ["", "?more=7", `?more=${CHAIN_BLOB_LIST_MORE}`])
      assert.equal((await get(query)).status, 200);
    assert.deepEqual(asked, [50, 57, 200]);
    for (const query of ["?more=-1", "?more=151", "?more=x"])
      assert.equal((await get(query)).status, 400);
  });

  test("refuses bytes no call names, that are not gzip, or too many", async () => {
    await hold(0, 5, { 2: [arg(cut(CODE))] });
    await store.scan(100);
    for (const [body, status, error] of [
      [payload(OTHER), 409, "no stored call names those bytes"],
      ["{}", 400, "body must be one argument's bytes, gzipped"],
      [
        payload(new Uint8Array(CHAIN_BLOB_MAX_RAW_BYTES + 1)),
        413,
        "the bytes exceed the limit",
      ],
    ] as const) {
      const answer = await send(request("POST", body));
      assert.deepEqual([answer.status, answer.body.error], [status, error]);
    }
    assert.equal(
      (await db.query("SELECT 1 FROM chain.blobs")).rows.length,
      0,
      "nothing was stored",
    );
  });

  test("an oversized or unreadable body is refused", async () => {
    for (const length of [String(CHAIN_BLOB_MAX_BODY_BYTES + 1), "x"])
      assert.equal(
        (await send(request("POST", "{}", { "content-length": length })))
          .status,
        413,
      );
    const long = request("POST", " ".repeat(CHAIN_BLOB_MAX_BODY_BYTES + 1));
    long.headers.delete("content-length");
    assert.equal((await send(long)).status, 413);
    const used = request("POST", "{}");
    await used.text();
    assert.equal((await send(used)).status, 400);
  });

  test("the token, the method and the bindings are all required", async () => {
    const bare = new Request(
      `https://api.metagraph.sh${CHAIN_BLOBS_SYNC_PATH}`,
    );
    assert.equal((await send(bare)).status, 401);
    assert.equal((await send(request("DELETE"))).status, 405);
    for (const [extra, message] of [
      [{ STATE_SNAPSHOT_SYNC_SECRET: undefined }, /not provisioned/],
      [{ CHAIN_BLOB_STORE: undefined }, /unavailable/],
      [{ CHAIN_BLOB_STORE: { scan: 1 } }, /misconfigured/],
      [{ CHAIN_BLOB_STORE: 1 }, /misconfigured/],
    ] as const) {
      const answer = await send(request("GET"), env(extra));
      assert.equal(answer.status, 503);
      assert.match(answer.body.error, message);
    }
    assert.equal(selectedChainBlobStore(null), null);
  });

  test("a failed query answers 503 and moves nothing on, whoever is told", async () => {
    await hold(0, 5, { 2: [arg(cut(CODE))] });
    failing = /UPDATE blob_scans/;
    assert.equal((await send(request("GET"))).status, 503);
    assert.equal(errors.length, 1);
    const silent = await handleChainBlobsSync(request("GET"), env());
    assert.equal(silent.status, 503);
    const rejecting = await handleChainBlobsSync(request("GET"), env(), {
      onError: async () => {
        throw new Error("the reporter failed too");
      },
    });
    assert.equal(rejecting.status, 503);
    failing = null;
    assert.equal((await store.missing(10)).length, 0);
    assert.equal((await send(request("GET"))).body.missing.length, 1);
  });

  test("is reached through the public worker and the data role", async () => {
    await hold(0, 5, { 2: [arg(cut(CODE))] });
    const DATA_API = {
      fetch: (req: Request) => dataApi.fetch(req, env() as never, context),
    };
    const ask = async (method: string, body?: BodyInit) => {
      const response = await handleRequest(
        request(method, body),
        env({ DATA_API }),
        context,
      );
      return (await response.json()) as Row;
    };
    assert.equal((await ask("GET")).missing.length, 1);
    assert.equal((await ask("POST", payload(CODE))).written, 1);
  });

  test("the data role reports a failure, and one with no receiver says so", async () => {
    failing = /FROM coverage/;
    const response = await dataApi.fetch(
      request("GET"),
      env() as never,
      context,
    );
    assert.equal(response.status, 503);
    for (const bound of [undefined, {}]) {
      const none = await dataApi.fetch(
        request("GET"),
        env({ CHAIN_BLOB_RECEIVER: bound }) as never,
        context,
      );
      assert.equal(none.status, 503);
      assert.match(((await none.json()) as Row).error, /not provisioned/);
    }
  });
});
