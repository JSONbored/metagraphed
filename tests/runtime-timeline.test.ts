// The upgrade timeline end to end over a real PostgreSQL (PGlite): the
// producer's sync route, the stored comparison, and the REST, GraphQL and MCP
// reads (migration 0149).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, test, vi } from "vitest";
import {
  RuntimeVersionArtifactSchema,
  RuntimeVersionsArtifactSchema,
} from "../schemas-src/routes/runtime-versions.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import {
  createPgRuntimeMetadataStore,
  selectedRuntimeMetadataStore,
  type RuntimeMetadataStore,
} from "../src/chain-core-runtime-metadata.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { RUNTIME_COMPARISON_VERSION } from "../src/runtime-metadata.ts";
import {
  compareStoredRuntimes,
  handleRuntimeMetadataSync,
  RUNTIME_METADATA_MAX_BODY_BYTES,
  runtimeMetadataReceiver,
} from "../src/runtime-metadata-sync.ts";
import { RUNTIME_METADATA_SYNC_PATH } from "../src/runtime-metadata-receiver.ts";
import {
  loadRuntimeTimeline,
  loadRuntimeVersion,
} from "../src/runtime-timeline.ts";
import { handleRequest } from "../workers/api.ts";
import dataApi from "../workers/data-api.ts";
import { encodeRuntime } from "./helpers/runtime-metadata-fixture.ts";
import type { Row } from "./row-type.ts";

const SECRET = "runtime-metadata-test-token";
const GENESIS_MS = Date.UTC(2023, 2, 20);
// 101 to 103 have reviewed notes; 9001 is a version nobody has reviewed yet.
const UPGRADES = [
  [0, 101],
  [20, 102],
  [40, 103],
  [50, 9001],
] as const;
const hashOf = (block: number) => `0x${block.toString(16).padStart(64, "0")}`;

let db: PGlite;
let store: RuntimeMetadataStore;
let failing: RegExp | null = null;
let reads = 0;

interface Tx {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

const read = {
  query: async <T>(text: string, values: unknown[] = []) => {
    reads += 1;
    if (failing?.test(text)) throw new Error("read refused");
    return db.transaction(async (tx) => {
      await tx.query("SET LOCAL search_path TO pg_catalog, chain, pg_temp");
      return (await tx.query<T>(toPositionalPlaceholders(text), values)).rows;
    });
  },
};
const database = {
  read,
  transaction: <R>(callback: (tx: Tx) => Promise<R>) =>
    db.transaction(async (tx) => {
      await tx.query("SET LOCAL search_path TO pg_catalog, chain, pg_temp");
      return callback({
        query: async <T>(text: string, values: unknown[] = []) =>
          (await tx.query<T>(toPositionalPlaceholders(text), values)).rows,
      });
    }),
};
const env = (extra: Row = {}) =>
  ({
    ...createLocalArtifactEnv(),
    STATE_SNAPSHOT_SYNC_SECRET: SECRET,
    RUNTIME_METADATA_STORE: store,
    RUNTIME_METADATA_RECEIVER: runtimeMetadataReceiver,
    NATIVE_CHAIN_READ_STORE: { tables: [], store: read },
    ...extra,
  }) as unknown as Env;

/** One runtime: a Tempo storage item, and one call for each name. */
function runtime(spec: number, calls: string[]) {
  return encodeRuntime({
    spec,
    types: [
      { def: { primitive: 4 } },
      {
        path: ["pallet_subtensor", "pallet", "Call"],
        def: { variant: calls.map((name, i) => [name, i, [["netuid", 0]]]) },
      },
    ],
    pallets: [
      {
        name: "SubtensorModule",
        index: 7,
        calls: 1,
        storage: [{ name: "Tempo", value: 0 }],
      },
    ],
  });
}
const RUNTIMES: Record<number, Uint8Array> = {
  101: runtime(101, ["add_stake"]),
  102: runtime(102, ["add_stake", "remove_stake"]),
  103: runtime(103, ["add_stake", "remove_stake"]),
  9001: runtime(9001, ["remove_stake"]),
};

function payload(spec: number, change: Row = {}) {
  const [block] = UPGRADES.find(([, version]) => version === spec)!;
  const raw = RUNTIMES[spec];
  return {
    spec_version: spec,
    block_number: block,
    block_hash: hashOf(block),
    metadata_sha256: createHash("sha256").update(raw).digest("hex"),
    metadata_gzip: gzipSync(raw).toString("base64"),
    ...change,
  };
}
const request = (method: string, body?: unknown, headers: Row = {}) =>
  new Request(`https://api.metagraph.sh${RUNTIME_METADATA_SYNC_PATH}`, {
    method,
    headers: { "x-state-snapshot-sync-token": SECRET, ...headers } as Record<
      string,
      string
    >,
    body:
      body === undefined || typeof body === "string"
        ? body
        : JSON.stringify(body),
  });
const errors: unknown[] = [];
async function send(req: Request, environment: Env = env()) {
  const response = await handleRuntimeMetadataSync(req, environment, {
    onError: async (error) => errors.push(error),
  });
  return { status: response.status, body: (await response.json()) as Row };
}
const post = (spec: number, change?: Row) =>
  send(request("POST", payload(spec, change)));

beforeAll(async () => {
  db = new PGlite();
  for (const file of [
    "0057_chain_core.sql",
    "0058_chain_core_reads.sql",
    "0059_chain_core_block_time.sql",
    "0067_chain_core_block_headers.sql",
    "0149_chain_runtime_metadata.sql",
  ])
    await db.exec(
      readFileSync(
        new URL(`../migrations/postgres/${file}`, import.meta.url),
        "utf8",
      ),
    );
  const spec = [...UPGRADES]
    .reverse()
    .map(([block, version]) => `WHEN g >= ${block} THEN ${version}`)
    .join(" ");
  await db.exec(`
    SELECT chain.ensure_partitions('finney', 0, 60);
    INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
    VALUES (decode(lpad('a1', 64, '0'), 'hex'), '5AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'finney', 0);
    INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
      produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
    SELECT 'finney', g, decode(lpad(to_hex(g), 64, '0'), 'hex'), CASE ${spec} END,
      to_timestamp((${GENESIS_MS} + g * 12000) / 1000.0), 1, 0, 0, 0, now()
    FROM generate_series(0, 59) g;
    INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
    VALUES ('finney', 'blocks', 0, 59);`);
  store = createPgRuntimeMetadataStore(database);
}, 120_000);
afterAll(() => db.close());
beforeEach(async () => {
  failing = null;
  errors.length = 0;
  await db.exec(
    "DELETE FROM chain.runtime_metadata; DELETE FROM chain.runtime_releases;",
  );
});

describe("the sync route", () => {
  test("GET names every version still missing, oldest first, with its block", async () => {
    const all = await send(request("GET"));
    assert.equal(all.status, 200);
    assert.deepEqual(all.body, {
      ok: true,
      total: 4,
      stored: 0,
      missing: UPGRADES.map(([block, spec]) => ({
        spec_version: spec,
        block_number: block,
        block_hash: hashOf(block),
      })),
    });
    await post(102);
    const rest = await send(request("GET"));
    assert.equal(rest.body.stored, 1);
    assert.deepEqual(
      rest.body.missing.map((m: Row) => m.spec_version),
      [101, 103, 9001],
    );
  });

  test("POST stores the bytes once; the same again changes nothing", async () => {
    assert.deepEqual(await post(101), {
      status: 200,
      body: { ok: true, written: 1 },
    });
    assert.deepEqual(await post(101), {
      status: 200,
      body: { ok: true, written: 0, already_applied: true },
    });
    const [row] = await store.stored();
    assert.equal(row.metadata_sha256, payload(101).metadata_sha256);
    assert.equal(row.metadata_bytes, RUNTIMES[101].length);
    assert.equal((await store.gzip(0))?.length, gzipSync(RUNTIMES[101]).length);
    assert.equal(await store.gzip(7), null);
  });

  test("other bytes for a stored block are refused, and the first are kept", async () => {
    await post(101);
    const other = runtime(101, ["add_stake", "changed"]);
    const refused = await post(101, {
      metadata_sha256: createHash("sha256").update(other).digest("hex"),
      metadata_gzip: gzipSync(other).toString("base64"),
    });
    assert.equal(refused.status, 409);
    assert.equal(
      (await store.stored())[0].metadata_sha256,
      payload(101).metadata_sha256,
    );
  });

  test("a version, block or hash off the timeline is refused", async () => {
    for (const change of [
      { block_number: 21, block_hash: hashOf(21) },
      { block_hash: hashOf(99) },
    ])
      assert.equal((await post(102, change)).status, 409);
    assert.deepEqual(await store.stored(), []);
  });

  test("malformed bodies are refused with the reason", async () => {
    const wrong = RUNTIMES[103];
    const cases: [unknown, number, RegExp][] = [
      ["{", 400, /must be JSON/],
      [{ spec_version: 101 }, 400, /one runtime/],
      [{ ...payload(101), extra: 1 }, 400, /one runtime/],
      [payload(101, { metadata_gzip: "AAAA" }), 400, /must be gzip/],
      [
        payload(101, { metadata_sha256: "0".repeat(64) }),
        400,
        /does not match/,
      ],
      [
        payload(101, {
          metadata_sha256: createHash("sha256").update(wrong).digest("hex"),
          metadata_gzip: gzipSync(wrong).toString("base64"),
        }),
        400,
        /names spec version 103/,
      ],
      [
        payload(101, {
          metadata_sha256: createHash("sha256").update("nope").digest("hex"),
          metadata_gzip: gzipSync("nope").toString("base64"),
        }),
        400,
        /was refused: not runtime metadata/,
      ],
      [
        payload(101, {
          metadata_gzip: gzipSync(Buffer.alloc(8_000_001)).toString("base64"),
        }),
        413,
        /byte limit/,
      ],
    ];
    for (const [body, status, message] of cases) {
      const answer = await send(request("POST", body));
      assert.equal(answer.status, status, String(message));
      assert.match(answer.body.error, message);
    }
  });

  test("an oversized or unreadable body is refused", async () => {
    const declared = await send(
      request("POST", "{}", { "content-length": "4000001" }),
    );
    assert.equal(declared.status, 413);
    assert.equal(
      (await send(request("POST", "{}", { "content-length": "x" }))).status,
      413,
    );
    const long = request(
      "POST",
      " ".repeat(RUNTIME_METADATA_MAX_BODY_BYTES + 1),
    );
    long.headers.delete("content-length");
    assert.equal((await send(long)).status, 413);
    const used = request("POST", "{}");
    await used.text();
    assert.equal((await send(used)).status, 400);
  });

  test("the token, the method and the bindings are all required", async () => {
    const bare = new Request(
      `https://api.metagraph.sh${RUNTIME_METADATA_SYNC_PATH}`,
    );
    assert.equal((await send(bare)).status, 401);
    assert.equal((await send(request("DELETE"))).status, 405);
    for (const [extra, message] of [
      [{ STATE_SNAPSHOT_SYNC_SECRET: undefined }, /not provisioned/],
      [{ RUNTIME_METADATA_STORE: undefined }, /unavailable/],
      [{ RUNTIME_METADATA_STORE: { stored: 1 } }, /misconfigured/],
      [{ RUNTIME_METADATA_STORE: 1 }, /misconfigured/],
      [{ NATIVE_CHAIN_READ_STORE: undefined }, /timeline is unavailable/],
    ] as const) {
      const answer = await send(request("GET"), env(extra));
      assert.equal(answer.status, 503);
      assert.match(answer.body.error, message);
    }
    assert.equal(selectedRuntimeMetadataStore(null), null);
  });

  test("a failed read answers 503 and is reported, with or without a reporter", async () => {
    failing = /string_to_array/;
    assert.equal((await send(request("GET"))).status, 503);
    assert.equal(errors.length, 1);
    const silent = await handleRuntimeMetadataSync(request("GET"), env());
    assert.equal(silent.status, 503);
    const rejecting = await handleRuntimeMetadataSync(request("GET"), env(), {
      onError: async () => {
        throw new Error("the reporter failed too");
      },
    });
    assert.equal(rejecting.status, 503);
  });

  test("reached through the public worker and the data role", async () => {
    const through = await handleRequest(
      request("GET"),
      env({
        DATA_API: {
          fetch: (req: Request) =>
            dataApi.fetch(
              req,
              env() as never,
              {
                waitUntil() {},
                passThroughOnException() {},
              } as never,
            ),
        },
      }),
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    assert.equal(through.status, 200);
    assert.equal(((await through.json()) as Row).total, 4);
    const written = await handleRequest(
      request("POST", payload(101)),
      env({
        DATA_API: {
          fetch: (req: Request) =>
            dataApi.fetch(
              req,
              env() as never,
              {
                waitUntil() {},
                passThroughOnException() {},
              } as never,
            ),
        },
      }),
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    assert.equal(((await written.json()) as Row).written, 1);
  });

  test("the data role reports a failure it caught", async () => {
    failing = /string_to_array/;
    const response = await dataApi.fetch(
      request("GET"),
      env() as never,
      {
        waitUntil() {},
        passThroughOnException() {},
      } as never,
    );
    assert.equal(response.status, 503);
    // A process that binds no receiver has nowhere to put one.
    for (const bound of [undefined, {}]) {
      const none = await dataApi.fetch(
        request("GET"),
        env({ RUNTIME_METADATA_RECEIVER: bound }) as never,
        { waitUntil() {}, passThroughOnException() {} } as never,
      );
      assert.equal(none.status, 503);
      assert.match(((await none.json()) as Row).error, /not provisioned/);
    }
  });
});

describe("comparisons", () => {
  test("each version is compared with the one before it as soon as both are stored", async () => {
    await post(101);
    await post(102);
    const rows = await store.stored();
    assert.equal(rows[0].compared_block, null);
    assert.equal(rows[1].compared_block, 0);
    assert.equal(rows[1].comparison_version, RUNTIME_COMPARISON_VERSION);
    assert.deepEqual(rows[1].summary, {
      counts: { added: 1, removed: 0, changed: 0 },
      pallets: ["SubtensorModule"],
    });
  });

  test("out of order: the neighbour's arrival makes the comparison", async () => {
    await post(103);
    await post(101);
    assert.ok((await store.stored()).every((r) => r.compared_block === null));
    await post(102);
    assert.deepEqual(
      (await store.stored()).map((r) => r.compared_block),
      [null, 0, 20],
    );
  });

  test("one made by another comparison version is made again", async () => {
    await post(101);
    await post(102);
    await db.exec(
      "UPDATE chain.runtime_metadata SET comparison_version = 0, changes = '[]', summary = '{}' WHERE block_number = 20",
    );
    await send(request("GET"));
    const row = (await store.stored())[1];
    assert.equal(row.comparison_version, RUNTIME_COMPARISON_VERSION);
    assert.equal(row.summary?.counts.added, 1);
  });

  test("a request makes a bounded number, and later ones finish the rest", async () => {
    for (const spec of [101, 102, 103, 9001]) await post(spec);
    await db.exec(
      "UPDATE chain.runtime_metadata SET comparison_version = 0 WHERE comparison_version IS NOT NULL",
    );
    const upgrades = UPGRADES.map(([block_number, spec_version]) => ({
      spec_version,
      block_number,
      block_hash: hashOf(block_number),
    }));
    assert.equal(await compareStoredRuntimes(store, upgrades, 2), 2);
    assert.equal(await compareStoredRuntimes(store, upgrades), 1);
    assert.equal(await compareStoredRuntimes(store, upgrades), 0);
  });

  test("a comparison that fails is reported and does not lose the bytes", async () => {
    await post(101);
    const broken = { ...store, gzip: async () => null };
    const answer = await send(
      request("POST", payload(102)),
      env({ RUNTIME_METADATA_STORE: broken }),
    );
    assert.deepEqual(answer, { status: 200, body: { ok: true, written: 1 } });
    assert.match(String(errors[0]), /block 0 is gone/);
    assert.equal((await store.stored()).length, 2);
  });
});

describe("the timeline", () => {
  test("before any metadata arrives, every version is there and pending", async () => {
    const timeline = await loadRuntimeTimeline(env());
    assert.equal(timeline.coverage_complete, true);
    assert.deepEqual(
      timeline.transitions.map((t) => [
        t.spec_version,
        t.ended_block,
        t.notes_status,
        t.comparison_status,
        t.change_counts,
        t.changed_pallets,
      ]),
      [
        [101, 20, "reviewed", "first", null, null],
        [102, 40, "reviewed", "pending", null, null],
        [103, 50, "reviewed", "pending", null, null],
        [9001, null, "pending", "pending", null, null],
      ],
    );
    assert.equal(
      timeline.transitions[0].ended_at,
      new Date(GENESIS_MS + 20 * 12_000).toISOString(),
    );
    assert.match(timeline.transitions[1].headline ?? "", /block length/);
    assert.equal(timeline.transitions[3].headline, null);
    assert.equal(timeline.transitions[3].release_tag, null);
    RuntimeVersionsArtifactSchema.parse(timeline);
  });

  test("a comparison and a release show as soon as they are stored", async () => {
    for (const spec of [103, 9001]) await post(spec);
    const release = {
      tag: "v9001",
      spec_version: 9001,
      name: null,
      url: "https://github.com/RaoFoundation/subtensor/releases/tag/v9001",
      published_at: "2026-12-30T00:00:00Z",
      prerelease: true,
    };
    // One for a reviewed version too: the reviewed list is the answer there.
    const stray = { ...release, tag: "v101", spec_version: 101 };
    assert.equal(await store.recordReleases([release, stray]), 2);
    assert.equal(await store.recordReleases([release, stray]), 0);
    assert.equal(
      await store.recordReleases([{ ...release, prerelease: false }]),
      1,
    );
    const { transitions } = await loadRuntimeTimeline(env());
    const last = transitions[3];
    assert.equal(last.release_tag, "v9001");
    assert.equal(last.comparison_status, "compared");
    assert.deepEqual(last.change_counts, { added: 0, removed: 1, changed: 1 });
    assert.deepEqual(last.changed_pallets, ["SubtensorModule"]);
    assert.equal(transitions[0].release_tag, null);

    const { version } = await loadRuntimeVersion(env(), 9001);
    assert.equal(version?.is_current, true);
    assert.equal(version?.active_blocks, null);
    assert.equal(version?.notes_status, "pending");
    assert.deepEqual(version?.releases, [
      {
        tag: "v9001",
        name: null,
        url: release.url,
        published_at: "2026-12-30T00:00:00.000Z",
        prerelease: false,
      },
    ]);
    assert.deepEqual(version?.comparison.changes, [
      {
        kind: "call",
        change: "removed",
        pallet: "SubtensorModule",
        name: "add_stake",
        before: "index 0 (netuid: u16)",
        after: null,
      },
      {
        kind: "call",
        change: "changed",
        pallet: "SubtensorModule",
        name: "remove_stake",
        before: "index 1 (netuid: u16)",
        after: "index 0 (netuid: u16)",
      },
    ]);
    assert.equal(version?.metadata?.bytes, RUNTIMES[9001].length);
  });

  test("metadata of a block the chain replaced is not used, and is asked for again", async () => {
    for (const spec of [101, 102]) await post(spec);
    await db.exec(
      "UPDATE chain.runtime_metadata SET block_hash = decode(repeat('ff', 32), 'hex') WHERE block_number = 20",
    );
    const { version } = await loadRuntimeVersion(env(), 102);
    assert.equal(version?.comparison.status, "pending");
    assert.equal(version?.comparison.changes, null);
    assert.equal(version?.metadata, null);
    const { body } = await send(request("GET"));
    assert.ok(body.missing.some((m: Row) => m.spec_version === 102));
    assert.equal((await post(102)).body.written, 1);
  });

  test("one reviewed version in full", async () => {
    for (const spec of [101, 102, 103]) await post(spec);
    const artifact = await loadRuntimeVersion(env(), 102);
    RuntimeVersionArtifactSchema.parse(artifact);
    const { version } = artifact;
    assert.equal(version?.block_hash, hashOf(20));
    assert.equal(version?.active_blocks, 20);
    assert.equal(version?.previous_spec_version, 101);
    assert.equal(version?.next_spec_version, 103);
    assert.equal(version?.is_current, false);
    assert.equal(version?.commit?.on_main, true);
    assert.equal(version?.comparison.compared_with, 101);
    // 102 to 103 changed nothing, which is a finding, not a gap.
    const same = (await loadRuntimeVersion(env(), 103)).version;
    assert.equal(same?.comparison.status, "compared");
    assert.deepEqual(same?.comparison.changes, []);
    const first = (await loadRuntimeVersion(env(), 101)).version;
    assert.equal(first?.comparison.status, "first");
    assert.equal(first?.previous_spec_version, null);
    assert.equal(first?.observed_at, null);
  });

  test("a version that never ran, or no timeline to ask, is null", async () => {
    assert.equal((await loadRuntimeVersion(env(), 104)).version, null);
    const unbound = env({ NATIVE_CHAIN_READ_STORE: undefined });
    assert.equal((await loadRuntimeVersion(unbound, 101)).version, null);
    assert.deepEqual((await loadRuntimeTimeline(unbound)).transitions, []);
  });

  test("a failed store read leaves the timeline whole and pending", async () => {
    for (const spec of [101, 102]) await post(spec);
    failing = /runtime_metadata|runtime_releases|string_to_array/;
    const timeline = await loadRuntimeTimeline(env());
    assert.equal(timeline.transitions.length, 4);
    assert.equal(timeline.transitions[1].comparison_status, "pending");
    const { version } = await loadRuntimeVersion(env(), 102);
    assert.equal(version?.block_hash, null);
    assert.equal(version?.comparison.status, "pending");
    assert.ok((version?.notes.length ?? 0) > 0);
  });

  test("a comparison whose rows cannot be read is null, never empty", async () => {
    for (const spec of [101, 102]) await post(spec);
    failing = /^SELECT changes/;
    const { version } = await loadRuntimeVersion(env(), 102);
    assert.equal(version?.comparison.status, "compared");
    assert.equal(version?.comparison.changes, null);
  });

  test("reviewed statuses tell the three findings apart", async () => {
    const { describeTransitions } = await import("../src/runtime-timeline.ts");
    const at = (spec_version: number, block_number: number) => ({
      spec_version,
      block_number,
      observed_at: null,
    });
    const rows = describeTransitions([at(106, 1), at(277, 2), at(602, 3)], {
      stored: [],
      releases: [],
    });
    assert.deepEqual(
      rows.map((row) => [row.notes_status, row.release_tag]),
      [
        ["not_found", null],
        ["not_described", "v3.1.4"],
        ["reviewed", "v602"],
      ],
    );
  });
});

describe("the three surfaces", () => {
  const ctx = { waitUntil() {}, passThroughOnException() {} } as never;

  beforeEach(async () => {
    for (const spec of [101, 102]) await post(spec);
    vi.stubGlobal("fetch", async () => Response.json({}));
    return () => vi.unstubAllGlobals();
  });

  test("REST: the detail, a spec that never ran, and no testnet twin", async () => {
    const get = (path: string) =>
      handleRequest(new Request(`https://api.metagraph.sh${path}`), env(), ctx);
    const found = (await (await get("/api/v1/runtime/102")).json()) as Row;
    assert.equal(found.data.version.comparison.counts.added, 1);
    assert.equal(found.meta.artifact_path, "/metagraph/runtime/102.json");
    const none = await get("/api/v1/runtime/104");
    assert.equal(none.status, 200);
    assert.equal(((await none.json()) as Row).data.version, null);
    assert.equal((await get("/api/v1/testnet/runtime/102")).status, 404);
    const list = (await (await get("/api/v1/runtime")).json()) as Row;
    assert.equal(list.data.transitions[1].change_counts.added, 1);
  });

  test("REST: a spent data budget is a 429 before any read", async () => {
    reads = 0;
    const response = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/runtime/102"),
      env({ DATA_RATE_LIMITER: { limit: async () => ({ success: false }) } }),
      ctx,
    );
    assert.equal(response.status, 429);
    assert.equal(reads, 0);
  });

  test("REST: one cached read answers a repeat, a HEAD and a padded number, and a failed read is not kept", async () => {
    const kept = new Map<string, Response>();
    vi.stubGlobal("caches", {
      default: {
        match: async (key: Request) => kept.get(key.url)?.clone(),
        put: async (key: Request, response: Response) => {
          kept.set(key.url, response.clone());
        },
      },
    });
    const stamped = env({
      METAGRAPH_CONTROL: {
        get: async (key: string) =>
          key === "health:meta"
            ? { last_run_at: "2026-12-01T00:00:00.000Z" }
            : null,
      },
    });
    const get = (path: string, method = "GET") =>
      handleRequest(
        new Request(`https://api.metagraph.sh${path}`, { method }),
        stamped,
        ctx,
      );
    failing = /runtime_metadata/;
    assert.equal((await get("/api/v1/runtime/102")).status, 200);
    assert.equal(kept.size, 0);

    failing = null;
    const first = (await (await get("/api/v1/runtime/102")).json()) as Row;
    assert.equal(first.data.version.comparison.status, "compared");
    assert.equal(kept.size, 1);
    reads = 0;
    const again = (await (await get("/api/v1/runtime/0102")).json()) as Row;
    assert.deepEqual(again.data, first.data);
    const head = await get("/api/v1/runtime/102", "HEAD");
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.equal(reads, 0);
    assert.equal(kept.size, 1);
  });

  test("GraphQL: a document of aliased versions is refused before any read", async () => {
    reads = 0;
    const aliases = Array.from(
      { length: 9 },
      (_, i) => `v${i}: runtime_version(spec_version: ${i}) { spec_version }`,
    );
    const response = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: `{ ${aliases.join(" ")} }` }),
      }),
      env(),
    );
    const { errors: failures } = (await response.json()) as Row;
    assert.equal(failures[0].extensions.code, "COMPLEXITY_LIMIT_EXCEEDED");
    assert.equal(reads, 0);
  });

  test("GraphQL: runtime_version, and the new fields on runtime", async () => {
    const response = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: `{
            runtime_version(spec_version: 102) {
              spec_version
              version {
                block_number notes { audiences text }
                comparison { status compared_with counts { added } changes { kind change name } }
              }
            }
            runtime { transitions { spec_version comparison_status change_counts { added } } }
          }`,
        }),
      }),
      env(),
    );
    const { data, errors: failures } = (await response.json()) as Row;
    assert.equal(failures, undefined);
    assert.deepEqual(data.runtime_version.version.comparison, {
      status: "compared",
      compared_with: 101,
      counts: { added: 1 },
      changes: [{ kind: "call", change: "added", name: "remove_stake" }],
    });
    assert.equal(data.runtime.transitions[1].change_counts.added, 1);
  });

  test("MCP: get_runtime_upgrade answers the same, and refuses a bad argument", async () => {
    const call = async (args: Row) => {
      const response = await handleMcpRequest(
        new Request("https://api.metagraph.sh/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "get_runtime_upgrade", arguments: args },
          }),
        }),
        env() as never,
        ctx,
      );
      return ((await response.json()) as Row).result as Row;
    };
    const { structuredContent } = await call({ spec_version: 102 });
    assert.equal(structuredContent.version.comparison.counts.added, 1);
    assert.equal((await call({ spec_version: -1 })).isError, true);
  });
});
