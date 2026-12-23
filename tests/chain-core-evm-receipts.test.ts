// The chain core's EVM receipt repair (migration 0150), end to end through
// workers/data-api.ts over a real chain core, plus the workers/api.ts proxy
// and the body parser in src/chain-core-evm-receipts.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test } from "vitest";
import {
  chainCoreReceiptsPending,
  createPgChainCore,
  repairChainCoreReceipts,
  type ChainCoreTransaction,
} from "../src/chain-core-pg.ts";
import {
  CHAIN_CORE_RECEIPT_BATCH,
  CHAIN_CORE_RECEIPT_ROWS,
  parseChainCoreReceipts,
} from "../src/chain-core-evm-receipts.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import dataApi from "../workers/data-api.ts";
import { handleRequest } from "../workers/api.ts";

const SECRET = "test-chain-detail-sync-secret";
const TOKEN = "x-chain-detail-sync-token";
const PATH = "/api/v1/internal/chain-detail-sync/evm-receipts";
const CTX = { waitUntil: () => undefined } as never;
const BASE = 9_442_650;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
/** The transaction of block BASE + i at event `e`. */
const tx = (i: number, e: number) => hash(1_000_000 + i * 100 + e);
const bloom = (byte: string) => `0x${byte.repeat(256)}`;
const bytes = (hex: string) => [Array.from(Buffer.from(hex.slice(2), "hex"))];

// Blocks BASE..BASE+4: two transactions, none, one, one the producer posted
// with its receipt, and one whose hash no decode reads.
const TRANSACTIONS: Record<number, number[]> = {
  0: [1, 3],
  1: [],
  2: [2],
  3: [1],
  4: [0],
};

let db: PGlite;
let env: Record<string, unknown>;
const over = (query: PGlite["query"]): ChainCoreTransaction => ({
  query: async (text, values = []) =>
    (await query(toPositionalPlaceholders(text), values)).rows as never,
});

beforeEach(async () => {
  db = new PGlite();
  for (const name of [
    "0057_chain_core.sql",
    "0058_chain_core_reads.sql",
    "0059_chain_core_block_time.sql",
    "0067_chain_core_block_headers.sql",
    "0118_chain_core_evm_transactions.sql",
  ])
    await db.exec(
      readFileSync(
        new URL(`../migrations/postgres/${name}`, import.meta.url),
        "utf8",
      ),
    );
  // Of 0150, the index the pending page walks.
  await db.exec(
    /CREATE INDEX evm_transactions_unread[^;]*;/.exec(
      readFileSync(
        new URL(
          "../migrations/postgres/0150_chain_account_event_refill.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    )![0],
  );
  const core = createPgChainCore(
    {
      transaction: (callback) =>
        db.transaction((t) => callback(over(t.query.bind(t) as never))),
    },
    () => undefined,
  );
  await core.write("finney", {
    blockRows: Object.keys(TRANSACTIONS).map((i) => ({
      block_number: BASE + Number(i),
      block_hash: hash(BASE + Number(i)),
      spec_version: 487,
      observed_at: 1_793_500_000_000 + Number(i) * 12_000,
    })),
    extrinsicRows: [],
    chainEventRows: Object.entries(TRANSACTIONS).flatMap(([i, events]) =>
      [0, 1, 2, 3].map((e) => ({
        block_number: BASE + Number(i),
        event_index: e,
        pallet: events.includes(e) ? "Ethereum" : "System",
        method: events.includes(e) ? "Executed" : "Remarked",
        args: JSON.stringify(
          events.includes(e)
            ? {
                transaction_hash:
                  i === "4"
                    ? "0x12"
                    : i === "2"
                      ? tx(2, e)
                      : bytes(tx(Number(i), e)),
              }
            : [],
        ),
        phase: "Finalization",
        extrinsic_index: null,
        observed_at: 1_793_500_000_000,
      })),
    ),
    accountEventRows: [],
    evmReceiptRows: [
      {
        block_number: BASE + 3,
        event_index: 1,
        transaction_hash: tx(3, 1),
        gas_used: 21_000,
        logs_bloom: bloom("00"),
      },
    ],
  });
  env = { CHAIN_DETAIL_SYNC_SECRET: SECRET, CHAIN_CORE_STORE: core };
});

const call = (
  method: "GET" | "POST",
  query = "",
  body?: unknown,
  bound = env,
  token = SECRET,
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

const receipt = (i: number, e: number, gas: number, byte = "0f") => ({
  event_index: e,
  transaction_hash: tx(i, e),
  gas_used: gas,
  logs_bloom: bloom(byte),
});
const block = (
  i: number,
  evm_receipts: unknown[],
  fields: Record<string, unknown> = {},
) => ({
  block_number: BASE + i,
  block_hash: hash(BASE + i),
  evm_receipts,
  ...fields,
});
const stored = async () =>
  (
    await db.query(
      `SELECT block_number::int AS n, event_index AS e, gas_used::int AS gas, left(encode(logs_bloom, 'hex'), 2) AS bloom
       FROM chain.evm_transactions ORDER BY 1, 2`,
    )
  ).rows;

describe("the EVM receipt repair route", () => {
  test("pages the blocks that lack a receipt with every transaction they hold, then fills them", async () => {
    const page = await call("GET", "?limit=1");
    assert.equal(page.status, 200);
    assert.deepEqual(await page.json(), {
      ok: true,
      blocks: [
        {
          block_number: BASE + 2,
          block_hash: hash(BASE + 2),
          transactions: [{ event_index: 2, transaction_hash: tx(2, 2) }],
        },
      ],
      next: BASE + 2,
    });
    const rest = await call("GET", `?limit=2&below=${BASE + 2}`);
    assert.deepEqual(await rest.json(), {
      ok: true,
      blocks: [
        {
          block_number: BASE,
          block_hash: hash(BASE),
          transactions: [
            { event_index: 1, transaction_hash: tx(0, 1) },
            { event_index: 3, transaction_hash: tx(0, 3) },
          ],
        },
      ],
      next: null,
    });

    const posted = await call("POST", "", {
      blocks: [
        block(2, [receipt(2, 2, 60_606)]),
        block(0, [receipt(0, 1, 21_000), receipt(0, 3, 37_989, "a0")]),
      ],
    });
    assert.equal(posted.status, 200);
    assert.deepEqual(await posted.json(), { ok: true, repaired: 3 });
    assert.deepEqual(await stored(), [
      { n: BASE, e: 1, gas: 21_000, bloom: "0f" },
      { n: BASE, e: 3, gas: 37_989, bloom: "a0" },
      { n: BASE + 2, e: 2, gas: 60_606, bloom: "0f" },
      { n: BASE + 3, e: 1, gas: 21_000, bloom: "00" },
    ]);
    // Nothing is left to ask for, and the same post changes nothing.
    assert.deepEqual(await (await call("GET")).json(), {
      ok: true,
      blocks: [],
      next: null,
    });
    const again = await call("POST", "", {
      blocks: [block(2, [receipt(2, 2, 60_606)])],
    });
    assert.deepEqual(await again.json(), { ok: true, repaired: 0 });
  });

  test("a block with a transaction no hash is read for is not offered", async () => {
    // A second Executed event the index could not hold: its block's receipts
    // would not pair by position.
    await db.query(
      `UPDATE chain.events SET args = '{"transaction_hash": "0x12"}'
       WHERE block_number = $1 AND event_index = 3`,
      [BASE],
    );
    const page = (await (await call("GET")).json()) as {
      blocks: { block_number: number }[];
    };
    assert.deepEqual(
      page.blocks.map((entry) => entry.block_number),
      [BASE + 2],
    );
  });

  test("a disagreement with what the core holds is a 409 naming the block, and writes nothing", async () => {
    const before = await stored();
    const good = block(2, [receipt(2, 2, 60_606)]);
    for (const [entry, reason] of [
      [
        block(0, [receipt(0, 1, 1)], { block_hash: hash(5) }),
        `block ${BASE} is held with a different hash`,
      ],
      [block(9, [receipt(9, 1, 1)]), `block ${BASE + 9} is not held`],
      [
        block(0, [receipt(9, 1, 1)]),
        `block ${BASE} holds no such EVM transaction`,
      ],
      [
        block(0, [{ ...receipt(0, 1, 1), event_index: 3 }]),
        `block ${BASE} holds the EVM transaction at another position`,
      ],
      [
        block(3, [receipt(3, 1, 21_001, "00")]),
        `block ${BASE + 3} holds a different receipt`,
      ],
      [
        block(3, [receipt(3, 1, 21_000, "01")]),
        `block ${BASE + 3} holds a different receipt`,
      ],
    ] as const) {
      const res = await call("POST", "", { blocks: [good, entry] });
      assert.equal(res.status, 409, reason);
      assert.deepEqual(await res.json(), { error: reason });
    }
    assert.deepEqual(await stored(), before);
  });

  test("refuses a bad token, body or query, and answers 503 where the core cannot", async () => {
    assert.equal((await call("GET", "", undefined, env, "wrong")).status, 401);
    for (const query of ["?below=-1", "?limit=0", "?limit=257", "?limit=513"])
      assert.equal((await call("GET", query)).status, 400, query);
    assert.equal((await call("POST", "", { blocks: [] })).status, 400);
    const bound = (store: Record<string, unknown> | undefined) => ({
      CHAIN_DETAIL_SYNC_SECRET: SECRET,
      ...(store ? { CHAIN_CORE_STORE: store } : {}),
    });
    const body = { blocks: [block(2, [receipt(2, 2, 1)])] };
    const failing = {
      receiptsPending: () => Promise.reject(new Error("relation missing")),
      // A store may throw what is not an Error.
      repairReceipts: () => Promise.reject("connection lost"),
    };
    for (const [store, error] of [
      [undefined, "no chain core bound for this route"],
      [
        { receiptsPending: () => undefined },
        "no chain core bound for this route",
      ],
    ] as const)
      for (const method of ["GET", "POST"] as const) {
        const res = await call(
          method,
          "",
          method === "POST" ? body : undefined,
          bound(store),
        );
        assert.equal(res.status, 503);
        assert.deepEqual(await res.json(), { error });
      }
    const read = await call("GET", "", undefined, bound(failing));
    assert.deepEqual(
      [read.status, await read.json()],
      [503, { error: "receipt page read failed" }],
    );
    const write = await call("POST", "", body, bound(failing));
    assert.deepEqual(
      [write.status, await write.json()],
      [503, { error: "receipt repair failed" }],
    );
  });

  test("the public worker passes both methods to the data worker", async () => {
    const seen: string[] = [];
    for (const method of ["GET", "POST"] as const) {
      const res = await handleRequest(
        new Request(`https://api.metagraph.sh${PATH}?limit=1`, {
          method,
          headers: { [TOKEN]: SECRET },
          ...(method === "POST" ? { body: "{}" } : {}),
        }),
        {
          DATA_API: {
            fetch: (request: Request) => {
              seen.push(`${request.method} ${new URL(request.url).pathname}`);
              return Promise.resolve(Response.json({ ok: true }));
            },
          },
        } as never,
        CTX,
      );
      assert.equal(res.status, 200);
    }
    assert.deepEqual(seen, [`GET ${PATH}`, `POST ${PATH}`]);
  });
});

describe("the store's own bounds", () => {
  const none: ChainCoreTransaction = {
    query: () => Promise.reject(new Error("no query is made")),
  };
  test("a page size or a batch past the bound is refused, and nothing posted is no query", async () => {
    for (const limit of [0, 1.5, CHAIN_CORE_RECEIPT_BATCH + 1])
      await assert.rejects(
        chainCoreReceiptsPending(none, "finney", null, limit),
        /page size out of range/,
      );
    assert.deepEqual(await repairChainCoreReceipts(none, "finney", []), {
      repaired: 0,
    });
    await assert.rejects(
      repairChainCoreReceipts(
        none,
        "finney",
        Array.from({ length: CHAIN_CORE_RECEIPT_ROWS + 1 }, () => ({
          block_number: 1,
          block_hash: hash(1),
          ...receipt(0, 1, 1),
        })),
      ),
      /too many receipts/,
    );
  });
});

describe("the repair body", () => {
  test("is read whole, its hashes in lower case", () => {
    const upper = (text: string) => `0x${text.slice(2).toUpperCase()}`;
    const one = receipt(0, 1, 21_000, "ab");
    assert.deepEqual(
      parseChainCoreReceipts({
        blocks: [
          block(
            0,
            [
              {
                ...one,
                transaction_hash: upper(one.transaction_hash),
                logs_bloom: upper(one.logs_bloom),
              },
            ],
            { block_hash: upper(hash(BASE)) },
          ),
        ],
      }),
      [{ block_number: BASE, block_hash: hash(BASE), ...one }],
    );
  });

  test("is refused with the reason", () => {
    const good = receipt(0, 1, 1);
    const cases: [unknown, RegExp][] = [
      [null, /body must be/],
      [[], /body must be/],
      [{ blocks: {} }, /body must be/],
      [
        {
          blocks: Array.from({ length: CHAIN_CORE_RECEIPT_BATCH + 1 }, () => 1),
        },
        /at most 256 blocks/,
      ],
      [{ blocks: [1] }, /entries must be objects/],
      [{ blocks: [block(0, [good], { block_number: -1 })] }, /block_number/],
      [{ blocks: [block(0, [good], { block_hash: "0x1" })] }, /block_hash/],
      [{ blocks: [block(0, [good], { block_hash: 1 })] }, /block_hash/],
      [
        { blocks: [block(0, [good]), block(0, [good])] },
        /block is named twice/,
      ],
      [{ blocks: [block(0, [])] }, /at least one receipt/],
      [{ blocks: [block(0, null as never)] }, /at least one receipt/],
      [{ blocks: [block(0, [null])] }, /evm_receipts\[\] entries/],
      [{ blocks: [block(0, [{ ...good, event_index: "1" }])] }, /event_index/],
      [
        { blocks: [block(0, [{ ...good, transaction_hash: null }])] },
        /transaction_hash/,
      ],
      [
        { blocks: [block(0, [{ ...good, transaction_hash: "0x" }])] },
        /transaction_hash/,
      ],
      [{ blocks: [block(0, [{ ...good, gas_used: 1.5 }])] }, /gas_used/],
      [{ blocks: [block(0, [{ ...good, logs_bloom: 1 }])] }, /logs_bloom/],
      [{ blocks: [block(0, [{ ...good, logs_bloom: "0x" }])] }, /logs_bloom/],
      [{ blocks: [block(0, [good, good])] }, /transaction is named twice/],
      [
        {
          blocks: [
            block(
              0,
              Array.from({ length: CHAIN_CORE_RECEIPT_ROWS + 1 }, (_, i) => ({
                ...good,
                event_index: i,
                transaction_hash: hash(i),
              })),
            ),
          ],
        },
        /at most 20000 receipts/,
      ],
    ];
    for (const [body, reason] of cases)
      assert.match(String(parseChainCoreReceipts(body)), reason);
  });
});
