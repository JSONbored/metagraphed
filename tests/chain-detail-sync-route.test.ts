// The chain-detail sync route and its head read (#9208), end to end through
// workers/data-api.ts, plus the workers/api.ts proxy in front of them.
//
// The ordering the handler gets right is worth a test of its own: a malformed
// body is a 400 whether or not a store happens to be bound, so the store check
// comes AFTER validation. Blaming the infrastructure for the caller's payload
// sends an operator to the wrong place.
import assert from "node:assert/strict";
import { beforeEach, describe, test, vi } from "vitest";
import { pgMockEnv } from "./helpers/pg-mock.ts";
import { decompressSyncBatchMessage } from "../src/sync-batch-compress.ts";
import * as syncBatchQueue from "../src/sync-batch-queue.ts";
const { SYNC_BATCH_MAX_ROWS, syncBatchRowCount, validSyncBatchMessage } =
  syncBatchQueue;

// The pg double carries the lane verdict the write records; the batch itself
// goes to the chain core, which these tests bind as a recording stand-in.
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

import dataApi from "../workers/data-api.ts";
import { chainDetailCacheKey, handleRequest } from "../workers/api.ts";
import { BlockEventRevisions } from "../src/block-event-cache.ts";
import { installProcessEdgeCache } from "../src/native-edge-cache.ts";
import { CHAIN_DETAIL_LANE_HEADER } from "../src/chain-detail-sync-limits.ts";
import { CHAIN_CORE_DETAIL } from "../src/chain-core-read.ts";

const SECRET = "test-chain-detail-sync-secret";
const HEADER = "x-chain-detail-sync-token";
/** A real ExecutionContext stand-in. */
const CTX = { waitUntil: () => undefined } as never;
const HASH = `0x${"ab".repeat(32)}`;
const XT_HASH = `0x${"cd".repeat(32)}`;
const BLOCK = 8_762_600;

type CoreWrite = {
  network: string;
  blocks: number;
  extrinsics: number;
  chainEvents: number;
  accountEvents: number;
};
let coreWrites: CoreWrite[] = [];
let failure: unknown = null;
let head: number | null = BLOCK;

beforeEach(() => {
  coreWrites = [];
  failure = null;
  head = BLOCK;
  pg.control.queries.length = 0;
  pg.control.answers = [];
  pg.control.rows = null;
  pg.control.failNext = null;
  pg.control.onQuery = null;
});

/** The chain core the lane writes, and its read views for the resume head. */
const chainCore = {
  CHAIN_CORE_STORE: {
    async write(
      network: string,
      rows: {
        blockRows: unknown[];
        extrinsicRows: unknown[];
        chainEventRows: unknown[];
        accountEventRows: unknown[];
      },
    ) {
      if (failure !== null) throw failure;
      coreWrites.push({
        network,
        blocks: rows.blockRows.length,
        extrinsics: rows.extrinsicRows.length,
        chainEvents: rows.chainEventRows.length,
        accountEvents: rows.accountEventRows.length,
      });
      return {
        blocks: rows.blockRows.length,
        extrinsics: rows.extrinsicRows.length,
        events: rows.chainEventRows.length,
        accountEvents: rows.accountEventRows.length,
        accounts: 0,
        coverage: null,
      };
    },
  },
  NATIVE_CHAIN_READ_STORE: {
    store: {
      async query(text: string) {
        if (text === CHAIN_CORE_DETAIL.head) return [{ head }];
        return [];
      },
    },
  },
};

const env = {
  CHAIN_DETAIL_SYNC_SECRET: SECRET,
  ...pgMockEnv(),
  ...chainCore,
} as never;

function body(over: Record<string, unknown> = {}) {
  return {
    blocks: [
      {
        block_number: BLOCK,
        block_hash: HASH,
        observed_at: 1_785_799_000_000,
        spec_version: 291,
        extrinsics: [
          {
            block_number: BLOCK,
            extrinsic_index: 0,
            extrinsic_hash: XT_HASH,
            signer: null,
            call_module: "Timestamp",
            call_function: "set",
            success: null,
            fee_tao: null,
            tip_tao: null,
            call_args: '[{"name":"now","type":"u64","value":1785799000000}]',
            observed_at: 1_785_799_000_000,
          },
        ],
        chain_events: [
          {
            block_number: BLOCK,
            event_index: 0,
            pallet: "System",
            method: "ExtrinsicSuccess",
            args: null,
            phase: "ApplyExtrinsic",
            extrinsic_index: 0,
            observed_at: 1_785_799_000_000,
          },
        ],
        account_events: [],
        ...over,
      },
    ],
  };
}

function post(
  payload: unknown,
  opts: { secret?: string; raw?: string; lane?: string } = {},
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (opts.secret) headers[HEADER] = opts.secret;
  if (opts.lane) headers[CHAIN_DETAIL_LANE_HEADER] = opts.lane;
  return dataApi.fetch(
    new Request("https://d/api/v1/internal/chain-detail-sync", {
      method: "POST",
      headers,
      body: opts.raw ?? JSON.stringify(payload),
    }),
    env,
    CTX,
  );
}

function getHead(opts: { secret?: string; env?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (opts.secret) headers[HEADER] = opts.secret;
  return dataApi.fetch(
    new Request("https://d/api/v1/internal/chain-detail-sync/head", {
      headers,
    }),
    (opts.env ?? env) as never,
    CTX,
  );
}

describe("POST /api/v1/internal/chain-detail-sync", () => {
  test("a committed replay retires all pages by height and hash on Finney only", async () => {
    const key = (ref: string, network: "mainnet" | "testnet" = "mainnet") =>
      chainDetailCacheKey(
        env,
        new URL(`https://api.metagraph.sh/api/v1/blocks/${ref}`),
        network,
      );
    const pages = () => [
      key(`${BLOCK}/events?limit=200`),
      key(`0${BLOCK}/events?offset=1`),
      key(`${HASH}/events`),
      key(`${HASH.replaceAll("ab", "AB")}/events?limit=1`),
    ];
    const untouched = () => [
      key(`${BLOCK}/events`, "testnet").url,
      key(`${BLOCK}/extrinsics`).url,
      key(`${BLOCK + 1}/events`).url,
    ];
    const replay = { secret: SECRET, lane: "repost" };
    const release = installProcessEdgeCache();
    try {
      const old = pages();
      const other = untouched();
      const urls = old.map((page) => page.url);
      const current = () => pages().map((page) => page.url);
      assert.equal((await post(body(), { secret: SECRET })).status, 200);
      assert.deepEqual(current(), urls);
      failure = new Error("write failed");
      assert.equal((await post(body(), replay)).status, 502);
      assert.deepEqual(current(), urls);
      failure = null;
      assert.equal((await post(body(), replay)).status, 200);
      assert.deepEqual(untouched(), other);
      for (const [index, page] of pages().entries()) {
        assert.notEqual(page.url, urls[index]);
        // Even a pre-commit read finishing late cannot refill this key.
        await caches.default.put(
          old[index]!,
          new Response("old", { headers: { "cache-control": "max-age=60" } }),
        );
        assert.equal(await caches.default.match(page), undefined);
      }
    } finally {
      release();
    }
    // The writer is still usable in runtimes without a process cache.
    assert.equal((await post(body(), replay)).status, 200);
  });

  test("bounding repair history cannot revive any old page", () => {
    const versions = new BlockEventRevisions(2);
    const first = { block_number: BLOCK, block_hash: HASH };
    versions.repaired([first]);
    const before = versions.version(HASH);
    assert.ok(before > 0);
    versions.repaired([{ block_number: BLOCK + 1, block_hash: XT_HASH }]);
    assert.ok(versions.version(HASH) > before);
    assert.ok(versions.version(XT_HASH) > before);
  });

  test("an authorised batch lands in the chain core, as finney, and acks per family", async () => {
    const res = await post(body(), { secret: SECRET });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      blocks_written: 1,
      extrinsics_written: 1,
      chain_events_written: 1,
      account_events_written: 0,
      head: BLOCK,
      stores: ["chain"],
    });
    // The four families in one write, so their coverage moves together.
    assert.deepEqual(coreWrites, [
      {
        network: "finney",
        blocks: 1,
        extrinsics: 1,
        chainEvents: 1,
        accountEvents: 0,
      },
    ]);
  });

  function rowBoundaryBody(total: number) {
    const original = body().blocks[0]!;
    return body({
      chain_events: Array.from({ length: total - 3 }, (_, event_index) => ({
        ...original.chain_events[0]!,
        event_index,
      })),
      account_events: [
        {
          block_number: BLOCK,
          event_index: 0,
          extrinsic_index: 0,
          event_kind: "StakeAdded",
          hotkey: null,
          coldkey: "5A",
          netuid: 1,
          uid: null,
          amount_tao: "1",
          alpha_amount: null,
          observed_at: 1_785_799_000_000,
        },
      ],
    });
  }

  function queueEnv(sent: unknown[]) {
    return {
      CHAIN_DETAIL_SYNC_SECRET: SECRET,
      ...pgMockEnv(),
      ...chainCore,
      SYNC_QUEUE_LANES: "chain-detail",
      SYNC_BATCHES: {
        send: async (message: unknown) => void sent.push(message),
      },
    } as never;
  }

  async function queuedPost(payload: unknown, sent: unknown[]) {
    // Chain-detail remains excluded in production. Qualify the dormant enqueue
    // branch explicitly, without changing that independent activation guard.
    const eligibility = vi
      .spyOn(syncBatchQueue, "syncLaneUsesQueue")
      .mockReturnValue(true);
    try {
      return await dataApi.fetch(
        new Request("https://d/api/v1/internal/chain-detail-sync", {
          method: "POST",
          headers: { "content-type": "application/json", [HEADER]: SECRET },
          body: JSON.stringify(payload),
        }),
        queueEnv(sent),
        CTX,
      );
    } finally {
      eligibility.mockRestore();
    }
  }

  test("the existing exclusion keeps a queue-flagged batch on direct writes", async () => {
    const sent: unknown[] = [];
    const response = await dataApi.fetch(
      new Request("https://d/api/v1/internal/chain-detail-sync", {
        method: "POST",
        headers: { "content-type": "application/json", [HEADER]: SECRET },
        body: JSON.stringify(rowBoundaryBody(SYNC_BATCH_MAX_ROWS + 1)),
      }),
      queueEnv(sent),
      CTX,
    );
    assert.equal(response.status, 200);
    const result = (await response.json()) as {
      stores: string[];
      head: number;
    };
    assert.deepEqual(result.stores, ["chain"]);
    assert.equal(result.head, BLOCK);
    assert.equal(sent.length, 0);
    assert.equal(coreWrites.length, 1);
    assert.equal(coreWrites[0]!.accountEvents, 1);
  });

  test("qualified queue refusal cannot acknowledge a batch above its row ceiling", async () => {
    const sent: unknown[] = [];
    const response = await queuedPost(
      rowBoundaryBody(SYNC_BATCH_MAX_ROWS + 1),
      sent,
    );
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: "enqueue failed" });
    assert.equal(sent.length, 0, "consumer-rejected rows reached the queue");
    assert.equal(coreWrites.length, 0, "refusal wrote a partial family");
  });

  test("the qualified row boundary reaches the queue consumer intact", async () => {
    const sent: unknown[] = [];
    const response = await queuedPost(
      rowBoundaryBody(SYNC_BATCH_MAX_ROWS),
      sent,
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      ok: true,
      blocks_written: 1,
      extrinsics_written: 1,
      chain_events_written: SYNC_BATCH_MAX_ROWS - 3,
      account_events_written: 1,
      head: BLOCK,
      stores: ["queue"],
    });
    assert.equal(sent.length, 1);
    const decoded = await decompressSyncBatchMessage(sent[0]);
    assert.ok(validSyncBatchMessage(decoded));
    assert.equal(syncBatchRowCount(decoded), SYNC_BATCH_MAX_ROWS);
    assert.equal(coreWrites.length, 0, "enqueue also wrote directly");
    let acknowledged = 0;
    let retried = 0;
    await dataApi.queue(
      {
        queue: "metagraphed-sync-batches",
        messages: [
          {
            body: sent[0],
            ack: () => acknowledged++,
            retry: () => retried++,
          },
        ],
      } as never,
      env,
      CTX,
    );
    assert.equal(acknowledged, 1);
    assert.equal(retried, 0);
    assert.equal(coreWrites.length, 1);
    assert.equal(coreWrites[0]!.accountEvents, 1);
  });

  test("a queued batch whose chain core write fails is retried, never acknowledged", async () => {
    const sent: unknown[] = [];
    assert.equal(
      (await queuedPost(rowBoundaryBody(SYNC_BATCH_MAX_ROWS), sent)).status,
      200,
    );
    failure = new Error("chain core unavailable");
    let acknowledged = 0;
    let retried = 0;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await dataApi.queue(
        {
          queue: "metagraphed-sync-batches",
          messages: [
            {
              body: sent[0],
              ack: () => acknowledged++,
              retry: () => retried++,
            },
          ],
        } as never,
        env,
        CTX,
      );
    } finally {
      spy.mockRestore();
    }
    assert.equal(acknowledged, 0);
    assert.equal(retried, 1);
    assert.deepEqual(coreWrites, []);
  });

  test("direct writes keep their existing larger HTTP row admission", async () => {
    const response = await post(rowBoundaryBody(SYNC_BATCH_MAX_ROWS + 1), {
      secret: SECRET,
    });
    assert.equal(response.status, 200);
    const result = (await response.json()) as {
      stores: string[];
      head: number;
    };
    assert.deepEqual(result.stores, ["chain"]);
    assert.equal(result.head, BLOCK);
    assert.equal(coreWrites.length, 1);
    assert.equal(coreWrites[0]!.accountEvents, 1);
  });

  test("an unprovisioned deployment is 503, a bad token is 401", async () => {
    const unprovisioned = await dataApi.fetch(
      new Request("https://d/api/v1/internal/chain-detail-sync", {
        method: "POST",
        headers: { [HEADER]: SECRET },
        body: "{}",
      }),
      { ...pgMockEnv() } as never,
      CTX,
    );
    assert.equal(unprovisioned.status, 503);

    assert.equal((await post(body(), {})).status, 401);
    assert.equal((await post(body(), { secret: "wrong" })).status, 401);
  });

  test("a malformed body is a 400 EVEN WITH NO STORE BOUND", async () => {
    // Validation before the store check: answering 503 to a bad payload blames
    // the infrastructure for the caller's mistake.
    const res = await dataApi.fetch(
      new Request("https://d/api/v1/internal/chain-detail-sync", {
        method: "POST",
        headers: { [HEADER]: SECRET },
        body: '{"blocks":[{"block_number":-1}]}',
      }),
      { CHAIN_DETAIL_SYNC_SECRET: SECRET } as never,
      CTX,
    );
    assert.equal(res.status, 400);
  });

  test("unparseable JSON, an oversized body, and a rejected row", async () => {
    const badJson = await post(null, { secret: SECRET, raw: "{not json" });
    assert.equal(badJson.status, 400);
    assert.deepEqual(await badJson.json(), { error: "body must be JSON" });

    const huge = await post(null, {
      secret: SECRET,
      raw: `{"pad":"${"x".repeat(16_000_001)}"}`,
    });
    assert.equal(huge.status, 413);

    const badRow = await post(body({ block_hash: "0xnope" }), {
      secret: SECRET,
    });
    assert.equal(badRow.status, 400);
  });

  test("refuses an oversized prefix without draining its tail or writing any family", async () => {
    let reads = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          reads += 1;
          if (reads === 1)
            controller.enqueue(
              new TextEncoder().encode("x".repeat(16_000_001)),
            );
          else controller.close();
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const response = await dataApi.fetch(
      new Request("https://d/api/v1/internal/chain-detail-sync", {
        method: "POST",
        headers: { [HEADER]: SECRET },
        body: stream,
        duplex: "half",
      } as RequestInit),
      env,
      CTX,
    );
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), {
      error: "body exceeds 16000000 bytes",
    });
    assert.equal(reads, 1, "admission read past the oversized prefix");
    assert.equal(cancelled, true);
    assert.equal(stream.locked, false);
    assert.equal(coreWrites.length, 0);
  });

  test("keeps authorization before streaming body admission", async () => {
    let reads = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          reads += 1;
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const response = await dataApi.fetch(
      new Request("https://d/api/v1/internal/chain-detail-sync", {
        method: "POST",
        headers: { [HEADER]: "wrong" },
        body: stream,
        duplex: "half",
      } as RequestInit),
      env,
      CTX,
    );
    assert.equal(response.status, 401);
    assert.equal(reads, 0);
    assert.equal(stream.locked, false);
    assert.equal(coreWrites.length, 0);
  });

  test("a valid batch with no store bound is 503, not a silent success", async () => {
    const res = await dataApi.fetch(
      new Request("https://d/api/v1/internal/chain-detail-sync", {
        method: "POST",
        headers: { [HEADER]: SECRET },
        body: JSON.stringify(body()),
      }),
      { CHAIN_DETAIL_SYNC_SECRET: SECRET } as never,
      CTX,
    );
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      error: "no store bound for this route",
    });
  });

  // This test's flag-declared premise retired with NEON_SOLE_STORE_TABLES
  // (#10051): Neon is the only store, so an undeclared/partial state cannot
  // exist. "A reader names a table no migration creates" is owned by
  // tests/neon-sole-store-tables-exist.test.ts, derived from the code.

  test("a chain core write failure is a 502 and a logged reason, never a 200", async () => {
    // The producer advances its resume head on `ok`, so a false 200 does not
    // just lose this batch -- it skips those blocks forever.
    for (const [thrown, reason] of [
      [new Error("chain core unavailable"), "chain core unavailable"],
      ["chain core offline", "chain core offline"],
    ] as const) {
      failure = thrown;
      const logged: string[] = [];
      const spy = vi
        .spyOn(console, "error")
        .mockImplementation((line: unknown) => void logged.push(String(line)));
      try {
        const res = await post(body(), { secret: SECRET });
        assert.equal(res.status, 502);
        assert.deepEqual(await res.json(), { error: "store write failed" });
      } finally {
        spy.mockRestore();
      }
      assert.ok(
        logged.some(
          (line) =>
            line.includes('"event":"chain-core-write"') &&
            line.includes('"ok":false') &&
            line.includes(`"reason":"${reason}"`),
        ),
        logged.join("\n"),
      );
    }
    assert.deepEqual(coreWrites, []);
  });
});

describe("GET /api/v1/internal/chain-detail-sync/head", () => {
  test("reports the highest synced block, behind the same token", async () => {
    const res = await getHead({ secret: SECRET });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      head: BLOCK,
      coverage: null,
      block_parts: true,
    });

    assert.equal((await getHead({})).status, 401);
    // No secret provisioned at all, and a provisioned secret with no store
    // behind it: both are hard 503s. `head: null` is a documented real answer
    // that tells the producer to start from the finalized head, so "I cannot
    // tell you" must never be reported as it -- a 503 makes the producer
    // retry, a wrong null makes it skip and leave a hole nothing will fill.
    assert.equal(
      (await getHead({ secret: SECRET, env: { ...pgMockEnv() } })).status,
      503,
    );
    assert.equal(
      (
        await getHead({
          secret: SECRET,
          env: { CHAIN_DETAIL_SYNC_SECRET: SECRET },
        })
      ).status,
      503,
    );
  });

  test("with a chain core bound, the head names the window every detail family holds", async () => {
    // A backfill walks down from the floor (a batch ending at `from - 1`
    // extends it), so it needs the floor, and resumes from it after a restart.
    const queries: unknown[][] = [];
    const core = (answer: (text: string) => unknown[]) => ({
      CHAIN_DETAIL_SYNC_SECRET: SECRET,
      ...pgMockEnv(),
      CHAIN_CORE_STORE: chainCore.CHAIN_CORE_STORE,
      NATIVE_CHAIN_READ_STORE: {
        tables: [],
        store: {
          query: async (text: string, values: unknown[] = []) => {
            queries.push(values);
            return answer(text);
          },
        },
      },
    });
    const held = await getHead({
      secret: SECRET,
      env: core((text) =>
        text === CHAIN_CORE_DETAIL.head
          ? [{ head: String(BLOCK) }]
          : [{ floor: "9601447", head: String(BLOCK) }],
      ),
    });
    assert.deepEqual(await held.json(), {
      head: BLOCK,
      coverage: { from: 9_601_447, through: BLOCK },
      block_parts: true,
    });
    assert.deepEqual(queries, [["finney"], ["finney", "finney"]]);
    // No whole window yet: a real null, beside the head.
    const empty = await getHead({
      secret: SECRET,
      env: core((text) =>
        text === CHAIN_CORE_DETAIL.head ? [{ head: String(BLOCK) }] : [],
      ),
    });
    assert.equal(empty.status, 200);
    const none = (await empty.json()) as { coverage: unknown };
    assert.equal(none.coverage, null);
    // A head the core cannot read, or reads as nonsense, is a 503: the
    // follower retries rather than restarting from the finalized head.
    for (const answer of [
      () => {
        throw new Error("down");
      },
      () => [{ head: "not-a-block" }],
    ]) {
      const failing = await getHead({ secret: SECRET, env: core(answer) });
      assert.equal(failing.status, 503);
      assert.deepEqual(await failing.json(), {
        error: "chain detail resume read failed",
      });
    }
  });

  test("an empty tier answers head:null -- a real answer, not an error", async () => {
    // The producer's correct response to null is "start from the finalized
    // head", which is exactly the state a first deploy is in.
    head = null;
    const res = await getHead({ secret: SECRET });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      head: null,
      coverage: null,
      block_parts: true,
    });
  });
});

/** No secret, and a wrong one: neither may let a lane header pick a bucket. */
const NO_SECRET: Record<string, string>[] = [{}, { [HEADER]: "wrong" }];

describe("the workers/api.ts proxy", () => {
  function proxyEnv(seen: { path?: string; method?: string }) {
    return {
      DATA_API: {
        async fetch(request: Request) {
          seen.path = new URL(request.url).pathname;
          seen.method = request.method;
          return new Response(JSON.stringify({ ok: true, head: BLOCK }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
    } as never;
  }

  test("forwards the POST verbatim, token header included", async () => {
    const seen: { path?: string; method?: string } = {};
    const res = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/internal/chain-detail-sync",
        {
          method: "POST",
          headers: { [HEADER]: SECRET },
          body: JSON.stringify(body()),
        },
      ),
      proxyEnv(seen),
      {} as never,
    );
    assert.equal(res.status, 200);
    assert.equal(seen.path, "/api/v1/internal/chain-detail-sync");
    assert.equal(seen.method, "POST");
  });

  test("the head GET keeps its own bucket in the proxy; the POST's is the data role's", async () => {
    // The head GET is every chain lane's, so it does not spend the backfill's
    // POSTs' budget (2026-12-03). The POST's speed bump is taken after its
    // secret, which this process does not hold, so the proxy spends nothing.
    const keys: string[] = [];
    let allow = true;
    const seen: { path?: string; method?: string } = {};
    const env = {
      ...(proxyEnv(seen) as object),
      INTERNAL_SYNC_RATE_LIMITER: {
        limit: async ({ key }: { key: string }) => {
          keys.push(key);
          return { success: allow };
        },
      },
    } as never;
    const post = () =>
      handleRequest(
        new Request(
          "https://api.metagraph.sh/api/v1/internal/chain-detail-sync",
          {
            method: "POST",
            headers: {
              [HEADER]: SECRET,
              "cf-connecting-ip": "203.0.113.7",
              "x-chain-detail-lane": "follow",
            },
            body: JSON.stringify(body()),
          },
        ),
        env,
        {} as never,
      );
    const read = () =>
      handleRequest(
        new Request(
          "https://api.metagraph.sh/api/v1/internal/chain-detail-sync/head",
          { headers: { [HEADER]: SECRET, "cf-connecting-ip": "203.0.113.7" } },
        ),
        env,
        {} as never,
      );
    assert.equal((await post()).status, 200);
    assert.equal((await read()).status, 200);
    assert.deepEqual(keys, ["chain-detail-head:203.0.113.7"]);
    // Over its budget, the head is still refused before the data role; the
    // POST still reaches it, which decides.
    allow = false;
    seen.path = undefined;
    assert.equal((await read()).status, 429);
    assert.equal(seen.path, undefined);
    assert.equal((await post()).status, 200);
    assert.equal(seen.path, "/api/v1/internal/chain-detail-sync");

    // A refusal the data role takes keeps the rate-limit headers it sends,
    // and only those.
    const refused = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/internal/chain-detail-sync",
        { method: "POST", headers: { [HEADER]: SECRET }, body: "{}" },
      ),
      {
        DATA_API: {
          fetch: async () =>
            new Response('{"error":"slow down"}', {
              status: 429,
              headers: {
                "content-type": "application/json",
                "retry-after": "60",
              },
            }),
        },
      } as never,
      {} as never,
    );
    assert.equal(refused.status, 429);
    assert.equal(refused.headers.get("retry-after"), "60");
  });

  test("with the backfill's bucket spent, only an authenticated follow or repost POST passes", async () => {
    const spent: string[] = [];
    const limits = {
      INTERNAL_SYNC_RATE_LIMITER: {
        limit: async ({ key }: { key: string }) => {
          spent.push(`bucket ${key}`);
          return { success: !key.startsWith("chain-detail-sync:") };
        },
      },
      CHAIN_DETAIL_SYNC_RATE_LIMITER: {
        limit: async ({ key }: { key: string }) => {
          spent.push(`total ${key}`);
          return { success: true };
        },
      },
    };
    // Through the proxy to the real data role, as the poller reaches it.
    const proxied = {
      DATA_API: {
        fetch: (request: Request) =>
          dataApi.fetch(
            request,
            { ...(env as object), ...limits } as never,
            CTX,
          ),
      },
    } as never;
    const post = (headers: Record<string, string>) =>
      handleRequest(
        new Request(
          "https://api.metagraph.sh/api/v1/internal/chain-detail-sync",
          {
            method: "POST",
            headers: { "cf-connecting-ip": "203.0.113.7", ...headers },
            body: JSON.stringify(body()),
          },
        ),
        proxied,
        {} as never,
      );
    const backfill = await post({ [HEADER]: SECRET });
    assert.equal(backfill.status, 429);
    assert.equal(backfill.headers.get("retry-after"), "60");
    assert.equal(backfill.headers.get("x-ratelimit-limit"), "300");
    for (const lane of ["follow", "repost"])
      assert.equal(
        (await post({ [HEADER]: SECRET, "x-chain-detail-lane": lane })).status,
        200,
        lane,
      );
    // A lane the route does not know, or an inherited property's name, is the
    // backfill's: naming one buys no budget.
    for (const lane of ["backfill", "", "constructor", "FOLLOW"])
      assert.equal(
        (await post({ [HEADER]: SECRET, "x-chain-detail-lane": lane })).status,
        429,
        JSON.stringify(lane),
      );
    // Nor does naming a real lane without the secret, or with a wrong one.
    for (const secret of NO_SECRET)
      assert.equal(
        (await post({ ...secret, "x-chain-detail-lane": "follow" })).status,
        429,
      );
    assert.deepEqual(spent, [
      "bucket chain-detail-sync:203.0.113.7",
      "bucket chain-detail-follow:203.0.113.7",
      "total chain-detail-sync-total:203.0.113.7",
      "bucket chain-detail-repost:203.0.113.7",
      "total chain-detail-sync-total:203.0.113.7",
      ...Array(6).fill("bucket chain-detail-sync:203.0.113.7"),
    ]);
  });

  test("an unauthenticated POST naming a lane spends the base bucket, then is refused", async () => {
    // The lane header is read only after the secret matched: removing that
    // gate puts chain-detail-follow in this list.
    const spent: string[] = [];
    const limiter = (name: string) => ({
      limit: async ({ key }: { key: string }) => {
        spent.push(`${name} ${key}`);
        return { success: true };
      },
    });
    for (const secret of NO_SECRET) {
      const res = await dataApi.fetch(
        new Request("https://d/api/v1/internal/chain-detail-sync", {
          method: "POST",
          headers: {
            "cf-connecting-ip": "203.0.113.7",
            "x-chain-detail-lane": "follow",
            ...secret,
          },
          body: JSON.stringify(body()),
        }),
        {
          ...(env as object),
          INTERNAL_SYNC_RATE_LIMITER: limiter("bucket"),
          CHAIN_DETAIL_SYNC_RATE_LIMITER: limiter("total"),
        } as never,
        CTX,
      );
      assert.equal(res.status, 401);
    }
    assert.deepEqual(spent, [
      "bucket chain-detail-sync:203.0.113.7",
      "total chain-detail-sync-total:203.0.113.7",
      "bucket chain-detail-sync:203.0.113.7",
      "total chain-detail-sync-total:203.0.113.7",
    ]);
    assert.equal(coreWrites.length, 0);
  });

  test("the lanes split the per-client total and never raise it", async () => {
    // Scaled-down ceilings with the real order: a bucket of 2, a total of 3.
    const counting = (ceiling: number, spent: string[]) => {
      const used = new Map<string, number>();
      return {
        limit: async ({ key }: { key: string }) => {
          const n = used.get(key) ?? 0;
          if (n >= ceiling) return { success: false };
          used.set(key, n + 1);
          spent.push(key);
          return { success: true };
        },
      };
    };
    const total: string[] = [];
    const limits = {
      INTERNAL_SYNC_RATE_LIMITER: counting(2, []),
      CHAIN_DETAIL_SYNC_RATE_LIMITER: counting(3, total),
    };
    const post = (lane?: string) =>
      dataApi.fetch(
        new Request("https://d/api/v1/internal/chain-detail-sync", {
          method: "POST",
          headers: {
            [HEADER]: SECRET,
            "cf-connecting-ip": "203.0.113.7",
            ...(lane === undefined ? {} : { "x-chain-detail-lane": lane }),
          },
          body: JSON.stringify(body()),
        }),
        { ...(env as object), ...limits } as never,
        CTX,
      );
    const answers: Response[] = [];
    for (const lane of [
      undefined,
      undefined,
      undefined,
      "follow",
      "follow",
      "repost",
    ])
      answers.push(await post(lane));
    assert.deepEqual(
      answers.map((res) => res.status),
      [200, 200, 429, 200, 429, 429],
    );
    // The backfill's third is its bucket's refusal and spends no total; the
    // lanes' are the total's, advertised as such.
    assert.equal(answers[2]!.headers.get("x-ratelimit-limit"), "300");
    assert.equal(answers[4]!.headers.get("x-ratelimit-limit"), "360");
    assert.equal(answers[5]!.headers.get("x-ratelimit-limit"), "360");
    assert.equal(total.length, 3);
    assert.equal(coreWrites.length, 3);
  });

  test("forwards the head GET, and refuses the wrong method on each route", async () => {
    const seen: { path?: string; method?: string } = {};
    const ok = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/internal/chain-detail-sync/head",
        { headers: { [HEADER]: SECRET } },
      ),
      proxyEnv(seen),
      {} as never,
    );
    assert.equal(ok.status, 200);
    assert.equal(seen.method, "GET");

    // Each route accepts exactly one method: a GET on the write route and a
    // POST on the read route are both clean 405s, not silent forwards.
    const getWrite = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/internal/chain-detail-sync"),
      proxyEnv({}),
      {} as never,
    );
    assert.equal(getWrite.status, 405);
    assert.match(await getWrite.text(), /Only POST is supported/);

    const postRead = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/internal/chain-detail-sync/head",
        { method: "POST", body: "{}" },
      ),
      proxyEnv({}),
      {} as never,
    );
    assert.equal(postRead.status, 405);
    assert.match(await postRead.text(), /Only GET is supported/);
  });

  test("an unbound DATA_API is a typed 503 on both routes", async () => {
    for (const path of [
      "/api/v1/internal/chain-detail-sync",
      "/api/v1/internal/chain-detail-sync/head",
    ]) {
      const res = await handleRequest(
        new Request(`https://api.metagraph.sh${path}`, {
          method: path.endsWith("/head") ? "GET" : "POST",
          ...(path.endsWith("/head") ? {} : { body: "{}" }),
        }),
        {} as never,
        CTX,
      );
      assert.equal(res.status, 503);
      assert.equal(
        res.headers.get("x-metagraph-error-code"),
        "chain_detail_sync_unavailable",
      );
    }
  });
});

describe("block parts (a block too large for one request)", () => {
  const part = {
    index: 0,
    count: 2,
    extrinsic_count: 1,
    chain_event_count: 2,
    account_event_count: 0,
  };

  test("a part is written to the chain core with its share of the block", async () => {
    const res = await post(body({ part }), { secret: SECRET });
    assert.equal(res.status, 200);
    assert.equal(coreWrites.length, 1);
    // Refused without a chain core, like any batch: nothing else holds it.
    const unbound = await dataApi.fetch(
      new Request("https://d/api/v1/internal/chain-detail-sync", {
        method: "POST",
        headers: { "content-type": "application/json", [HEADER]: SECRET },
        body: JSON.stringify(body({ part })),
      }),
      { CHAIN_DETAIL_SYNC_SECRET: SECRET, ...pgMockEnv() } as never,
      CTX,
    );
    assert.equal(unbound.status, 503);
    assert.equal(coreWrites.length, 1);
  });

  test("the head read says the deployment takes block parts", async () => {
    const res = await getHead({ secret: SECRET });
    assert.equal(
      ((await res.json()) as { block_parts?: boolean }).block_parts,
      true,
    );
  });
});
