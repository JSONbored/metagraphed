// An account's counterparties from the chain core's transfer spans
// (src/chain-core-counterparties.ts, migrations 0105 and 0111), held to the
// card the account feed's newest 5,000 Transfer rows give through
// buildCounterparties: the span the cap falls in, the blocks below the first
// whole span, self-transfers, transfers naming no other side, transfers with
// no amount, ties at the card's edge, and every case the spans must decline.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, describe, test, vi } from "vitest";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import type { ChainCoreRows } from "../src/chain-core-pg.ts";
import type { ChainViewsStore } from "../src/chain-core-read.ts";
import {
  loadAccountCounterpartiesKeyed,
  readAccountCounterpartiesKeyed,
} from "../src/chain-core-counterparties.ts";
import {
  loadAccountCounterpartiesColdTier,
  loadAccountCounterpartiesRead,
} from "../src/account-feeds-cold-tier.ts";
import { loadIndexedAccountFeedPage } from "../src/indexed-account-feeds.ts";
import {
  buildCounterparties,
  COUNTERPARTIES_SCAN_CAP,
} from "../src/counterparties.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import { currentChainCoreWindowAnswerGeneration } from "../src/chain-core-window.ts";
import { accountIndexKey } from "../src/archive-account-index.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { migrationBatches } from "./helpers/migration-sql.ts";

const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const MIGRATIONS = [
  "0057_chain_core.sql",
  "0058_chain_core_reads.sql",
  "0059_chain_core_block_time.sql",
  "0064_chain_core_extrinsic_keys.sql",
  "0065_chain_core_extrinsic_keys_fill.sql",
  "0067_chain_core_block_headers.sql",
  "0068_chain_core_account_keys.sql",
  "0093_chain_core_account_rollups.sql",
  "0105_chain_core_transfer_pairs.sql",
  "0111_chain_core_transfer_pair_account_keys.sql",
];

/** Mid-span, so the window's first 600 blocks are below its first whole
 * 1,000-block span. */
const BASE = 9_700_400;
const BLOCKS = 2800;
const T0 = Date.parse("2026-10-01T00:00:00Z");
const STEP = 12_000;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const key = (fill: number) => encodeAccountId32(new Uint8Array(32).fill(fill))!;
/** Two transfers a block: the cap falls below the first whole span. */
const A = key(1);
/** Three a block: the cap falls inside a whole span. */
const C = key(2);
/** Thirty one-TAO transfers in one block: every counterparty ties. */
const D = key(3);
/** One transfer, to itself. */
const E = key(4);
const UNKNOWN = key(9);
const PEERS = Array.from({ length: 25 }, (_, k) => key(10 + k));
const TIES = Array.from({ length: 30 }, (_, k) => key(60 + k));
const NOISE = key(100);

type Row = Record<string, unknown>;
type Event = [pallet: string, method: string, fields: Row];

const transfer = (
  from: string | null,
  to: string | null,
  amount: string | null,
): Event => [
  "Balances",
  "Transfer",
  { hotkey: from, coldkey: to, amount_tao: amount },
];

/** Block BASE + i. A sends one transfer (to itself every 17th block, naming no
 * recipient every 19th, with no amount every 13th) and receives one; C sends
 * two and receives one; A stakes; a stranger pays a peer. */
function events(i: number): Event[] {
  const out: Event[] = [
    i % 17 === 0
      ? transfer(A, A, "1")
      : i % 19 === 0
        ? transfer(A, null, "2")
        : transfer(
            A,
            PEERS[i % 25]!,
            i % 13 === 0 ? null : String((i % 9) / 2),
          ),
    transfer(PEERS[(i * 7) % 25]!, A, String(((i * 5) % 11) / 4)),
    transfer(C, PEERS[(i + 3) % 25]!, String((i % 5) / 2)),
    transfer(PEERS[(i * 3) % 25]!, C, "0.25"),
    transfer(C, PEERS[(i * 11) % 25]!, i % 7 === 0 ? null : "1.5"),
    [
      "SubtensorModule",
      "StakeAdded",
      { coldkey: A, hotkey: NOISE, netuid: 1, amount_tao: "4" },
    ],
    transfer(NOISE, PEERS[i % 25]!, "3"),
  ];
  if (i === BLOCKS - 2) out.push(transfer(E, E, "1"));
  if (i === BLOCKS - 1) for (const tie of TIES) out.push(transfer(D, tie, "1"));
  return out;
}

function range(from: number, to: number): ChainCoreRows {
  const merged: ChainCoreRows = {
    blockRows: [],
    extrinsicRows: [],
    chainEventRows: [],
    accountEventRows: [],
  };
  for (let i = from; i <= to; i += 1) {
    const n = BASE + i;
    const at = T0 + i * STEP;
    const list = events(i);
    merged.blockRows.push({
      block_number: n,
      block_hash: hash(n),
      spec_version: 497,
      observed_at: at + 900,
    });
    merged.extrinsicRows.push({
      block_number: n,
      extrinsic_index: 0,
      extrinsic_hash: hash(n * 10),
      signer: null,
      call_module: "Timestamp",
      call_function: "set",
      success: true,
      fee_tao: "0",
      tip_tao: "0",
      call_args: JSON.stringify([{ name: "now", value: at }]),
      observed_at: at,
    });
    merged.chainEventRows.push(
      ...list.map(([pallet, method], e) => ({
        block_number: n,
        event_index: e,
        pallet,
        method,
        args: "[]",
        phase: "ApplyExtrinsic",
        extrinsic_index: 0,
        observed_at: at,
      })),
    );
    merged.accountEventRows.push(
      ...list.map(([, method, fields], e) => ({
        block_number: n,
        event_index: e,
        extrinsic_index: 0,
        event_kind: method,
        hotkey: null,
        coldkey: null,
        netuid: null,
        uid: null,
        amount_tao: null,
        alpha_amount: null,
        observed_at: at,
        ...fields,
      })),
    );
  }
  return merged;
}

let db: PGlite;
const sent: string[] = [];
const store: ChainViewsStore = {
  query: async <R>(text: string, values: unknown[] = []) => {
    sent.push(text);
    return (await db.query<R>(toPositionalPlaceholders(text), values)).rows;
  },
};
/** The native deployment: projections on, the core bound, no retained copy. */
const env = {
  NATIVE_PROJECTIONS: "enabled",
  NATIVE_CHAIN_READ_STORE: { store },
};

/** An archive object holding `value`, as the bucket's get gives one. */
const stored = (value: unknown) => {
  const body = JSON.stringify(value);
  return { size: body.length, etag: "e", json: async () => JSON.parse(body) };
};

/** The deployment with an archive whose account_events selection holds
 * blocks `first` to `first + 99`, and nothing else. */
function archived(first: number) {
  const generation = "a".repeat(64);
  const root = `metagraph/indexed-history/v1/mainnet/account_events/generations/${generation}`;
  const selection = stored({
    version: 1,
    network: "mainnet",
    table: "account_events",
    generation,
    firstBlock: first,
    lastBlock: first + 99,
    blockManifest: { key: `${root}/block-manifest.json`, etag: "e", bytes: 1 },
  });
  return {
    ...env,
    METAGRAPH_ARCHIVE: {
      get: async (key: string) =>
        key ===
        "metagraph/indexed-history/v1/mainnet/account_events/current.json"
          ? selection
          : null,
    },
  };
}

/** The deployment with an archive whose account index holds one partition,
 * blocks `first` to `first + 99`, and nothing else. */
function indexed(first: number) {
  const index = stored({
    version: 1,
    network: "mainnet",
    partitions: [
      {
        partition: 0,
        firstBlock: first,
        lastBlock: first + 99,
        manifest: { key: "m", etag: "e", bytes: 1 },
      },
    ],
    groups: [],
  });
  return {
    ...env,
    METAGRAPH_ARCHIVE: {
      get: async (key: string) =>
        key === accountIndexKey("mainnet") ? index : null,
    },
  };
}

/** The card the account feed's rows give: what the route answered before. */
async function fromRows(ss58: string, limit?: number) {
  const rows = await loadIndexedAccountFeedPage(
    env,
    (["hotkey", "coldkey"] as const).map((side) => ({
      side,
      account: ss58,
      kind: "Transfer",
    })),
    COUNTERPARTIES_SCAN_CAP,
  );
  return buildCounterparties(rows, ss58, { limit });
}

beforeAll(async () => {
  db = new PGlite();
  for (const file of MIGRATIONS)
    for (const part of migrationBatches(sql(file))) await db.exec(part);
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
  for (let at = 0; at < BLOCKS; at += 200)
    await core.write("finney", range(at, at + 199));
});

afterAll(async () => {
  await db.close();
});

afterEach(() => resetModuleState());

/** Run `body` with the core's account index reaching genesis, then put it
 * back. */
async function fromGenesis(body: () => Promise<void>) {
  await db.exec("BEGIN");
  try {
    await db.exec(
      "UPDATE chain.coverage SET complete_from = 0 WHERE family = 'account_events'",
    );
    await body();
  } finally {
    await db.exec("ROLLBACK");
  }
}

describe("an account's counterparties from its transfer spans", () => {
  test.each([
    ["the cap falls below the first whole span", A],
    ["the cap falls inside a whole span", C],
  ])("%s: the rows' card, without the rows' walk", async (_name, account) => {
    for (const limit of [1, 5, 20, 100, undefined]) {
      sent.length = 0;
      const keyed = await loadAccountCounterpartiesKeyed(env, account, limit);
      assert.ok(keyed, "the spans answer a card the window fills");
      assert.ok(
        sent.every((text) => !text.includes("account_event_rows")),
        "the feed's view was read",
      );
      assert.ok(sent.length <= 3, `${sent.length} statements`);
      assert.deepEqual(keyed, await fromRows(account, limit));
      assert.deepEqual(
        await loadAccountCounterpartiesColdTier(env as never, account, {
          limit,
        }),
        keyed,
      );
    }
  });

  test("the cards say something: capped, every skip counted, flows both ways", async () => {
    const a = (await loadAccountCounterpartiesKeyed(env, A, 100))!;
    assert.equal(a.transfers_scanned, COUNTERPARTIES_SCAN_CAP);
    assert.equal(a.scan_capped, true);
    assert.equal(a.counterparty_count, 25);
    assert.ok(a.total_sent_tao > 0 && a.total_received_tao > 0);
    const c = (await loadAccountCounterpartiesKeyed(env, C, 100))!;
    assert.equal(c.transfers_scanned, COUNTERPARTIES_SCAN_CAP);
    // The cap's row is part-way through a block: 1,666 blocks and two of the
    // next block's three transfers.
    const rows = await loadIndexedAccountFeedPage(
      env,
      (["hotkey", "coldkey"] as const).map((side) => ({
        side,
        account: C,
        kind: "Transfer",
      })),
      COUNTERPARTIES_SCAN_CAP,
    );
    assert.equal(rows?.at(-1)?.block_number, BASE + BLOCKS - 1667);
  });

  test("short of the cap above a floor nothing else holds below, the spans answer the rows' window", async () => {
    const peer = PEERS[3]!;
    // No archive, and an archive whose rows are all above the floor.
    for (const bound of [env, archived(BASE + 100), indexed(BASE + 100)]) {
      sent.length = 0;
      const before = currentChainCoreWindowAnswerGeneration();
      const keyed = await loadAccountCounterpartiesKeyed(bound, peer, 20);
      assert.ok(keyed, "the window answers");
      assert.ok(
        currentChainCoreWindowAnswerGeneration() > before,
        "labelled as the feed labels its window answer",
      );
      assert.ok(
        sent.every((text) => !text.includes("account_event_rows")),
        "the feed's view was read",
      );
      assert.ok(sent.length <= 3, `${sent.length} statements`);
      assert.ok(
        keyed.transfers_scanned > 0 &&
          keyed.transfers_scanned < COUNTERPARTIES_SCAN_CAP,
      );
      assert.equal(keyed.scan_capped, false);
      assert.deepEqual(keyed, await fromRows(peer, 20));
      assert.deepEqual(
        await loadAccountCounterpartiesColdTier(bound as never, peer, {
          limit: 20,
        }),
        keyed,
      );
    }
    // An account the core has never seen: the window holds none of its rows.
    const unknown = await loadAccountCounterpartiesKeyed(env, UNKNOWN, 20);
    assert.equal(unknown?.counterparty_count, 0);
    assert.deepEqual(unknown, await fromRows(UNKNOWN, 20));
  });

  test("short of the cap with the archive holding rows below the floor, the spans decline and the rows answer", async () => {
    const peer = PEERS[3]!;
    for (const bound of [archived(100), indexed(100)]) {
      const before = currentChainCoreWindowAnswerGeneration();
      assert.equal(
        await loadAccountCounterpartiesKeyed(bound, peer, 20),
        undefined,
      );
      assert.equal(
        await loadAccountCounterpartiesKeyed(bound, UNKNOWN, 20),
        undefined,
      );
      assert.equal(currentChainCoreWindowAnswerGeneration(), before);
      assert.deepEqual(
        await loadAccountCounterpartiesColdTier(bound as never, peer, {
          limit: 20,
        }),
        await fromRows(peer, 20),
      );
    }
    // A capped card never asks: the archive's rows are below the cap.
    assert.deepEqual(
      await loadAccountCounterpartiesKeyed(archived(100), A, 20),
      await fromRows(A, 20),
    );
    // An archive that cannot say what it holds declines, and says why.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const broken = {
        ...env,
        METAGRAPH_ARCHIVE: {
          get: async () => {
            throw new Error("archive unreachable");
          },
        },
      };
      assert.equal(
        await loadAccountCounterpartiesKeyed(broken, peer, 20),
        undefined,
      );
      assert.equal(
        JSON.parse(String(error.mock.calls[0]![0])).reason,
        "archive unreachable",
      );
    } finally {
      error.mockRestore();
    }
  });

  test("from genesis, any account's card: ties at the edge, self-transfers only, never seen", async () => {
    await fromGenesis(async () => {
      for (const [account, limits] of [
        [PEERS[3]!, [1, 2, 100]],
        [D, [1, 5, 29, 30, 100]],
        [E, [20]],
        [UNKNOWN, [20]],
        [A, [7]],
      ] as const)
        for (const limit of limits) {
          const keyed = await loadAccountCounterpartiesKeyed(
            env,
            account,
            limit,
          );
          assert.ok(keyed);
          assert.deepEqual(keyed, await fromRows(account, limit));
        }
      const e = (await loadAccountCounterpartiesKeyed(env, E, 20))!;
      assert.equal(e.transfers_scanned, 1);
      assert.equal(e.counterparty_count, 0);
      // Thirty ties, the card shows five, in address order.
      const d = (await loadAccountCounterpartiesKeyed(env, D, 5))!;
      assert.equal(d.counterparty_count, 30);
      assert.deepEqual(
        d.counterparties.map((party) => party.address),
        [...TIES].sort().slice(0, 5),
      );
    });
  });

  test("a fill that has not folded the blocks read declines", async () => {
    await db.exec(
      `INSERT INTO chain.transfer_pair_fill VALUES ('finney', ${BASE}, ${BASE + 2000}, ${BASE + 1500})`,
    );
    try {
      assert.equal(await loadAccountCounterpartiesKeyed(env, C, 20), undefined);
      assert.equal(await loadAccountCounterpartiesKeyed(env, A, 20), undefined);
      assert.deepEqual(
        await loadAccountCounterpartiesColdTier(env as never, A, { limit: 20 }),
        await fromRows(A, 20),
      );
    } finally {
      await db.exec("DELETE FROM chain.transfer_pair_fill");
    }
    // Folded down past the cap's span: it answers.
    await db.exec(
      `INSERT INTO chain.transfer_pair_fill VALUES ('finney', ${BASE}, ${BASE + 2000}, ${BASE + 500})`,
    );
    try {
      assert.deepEqual(
        await loadAccountCounterpartiesKeyed(env, C, 20),
        await fromRows(C, 20),
      );
    } finally {
      await db.exec("DELETE FROM chain.transfer_pair_fill");
    }
  });

  test("a span group with an amount it cannot apportion declines", async () => {
    await db.exec("BEGIN");
    try {
      await db.exec(
        "UPDATE chain.transfer_pair_spans SET amount_rao = -1 WHERE NOT valued " +
          `AND sender = (SELECT account FROM chain.accounts WHERE ss58 = '${A}')`,
      );
      assert.equal(await loadAccountCounterpartiesKeyed(env, A, 20), undefined);
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  test("a window it cannot read, a counterparty it cannot name, or a failed read declines", async () => {
    const answering = (rows: Row[]): ChainViewsStore => ({
      query: async <R>() => rows as unknown as R[],
    });
    const at = (over: Row) => ({
      NATIVE_CHAIN_READ_STORE: { store: answering([over]) },
    });
    // No coverage record, and a record whose floor is past its head.
    for (const bound of [
      { NATIVE_CHAIN_READ_STORE: { store: answering([]) } },
      at({ floor: 10, head: 5 }),
      at({ floor: "x", head: 5 }),
      at({ floor: 0, head: "x" }),
      {},
    ])
      assert.equal(
        await loadAccountCounterpartiesKeyed(bound, A, 20),
        undefined,
      );
    // A core that has never decoded a Transfer, and an account with no
    // transfer spans, from genesis: nothing.
    for (const kinds of ["", "3"])
      assert.deepEqual(
        await loadAccountCounterpartiesKeyed(
          at({ floor: 0, head: 5, account: "1", kinds }),
          A,
          undefined,
        ),
        buildCounterparties([], A),
      );
    // The names the card shows must all resolve.
    const unnamed: ChainViewsStore = {
      query: async <R>(text: string, values: unknown[] = []) =>
        text.includes("a.account = ANY(") ? [] : store.query<R>(text, values),
    };
    assert.equal(
      await loadAccountCounterpartiesKeyed(
        { NATIVE_CHAIN_READ_STORE: { store: unnamed } },
        A,
        20,
      ),
      undefined,
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failing: ChainViewsStore = {
        query: async () => {
          throw new Error("canceling statement due to statement timeout");
        },
      };
      assert.equal(
        await loadAccountCounterpartiesKeyed(
          { NATIVE_CHAIN_READ_STORE: { store: failing } },
          A,
          20,
        ),
        undefined,
      );
      assert.deepEqual(JSON.parse(String(error.mock.calls[0]![0])), {
        event: "chain-core-counterparties",
        ok: false,
        reason: "canceling statement due to statement timeout",
      });
      // A driver that throws something other than an Error says what.
      const odd: ChainViewsStore = {
        query: async () => {
          throw "connection reset";
        },
      };
      assert.equal(
        await loadAccountCounterpartiesKeyed(
          { NATIVE_CHAIN_READ_STORE: { store: odd } },
          A,
          20,
        ),
        undefined,
      );
      assert.equal(
        JSON.parse(String(error.mock.calls[1]![0])).reason,
        "connection reset",
      );
    } finally {
      error.mockRestore();
    }
  });
});

/** The newest scanned row's time, as the rows give it: what the transfer
 * feed stamps its newest row with. */
async function newestRowIso(ss58: string) {
  const rows = await loadIndexedAccountFeedPage(
    env,
    (["hotkey", "coldkey"] as const).map((side) => ({
      side,
      account: ss58,
      kind: "Transfer",
    })),
    COUNTERPARTIES_SCAN_CAP,
  );
  assert.ok(rows?.length, "the rows hold a transfer");
  const newest = Math.max(...rows!.map((row) => Number(row.observed_at)));
  return new Date(newest).toISOString();
}

describe("the card's freshness", () => {
  test("the spans stamp the newest scanned transfer's time, as the rows do", async () => {
    for (const account of [A, C]) {
      const read = await readAccountCounterpartiesKeyed(env, account, 20);
      assert.ok(read, "the spans answer");
      // Both send a transfer in the window's newest block.
      assert.equal(
        read.generatedAt,
        new Date(T0 + (BLOCKS - 1) * STEP).toISOString(),
      );
      assert.equal(read.generatedAt, await newestRowIso(account));
      assert.deepEqual(
        read.data,
        await loadAccountCounterpartiesKeyed(env, account, 20),
      );
      assert.deepEqual(
        await loadAccountCounterpartiesRead(env as never, account, {
          limit: 20,
        }),
        read,
      );
    }
  });

  test("where the spans decline, the rows stamp their newest row's time", async () => {
    const peer = PEERS[3]!;
    const bound = archived(100);
    assert.equal(
      await readAccountCounterpartiesKeyed(bound, peer, 20),
      undefined,
    );
    const read = await loadAccountCounterpartiesRead(bound as never, peer, {
      limit: 20,
    });
    assert.ok(read?.generatedAt, "the rows' card is stamped");
    assert.equal(read.generatedAt, await newestRowIso(peer));
    assert.deepEqual(read.data, await fromRows(peer, 20));
  });

  test("from genesis, a scan of self-transfers alone is dated, and an account never seen is not", async () => {
    await fromGenesis(async () => {
      const e = await readAccountCounterpartiesKeyed(env, E, 20);
      assert.ok(e);
      assert.equal(e.data.counterparty_count, 0);
      assert.equal(e.data.transfers_scanned, 1);
      assert.equal(
        e.generatedAt,
        new Date(T0 + (BLOCKS - 2) * STEP).toISOString(),
      );
      assert.equal(e.generatedAt, await newestRowIso(E));
      const unseen = await readAccountCounterpartiesKeyed(env, UNKNOWN, 20);
      assert.ok(unseen);
      assert.equal(unseen.generatedAt, null);
    });
  });

  test("no core, or a newest block the core cannot date, leaves no stamp", async () => {
    assert.equal(await readAccountCounterpartiesKeyed({}, A, 20), undefined);
    const card = await loadAccountCounterpartiesKeyed(env, A, 20);
    // The time row dropped, or carrying no time the card can publish.
    for (const newest of [undefined, null, "x", 0]) {
      const undated: ChainViewsStore = {
        query: async <R>(text: string, values: unknown[] = []) => {
          const rows = await store.query<Row>(text, values);
          if (!text.includes("a.account = ANY(")) return rows as R[];
          return rows.flatMap((row) =>
            row.account != null
              ? [row]
              : newest === undefined
                ? []
                : [{ ...row, newest_ms: newest }],
          ) as R[];
        },
      };
      const read = await readAccountCounterpartiesKeyed(
        { NATIVE_CHAIN_READ_STORE: { store: undated } },
        A,
        20,
      );
      assert.ok(read, "the card still answers");
      assert.deepEqual(read.data, card);
      assert.equal(read.generatedAt, null);
    }
  });
});
