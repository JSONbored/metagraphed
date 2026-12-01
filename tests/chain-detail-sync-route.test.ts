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

// One store since #10179. Both halves of this route -- the batch write through
// mirrorChainDetailToNeon and the head read through readStore -- build their
// own `new Client(...)`, so the `pg` module is the only seam a route test has.
// See tests/helpers/pg-mock.ts for why it is a module mock built in vi.hoisted.
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

import dataApi from "../workers/data-api.ts";
import { handleRequest } from "../workers/api.ts";

const SECRET = "test-chain-detail-sync-secret";
const HEADER = "x-chain-detail-sync-token";
/** A real ExecutionContext stand-in. Not optional any more: createPgSql parks
 * its connection teardown in `ctx.waitUntil`, so an empty object throws inside
 * the write's own `finally` and every table reports as failed. */
const CTX = { waitUntil: () => undefined } as never;
const HASH = `0x${"ab".repeat(32)}`;
const XT_HASH = `0x${"cd".repeat(32)}`;
const BLOCK = 8_762_600;

let statements: { sql: string; params: unknown[] }[] = [];
let failure: Error | null = null;
let head: number | null = BLOCK;

beforeEach(() => {
  statements = [];
  failure = null;
  head = BLOCK;
  pg.control.queries.length = 0;
  pg.control.answers = [];
  pg.control.rows = null;
  pg.control.failNext = null;
  // A subscription rather than a read-back: `statements` is destructured-in-
  // spirit here too -- every assertion below reads it after the handler has
  // already returned. See tests/helpers/pg-mock.ts.
  pg.control.onQuery = ({ text, values }) => {
    const sql = text.replace(/\s+/g, " ").trim();
    statements.push({ sql, params: values });
    // Re-armed on every statement: a store that is refusing writes is refusing
    // them for the whole batch, not only for its first table.
    pg.control.failNext = failure;
    pg.control.rows = sql.startsWith("SELECT MIN(block_number)")
      ? [{ floor: head, head, observed: 1_785_800_000_000 }]
      : [];
  };
});

/** Only the chain-detail INSERTs, in issue order. The mirror also records a
 * lane verdict, which is a different lane's write and not what these assert. */
function insertedTables() {
  return statements
    .map((s) => /INSERT INTO (chain_detail_\w+)/.exec(s.sql)?.[1])
    .filter((t): t is string => Boolean(t));
}

// pgMockEnv carries NEON_SOLE_STORE_TABLES, without which the ack cannot
// claim the blocks are durable -- what wrangler.data.jsonc declares for this
// lane today. (The dual-write flag rode beside it until #10051; the write is
// unconditional now.)
const env = {
  CHAIN_DETAIL_SYNC_SECRET: SECRET,
  ...pgMockEnv(),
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

function post(payload: unknown, opts: { secret?: string; raw?: string } = {}) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (opts.secret) headers[HEADER] = opts.secret;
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
  test("an authorised batch lands in the store and acks per family", async () => {
    const res = await post(body(), { secret: SECRET });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      blocks_written: 1,
      extrinsics_written: 1,
      chain_events_written: 1,
      account_events_written: 0,
      head: BLOCK,
      // One store: the `["d1"]` / `["d1","neon"]` acks the producer used to see
      // are unreachable now that a batch is refused outright unless Neon owns
      // all four tables, and `d1_statements` went with them -- a count of
      // statements against a store that no longer exists.
      stores: ["neon"],
    });
    assert.deepEqual(insertedTables(), [
      "chain_detail_extrinsics",
      "chain_detail_chain_events",
      // account_events is empty in this batch, so no statement is issued for
      // it. The coverage register goes LAST, and only after the detail tables
      // it vouches for have landed.
      "chain_detail_blocks",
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
    assert.deepEqual(result.stores, ["neon"]);
    assert.equal(result.head, BLOCK);
    assert.equal(sent.length, 0);
    assert.deepEqual([...new Set(insertedTables())].sort(), [
      "chain_detail_account_events",
      "chain_detail_blocks",
      "chain_detail_chain_events",
      "chain_detail_extrinsics",
    ]);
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
    assert.equal(insertedTables().length, 0, "refusal wrote a partial family");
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
    assert.equal(insertedTables().length, 0, "enqueue also wrote directly");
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
    assert.deepEqual([...new Set(insertedTables())].sort(), [
      "chain_detail_account_events",
      "chain_detail_blocks",
      "chain_detail_chain_events",
      "chain_detail_extrinsics",
    ]);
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
    assert.deepEqual(result.stores, ["neon"]);
    assert.equal(result.head, BLOCK);
    assert.deepEqual([...new Set(insertedTables())].sort(), [
      "chain_detail_account_events",
      "chain_detail_blocks",
      "chain_detail_chain_events",
      "chain_detail_extrinsics",
    ]);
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
    assert.equal(insertedTables().length, 0);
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
    assert.equal(insertedTables().length, 0);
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

  test("a store write failure is a 502 with a capture label, never a 200", async () => {
    // The producer advances its resume head on `ok`, so a false 200 does not
    // just lose this batch -- it skips those blocks forever.
    failure = new Error("neon exploded");
    const res = await post(body(), { secret: SECRET });
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: "neon write failed" });
  });

  test("a write that throws PAST its own boundary is a 502 too, not a 500", async () => {
    // The test above drives the write's REPORTED failure (every table comes
    // back ok:false). This drives the other one: mirrorChainDetailToNeon has
    // no top-level try, so anything raised before its per-table loop escapes
    // it entirely -- and the route has to answer the producer either way,
    // because a 500 and a 200 are equally wrong here. The producer advances
    // its resume head on ok, so the only safe answer to "we do not know
    // whether it landed" is the same 502 as "it did not".
    //
    // Raised from the binding rather than a module mock so the real
    // neonWriteRunner -> createPgSql path is the thing that throws.
    let reads = 0;
    const exploding = {
      CHAIN_DETAIL_SYNC_SECRET: SECRET,
      ...pgMockEnv(),
      HYPERDRIVE: {
        // Read once by neonOwnsChainDetail's guard BEFORE the handler's try,
        // and again by neonWriteRunner INSIDE it. Answering the guard and
        // failing the write is what puts the throw where the catch can see it
        // -- failing both would escape the handler entirely and prove nothing.
        get connectionString(): string {
          reads += 1;
          if (reads === 1) return "postgres://stub/db";
          throw new Error("hyperdrive binding exploded");
        },
      },
    } as never;
    const res = await dataApi.fetch(
      new Request("https://d/api/v1/internal/chain-detail-sync", {
        method: "POST",
        headers: { "content-type": "application/json", [HEADER]: SECRET },
        body: JSON.stringify(body()),
      }),
      exploding,
      CTX,
    );
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: "store write failed" });
  });
});

describe("GET /api/v1/internal/chain-detail-sync/head", () => {
  test("reports the highest synced block, behind the same token", async () => {
    const res = await getHead({ secret: SECRET });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { head: BLOCK });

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
    const core = (answer: () => unknown[]) => ({
      CHAIN_DETAIL_SYNC_SECRET: SECRET,
      ...pgMockEnv(),
      NATIVE_CHAIN_READ_STORE: {
        tables: [],
        store: {
          query: async (_text: string, values: unknown[] = []) => {
            queries.push(values);
            return answer();
          },
        },
      },
    });
    const held = await getHead({
      secret: SECRET,
      env: core(() => [{ floor: "9601447", head: String(BLOCK) }]),
    });
    assert.deepEqual(await held.json(), {
      head: BLOCK,
      coverage: { from: 9_601_447, through: BLOCK },
    });
    assert.deepEqual(queries[0], ["finney", "finney"]);
    // No whole window yet: a real null, beside the head.
    const empty = await getHead({ secret: SECRET, env: core(() => []) });
    assert.equal(empty.status, 200);
    const none = (await empty.json()) as { coverage: unknown };
    assert.equal(none.coverage, null);
    // A failed read leaves the head the follower resumes from untouched.
    const failing = await getHead({
      secret: SECRET,
      env: core(() => {
        throw new Error("down");
      }),
    });
    assert.equal(failing.status, 200);
    const answer = (await failing.json()) as Record<string, unknown>;
    assert.ok("head" in answer && !("coverage" in answer));
  });

  test("an empty tier answers head:null -- a real answer, not an error", async () => {
    // The producer's correct response to null is "start from the finalized
    // head", which is exactly the state a first deploy is in.
    head = null;
    const res = await getHead({ secret: SECRET });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { head: null });
  });
});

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

  test("the POST and the head GET share a speed-bump bucket of their own", async () => {
    // Shared with every other lane of the poller, the internal-sync bucket
    // answered the backfill 429 every two minutes (2026-12-01); its own bucket
    // still bounds a leaked secret.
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
            headers: { [HEADER]: SECRET, "cf-connecting-ip": "203.0.113.7" },
            body: JSON.stringify(body()),
          },
        ),
        env,
        {} as never,
      );
    assert.equal((await post()).status, 200);
    const read = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/internal/chain-detail-sync/head",
        { headers: { [HEADER]: SECRET, "cf-connecting-ip": "203.0.113.7" } },
      ),
      env,
      {} as never,
    );
    assert.equal(read.status, 200);
    assert.deepEqual(keys, [
      "chain-detail-sync:203.0.113.7",
      "chain-detail-sync:203.0.113.7",
    ]);
    // Over its own budget, the route is still refused before the data role.
    allow = false;
    seen.path = undefined;
    const refused = await post();
    assert.equal(refused.status, 429);
    assert.equal(seen.path, undefined);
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

describe("the chain core's write (ADR 0029)", () => {
  function postWith(store: unknown, over: Record<string, unknown> = {}) {
    return dataApi.fetch(
      new Request("https://d/api/v1/internal/chain-detail-sync", {
        method: "POST",
        headers: { "content-type": "application/json", [HEADER]: SECRET },
        body: JSON.stringify(body(over)),
      }),
      {
        ...(env as object),
        ...(store === undefined ? {} : { CHAIN_CORE_STORE: store }),
      } as never,
      CTX,
    );
  }

  test("a block in parts is written to the chain core alone, and refused without one", async () => {
    const part = {
      index: 0,
      count: 2,
      extrinsic_count: 1,
      chain_event_count: 2,
      account_event_count: 0,
    };
    const writes: unknown[] = [];
    const res = await postWith(
      {
        write: async (_network: string, rows: { blockRows: unknown[] }) => {
          writes.push(rows.blockRows[0]);
          return {
            blocks: 1,
            extrinsics: 1,
            events: 1,
            accountEvents: 0,
            accounts: 0,
            coverage: null,
            below: false,
          };
        },
      },
      { part },
    );
    assert.equal(res.status, 200);
    assert.deepEqual(insertedTables(), []);
    assert.deepEqual((writes[0] as { part: unknown }).part, {
      index: 0,
      count: 2,
    });
    // The hot tier's register would vouch for the block from its first part.
    const unbound = await postWith(undefined, { part });
    assert.equal(unbound.status, 502);
    assert.deepEqual(insertedTables(), []);
  });

  test("the head read says the deployment takes block parts only when a chain core is bound", async () => {
    const read = (bindings: Record<string, unknown>) =>
      dataApi.fetch(
        new Request("https://d/api/v1/internal/chain-detail-sync/head", {
          headers: { [HEADER]: SECRET },
        }),
        { ...(env as object), ...bindings } as never,
        CTX,
      );
    const bound = (await (
      await read({ CHAIN_CORE_STORE: { write: async () => ({}) } })
    ).json()) as { block_parts?: boolean };
    assert.equal(bound.block_parts, true);
    const unbound = (await (await read({})).json()) as {
      block_parts?: boolean;
    };
    assert.equal(unbound.block_parts, undefined);
  });

  test("a stored batch is also written to the chain core, as finney", async () => {
    const writes: { network: string; blocks: number }[] = [];
    const res = await postWith({
      write: async (network: string, rows: { blockRows: unknown[] }) => {
        writes.push({ network, blocks: rows.blockRows.length });
        return { blocks: rows.blockRows.length };
      },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(writes, [{ network: "finney", blocks: 1 }]);
  });

  test("history the core took below its window writes no hot-tier rows, and the hot tier's own depth still does", async () => {
    const core = (through: number) => ({
      write: async (_network: string, rows: { blockRows: unknown[] }) => ({
        blocks: rows.blockRows.length,
        extrinsics: 1,
        events: 1,
        accountEvents: 0,
        accounts: 0,
        coverage: { from: BLOCK, through },
        below: true,
      }),
    });
    // 9,001 blocks below the head: past the deepest the hot tier keeps.
    const deep = await postWith(core(BLOCK + 9_001));
    assert.equal(deep.status, 200);
    assert.deepEqual(insertedTables(), []);
    // Within the hot tier's depth (a hole near the head): its rows land too.
    const near = await postWith(core(BLOCK + 9_000));
    assert.equal(near.status, 200);
    assert.deepEqual(insertedTables(), [
      "chain_detail_extrinsics",
      "chain_detail_chain_events",
      "chain_detail_blocks",
    ]);
  });

  test("a batch at the head writes the core first, then the hot tier", async () => {
    const order: string[] = [];
    pg.control.onQuery = ({ text }) => {
      const table = /INSERT INTO (chain_detail_\w+)/.exec(text)?.[1];
      if (table) order.push(table);
    };
    const res = await postWith({
      write: async () => {
        order.push("chain.core");
        return {
          blocks: 1,
          extrinsics: 1,
          events: 1,
          accountEvents: 0,
          accounts: 0,
          coverage: { from: 1, through: BLOCK },
          below: false,
        };
      },
    });
    assert.equal(res.status, 200);
    assert.equal(order[0], "chain.core");
    assert.ok(order.includes("chain_detail_blocks"), order.join(","));
  });

  test("a failing chain core write fails the POST, so the producer sends the batch again", async () => {
    const logged: string[] = [];
    const spy = vi
      .spyOn(console, "error")
      .mockImplementation((line: unknown) => void logged.push(String(line)));
    try {
      const res = await postWith({
        write: async () => {
          throw new Error("chain core unavailable");
        },
      });
      // The core serves the blocks it holds: an ok here would move the
      // producer past a block the core never took.
      assert.equal(res.status, 502);
      assert.equal(((await res.json()) as { ok?: boolean }).ok, undefined);
    } finally {
      spy.mockRestore();
    }
    assert.ok(
      logged.some(
        (line) =>
          line.includes('"event":"chain-core-write"') &&
          line.includes('"ok":false') &&
          line.includes("chain core unavailable"),
      ),
      logged.join("\n"),
    );
  });

  test("a chain core that throws a non-Error is reported by its value", async () => {
    const logged: string[] = [];
    const spy = vi
      .spyOn(console, "error")
      .mockImplementation((line: unknown) => void logged.push(String(line)));
    try {
      const res = await postWith({
        write: async () => {
          throw "chain core offline";
        },
      });
      assert.equal(res.status, 502);
    } finally {
      spy.mockRestore();
    }
    assert.ok(
      logged.some((line) => line.includes('"reason":"chain core offline"')),
      logged.join("\n"),
    );
  });
});
