// The chain core's header repair (migration 0067), end to end through
// workers/data-api.ts over a real chain core, plus the workers/api.ts proxy
// and the body and query parsers in src/chain-core-headers.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, test } from "vitest";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import {
  parseChainCoreHeaders,
  parseHeadersPendingQuery,
} from "../src/chain-core-headers.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import dataApi from "../workers/data-api.ts";
import { handleRequest } from "../workers/api.ts";

const SECRET = "test-chain-detail-sync-secret";
const TOKEN = "x-chain-detail-sync-token";
const PATH = "/api/v1/internal/chain-detail-sync/headers";
const CTX = { waitUntil: () => undefined } as never;
const BASE = 9_650_000;
const AUTHOR = encodeAccountId32(new Uint8Array(32).fill(7))!;
const OTHER = encodeAccountId32(new Uint8Array(32).fill(8))!;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const header = (n: number, fields: Record<string, unknown> = {}) => ({
  block_number: n,
  block_hash: hash(n),
  parent_hash: hash(n - 1),
  author: AUTHOR,
  ...fields,
});

let db: PGlite;
let env: Record<string, unknown>;

beforeAll(async () => {
  db = new PGlite();
  for (const name of [
    "0057_chain_core.sql",
    "0058_chain_core_reads.sql",
    "0059_chain_core_block_time.sql",
    "0067_chain_core_block_headers.sql",
  ])
    await db.exec(
      readFileSync(
        new URL(`../migrations/postgres/${name}`, import.meta.url),
        "utf8",
      ),
    );
  const core = createPgChainCore({
    transaction: (callback) =>
      db.transaction((tx) =>
        callback({
          query: async (text, values = []) =>
            (await tx.query(toPositionalPlaceholders(text), values))
              .rows as never,
        }),
      ),
  });
  // Four blocks stored before the core kept header fields.
  await core.write("finney", {
    blockRows: [0, 1, 2, 3].map((i) => ({
      block_number: BASE + i,
      block_hash: hash(BASE + i),
      spec_version: 497,
      observed_at: 1_795_800_000_000 + i * 12_000,
    })),
    extrinsicRows: [],
    chainEventRows: [],
    accountEventRows: [],
  });
  env = { CHAIN_DETAIL_SYNC_SECRET: SECRET, CHAIN_CORE_STORE: core };
});

const call = (
  method: "GET" | "POST",
  query = "",
  body?: unknown,
  token = SECRET,
  bound = env,
) =>
  dataApi.fetch(
    new Request(`https://d${PATH}${query}`, {
      method,
      headers: { "content-type": "application/json", [TOKEN]: token },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    bound as never,
    CTX,
  );

describe("the header repair route", () => {
  test("pages the blocks without an author, then fills them from the posted headers", async () => {
    const page = await call("GET", "?limit=3");
    assert.equal(page.status, 200);
    assert.deepEqual(await page.json(), {
      ok: true,
      blocks: [3, 2, 1].map((i) => ({
        block_number: BASE + i,
        block_hash: hash(BASE + i),
      })),
      next: BASE + 1,
    });
    const posted = await call("POST", "", {
      headers: [1, 2, 3].map((i) => header(BASE + i)),
    });
    assert.equal(posted.status, 200);
    assert.deepEqual(await posted.json(), {
      ok: true,
      repaired: 3,
      unheld: 0,
    });
    const rest = await call("GET", `?below=${BASE + 4}&limit=8`);
    assert.deepEqual(await rest.json(), {
      ok: true,
      blocks: [{ block_number: BASE, block_hash: hash(BASE) }],
      next: null,
    });
    const stored = await db.query<{ author: string; parent_hash: string }>(
      "SELECT author, parent_hash FROM chain.block_rows WHERE block_number = $1",
      [BASE + 2],
    );
    assert.deepEqual(stored.rows[0], {
      author: AUTHOR,
      parent_hash: hash(BASE + 1),
    });
  });

  test("a disagreement with what the core holds is a 409 naming the block, and writes nothing", async () => {
    const res = await call("POST", "", {
      headers: [header(BASE), header(BASE + 1, { author: OTHER })],
    });
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), {
      error: `block ${BASE + 1} is held with a different author`,
    });
    const genesis = await db.query<{ author: string | null }>(
      "SELECT author FROM chain.block_rows WHERE block_number = $1",
      [BASE],
    );
    assert.equal(genesis.rows[0]!.author, null);
  });

  test("refuses a bad token, a malformed body or query, and answers 503 with no chain core", async () => {
    assert.equal((await call("GET", "", undefined, "wrong")).status, 401);
    assert.equal(
      (
        await call("GET", "", undefined, SECRET, {
          CHAIN_DETAIL_SYNC_SECRET: SECRET,
        })
      ).status,
      503,
    );
    for (const query of ["?below=-1", "?below=1.5", "?limit=0", "?limit=513"])
      assert.equal((await call("GET", query)).status, 400, query);
    const malformed = await call("POST", "", { headers: [] });
    assert.equal(malformed.status, 400);
    const unparsable = await dataApi.fetch(
      new Request(`https://d${PATH}`, {
        method: "POST",
        headers: { [TOKEN]: SECRET },
        body: "{",
      }),
      env as never,
      CTX,
    );
    assert.equal(unparsable.status, 400);
  });
});

describe("the header repair route's refusals of what it cannot read or store", () => {
  test("an encoding it does not take is a 415, and a body past the sync bound a 413", async () => {
    const post = (body: string, headers: Record<string, string> = {}) =>
      dataApi.fetch(
        new Request(`https://d${PATH}`, {
          method: "POST",
          headers: { [TOKEN]: SECRET, ...headers },
          body,
        }),
        env as never,
        CTX,
      );
    assert.equal((await post("{}", { "content-encoding": "br" })).status, 415);
    assert.equal((await post(" ".repeat(16_000_001))).status, 413);
  });

  test("a body that fails mid-read is the read's own error, and another method is not this route", async () => {
    const broken = new ReadableStream({
      pull(controller) {
        controller.error(new Error("connection reset mid-body"));
      },
    });
    const failed = await dataApi
      .fetch(
        new Request(`https://d${PATH}`, {
          method: "POST",
          headers: { [TOKEN]: SECRET },
          body: broken,
          duplex: "half",
        } as RequestInit),
        env as never,
        CTX,
      )
      .then(
        (res) => res.status,
        (error: Error) => error.message,
      );
    assert.ok(
      failed === 500 || failed === "connection reset mid-body",
      `a failed read answered ${String(failed)}`,
    );
    const put = await dataApi.fetch(
      new Request(`https://d${PATH}`, {
        method: "PUT",
        headers: { [TOKEN]: SECRET },
        body: "{}",
      }),
      env as never,
      CTX,
    );
    assert.notEqual(put.status, 200);
  });

  test("a chain core that cannot repair headers, or fails to, answers 503 and names no internals", async () => {
    const answer = async (
      store: Record<string, unknown>,
      method: "GET" | "POST",
    ) => {
      const res = await call(
        method,
        "",
        method === "POST" ? { headers: [header(BASE + 1)] } : undefined,
        SECRET,
        { CHAIN_DETAIL_SYNC_SECRET: SECRET, CHAIN_CORE_STORE: store },
      );
      return { status: res.status, body: await res.json() };
    };
    // A core bound without the repair (an older store): no route.
    for (const method of ["GET", "POST"] as const)
      assert.deepEqual(await answer({ write: async () => ({}) }, method), {
        status: 503,
        body: { error: "no chain core bound for this route" },
      });
    const failing = (error: unknown) => ({
      write: async () => ({}),
      headersPending: async () => {
        throw error;
      },
      repairHeaders: async () => {
        throw error;
      },
    });
    assert.deepEqual(
      await answer(failing(new Error("pool exhausted")), "GET"),
      {
        status: 503,
        body: { error: "header page read failed" },
      },
    );
    for (const error of [new Error("connection reset"), "not an Error"])
      assert.deepEqual(await answer(failing(error), "POST"), {
        status: 503,
        body: { error: "header repair failed" },
      });
  });
});

describe("the header body and query parsers", () => {
  test("a well-formed body is lower-cased hashes and the authors as sent", () => {
    const upper = `0x${"AB".repeat(32)}`;
    assert.deepEqual(
      parseChainCoreHeaders({
        headers: [
          header(5, { block_hash: upper, parent_hash: upper }),
          header(6, { author: null }),
        ],
      }),
      [
        header(5, {
          block_hash: upper.toLowerCase(),
          parent_hash: upper.toLowerCase(),
        }),
        header(6, { author: null }),
      ],
    );
  });

  test("every malformed body is refused whole, with its reason", () => {
    for (const [body, reason] of [
      [null, /at least one header/],
      [{ headers: {} }, /at least one header/],
      [
        { headers: Array.from({ length: 513 }, (_, i) => header(i + 1)) },
        /at most 512/,
      ],
      [{ headers: [7] }, /entries must be objects/],
      [{ headers: [header(-1)] }, /block_number must be an index/],
      [{ headers: [header(1, { block_hash: "0x12" })] }, /block_hash must be/],
      [{ headers: [header(1, { parent_hash: null })] }, /parent_hash must be/],
      [
        { headers: [header(1, { author: "not an address" })] },
        /author must be/,
      ],
      [{ headers: [header(1), header(1)] }, /named twice/],
    ] as const)
      assert.match(String(parseChainCoreHeaders(body)), reason);
  });

  test("the pending query defaults to the newest block and a 256-block page", () => {
    const parse = (query: string) =>
      parseHeadersPendingQuery(new URL(`https://d${PATH}${query}`));
    assert.deepEqual(parse(""), { below: null, limit: 256 });
    assert.deepEqual(parse("?below=12&limit=3"), { below: 12, limit: 3 });
    assert.match(String(parse("?below=1e3")), /below must be a block number/);
  });
});

describe("the workers/api.ts proxy", () => {
  test("forwards the GET and the POST, and refuses any other method", async () => {
    const seen: string[] = [];
    const proxied = {
      DATA_API: {
        async fetch(request: Request) {
          seen.push(`${request.method} ${new URL(request.url).pathname}`);
          return new Response("{}", {
            headers: { "content-type": "application/json" },
          });
        },
      },
    } as never;
    for (const method of ["GET", "POST"])
      assert.equal(
        (
          await handleRequest(
            new Request(`https://api.metagraph.sh${PATH}`, {
              method,
              headers: { [TOKEN]: SECRET },
              ...(method === "POST" ? { body: "{}" } : {}),
            }),
            proxied,
            {} as never,
          )
        ).status,
        200,
      );
    assert.deepEqual(seen, [`GET ${PATH}`, `POST ${PATH}`]);
    const put = await handleRequest(
      new Request(`https://api.metagraph.sh${PATH}`, {
        method: "PUT",
        body: "{}",
      }),
      proxied,
      {} as never,
    );
    assert.equal(put.status, 405);
  });
});
