import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeAll, test, vi } from "vitest";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import {
  accountEventsHotFloorMs,
  answerBlockDetail,
  chainDetailCoverage,
  loadAccountBasketClaimEventsHotTier,
  loadAccountEventsAboveFloorHotTier,
  loadAccountEventsHotTier,
  loadBlockChainEventsHotTier,
  loadBlockEventsHotTier,
  loadBlockExtrinsicsHotTier,
  loadChainEventsHeadHotTier,
  loadChainEventsStatsHotTier,
  loadExtrinsicHotTier,
  loadExtrinsicsHeadHotTier,
  EXTRINSIC_ROW_KEPT_ARGS_MAX,
  EXTRINSIC_ROW_SETTLED_MS,
  EXTRINSIC_ROWS_KEPT_MAX,
} from "../src/chain-core-detail.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import type { ChainDetailSyncRows } from "../src/chain-detail-sync-payload.ts";
import {
  loadAccountExtrinsicsColdTier,
  loadExtrinsicFeedColdTier,
} from "../src/extrinsics-cold-tier.ts";
import { currentChainCoreWindowAnswerGeneration } from "../src/chain-core-window.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";

// The block-detail hot tier over the chain core (ADR 0029 phase 1b): every
// read the D1-era tables answered, from the typed tables through their views,
// in the row shapes the formatters already read.
const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const BASE = 9_700_000;
/** The first block's own time; each later block is twelve seconds after. */
const T0 = 1_795_800_000_000;
const DAY = 86_400_000;
const ALICE = encodeAccountId32(new Uint8Array(32).fill(1))!;
const BOB = encodeAccountId32(new Uint8Array(32).fill(2))!;
const CAROL = encodeAccountId32(new Uint8Array(32).fill(3))!;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const xhash = (n: number, i: number) => hash(n * 10 + i + 1);

let db: PGlite;
let env: Record<string, unknown>;

/** Block BASE + i: the timestamp inherent, then one signed call, and the
 * events and account events they emitted. Even blocks stake (ALICE onto
 * BOB); odd blocks make a failed transfer by BOB. */
function block(i: number): ChainDetailSyncRows {
  const n = BASE + i;
  const produced = T0 + i * 12_000;
  const even = i % 2 === 0;
  return {
    blockRows: [
      {
        block_number: n,
        block_hash: hash(n),
        spec_version: 497,
        // Block 0 is backfilled: read ten days after it was produced.
        observed_at: i === 0 ? produced + 10 * DAY : produced + 900,
      },
    ],
    extrinsicRows: [
      {
        block_number: n,
        extrinsic_index: 0,
        extrinsic_hash: xhash(n, 0),
        signer: null,
        call_module: "Timestamp",
        call_function: "set",
        success: true,
        fee_tao: "0",
        tip_tao: "0",
        call_args: JSON.stringify([
          { name: "now", type: "Compact<u64>", value: produced },
        ]),
        observed_at: produced,
      },
      {
        block_number: n,
        extrinsic_index: 1,
        extrinsic_hash: xhash(n, 1),
        signer: even ? ALICE : BOB,
        call_module: even ? "SubtensorModule" : "Balances",
        call_function: even ? "add_stake" : "transfer_keep_alive",
        success: even,
        fee_tao: "0.0001",
        tip_tao: "0",
        call_args: "[]",
        observed_at: produced,
      },
    ],
    chainEventRows: [
      {
        block_number: n,
        event_index: 0,
        pallet: "System",
        method: "ExtrinsicSuccess",
        args: "[]",
        phase: "ApplyExtrinsic",
        extrinsic_index: 0,
        observed_at: produced,
      },
      {
        block_number: n,
        event_index: 1,
        pallet: even ? "SubtensorModule" : "System",
        method: even ? "StakeAdded" : "ExtrinsicFailed",
        args: "[]",
        phase: "ApplyExtrinsic",
        extrinsic_index: 1,
        observed_at: produced,
      },
      {
        block_number: n,
        event_index: 2,
        pallet: "Balances",
        method: "Withdraw",
        args: "[]",
        phase: "ApplyExtrinsic",
        extrinsic_index: 1,
        observed_at: produced,
      },
    ],
    accountEventRows: [
      ...(even
        ? [
            {
              block_number: n,
              event_index: 1,
              extrinsic_index: 1,
              event_kind: "StakeAdded",
              hotkey: BOB,
              coldkey: ALICE,
              netuid: 7,
              uid: null,
              amount_tao: "1.5",
              alpha_amount: "3",
              observed_at: produced,
            },
          ]
        : []),
      {
        block_number: n,
        event_index: 2,
        extrinsic_index: 1,
        event_kind: "Withdraw",
        hotkey: null,
        coldkey: even ? ALICE : BOB,
        netuid: null,
        uid: null,
        amount_tao: "0.0001",
        alpha_amount: null,
        observed_at: produced,
      },
    ],
    head: n,
  };
}

beforeAll(async () => {
  db = new PGlite();
  for (const file of [
    "0057_chain_core.sql",
    "0058_chain_core_reads.sql",
    "0059_chain_core_block_time.sql",
    "0064_chain_core_extrinsic_keys.sql",
    "0065_chain_core_extrinsic_keys_fill.sql",
    "0067_chain_core_block_headers.sql",
    "0068_chain_core_account_keys.sql",
  ])
    await db.exec(sql(file));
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
  for (let i = 0; i < 4; i += 1) await core.write("finney", block(i));
  env = {
    NATIVE_CHAIN_READ_STORE: {
      tables: [
        "account_event_rows",
        "block_rows",
        "chain_event_rows",
        "extrinsic_rows",
      ],
      store: {
        query: async (text: string, values: unknown[] = []) =>
          (await db.query(toPositionalPlaceholders(text), values)).rows,
      },
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
  resetModuleState();
});

const blocks = (rows: Record<string, unknown>[] | null) =>
  (rows ?? []).map((row) => Number(row.block_number));

test("the window is what every detail family holds, timed by the block", async () => {
  assert.deepEqual(await chainDetailCoverage(env), {
    floor: BASE,
    head: BASE + 3,
    headObservedAt: T0 + 3 * 12_000,
  });
});

test("rows tell time by the block, so a backfilled block sorts where it was produced", async () => {
  const rows = await loadExtrinsicsHeadHotTier(env, {
    limit: 10,
    ceilingObservedAt: null,
    block: BASE,
  });
  // Observed ten days late, produced at T0: the view reads T0.
  assert.deepEqual(
    rows?.map((row) => Number(row.observed_at)),
    [T0, T0],
  );
  assert.equal(await accountEventsHotFloorMs(env), T0);
});

test("the extrinsic feed reads newest first and continues from its cursor", async () => {
  const first = await loadExtrinsicsHeadHotTier(env, {
    limit: 3,
    ceilingObservedAt: null,
  });
  assert.deepEqual(
    first?.map((row) => [
      Number(row.block_number),
      Number(row.extrinsic_index),
    ]),
    [
      [BASE + 3, 1],
      [BASE + 3, 0],
      [BASE + 2, 1],
    ],
  );
  const tail = first!.at(-1)!;
  const next = await loadExtrinsicsHeadHotTier(env, {
    limit: 3,
    ceilingObservedAt: null,
    cursor: [
      Number(tail.observed_at),
      Number(tail.block_number),
      Number(tail.extrinsic_index),
    ],
  });
  assert.deepEqual(
    next?.map((row) => [Number(row.block_number), Number(row.extrinsic_index)]),
    [
      [BASE + 2, 0],
      [BASE + 1, 1],
      [BASE + 1, 0],
    ],
  );
});

test("every extrinsic filter narrows the chain core's feed", async () => {
  const signed = await loadExtrinsicsHeadHotTier(env, {
    limit: 10,
    ceilingObservedAt: null,
    signer: ALICE,
  });
  assert.deepEqual(blocks(signed), [BASE + 2, BASE]);
  assert.equal(signed?.[0]?.signer, ALICE);
  const calls = await loadExtrinsicsHeadHotTier(env, {
    limit: 10,
    ceilingObservedAt: null,
    module: "Balances",
    callFunction: "transfer_keep_alive",
  });
  assert.deepEqual(blocks(calls), [BASE + 3, BASE + 1]);
  const failed = await loadExtrinsicsHeadHotTier(env, {
    limit: 10,
    ceilingObservedAt: null,
    success: false,
  });
  assert.deepEqual(blocks(failed), [BASE + 3, BASE + 1]);
  assert.equal(failed?.[0]?.success, false);
  const windowed = await loadExtrinsicsHeadHotTier(env, {
    limit: 10,
    ceilingObservedAt: T0 + 2 * 12_000,
    floorObservedAt: T0 + 12_000,
    blockStart: BASE,
    blockEnd: BASE + 3,
  });
  assert.deepEqual(blocks(windowed), [BASE + 2, BASE + 2, BASE + 1, BASE + 1]);
  // A pallet alone, or a call's name alone, selects every matching call.
  const pallet = await loadExtrinsicsHeadHotTier(env, {
    limit: 10,
    ceilingObservedAt: null,
    module: "SubtensorModule",
  });
  assert.deepEqual(blocks(pallet), [BASE + 2, BASE]);
  const named = await loadExtrinsicsHeadHotTier(env, {
    limit: 1,
    ceilingObservedAt: null,
    callFunction: "set",
    block: BASE + 1,
  });
  assert.deepEqual(
    named?.map((row) => [row.call_module, Number(row.block_number)]),
    [["Timestamp", BASE + 1]],
  );
  // A signer the core has never seen has no rows.
  assert.deepEqual(
    await loadExtrinsicsHeadHotTier(env, {
      limit: 10,
      ceilingObservedAt: null,
      signer: CAROL,
    }),
    [],
  );
});

test("a feed's signer and calls are ids read once, then one walk to the page", async () => {
  const seen: string[] = [];
  const spy = {
    NATIVE_CHAIN_READ_STORE: {
      store: {
        query: async (text: string, values: unknown[] = []) => {
          seen.push(text);
          return (await db.query(toPositionalPlaceholders(text), values)).rows;
        },
      },
    },
  };
  // A call the core has never decoded, or an address it has never seen,
  // holds no row: the page is empty after the one id read, with no walk.
  for (const filter of [{ module: "Sudo" }, { signer: CAROL }])
    assert.deepEqual(
      await loadExtrinsicsHeadHotTier(spy, {
        limit: 10,
        ceilingObservedAt: null,
        ...filter,
      }),
      [],
    );
  assert.equal(seen.length, 2);
  assert.ok(seen.every((text) => !text.includes("chain.extrinsics")));
  // A pallet of several calls is one id set and one walk, which stops at the
  // page rather than walking each call to the window's floor.
  await db.query(
    "INSERT INTO chain.calls (pallet, name) VALUES ('SubtensorModule', 'set_weights')",
  );
  seen.length = 0;
  const pallet = await loadExtrinsicsHeadHotTier(spy, {
    limit: 1,
    ceilingObservedAt: null,
    module: "SubtensorModule",
  });
  assert.deepEqual(blocks(pallet), [BASE + 2]);
  assert.equal(
    seen.filter((text) =>
      text.includes(
        "SELECT x.block_number, x.extrinsic_index FROM chain.extrinsics x",
      ),
    ).length,
    1,
  );
  assert.deepEqual(
    blocks(
      await loadExtrinsicsHeadHotTier(spy, {
        limit: 10,
        ceilingObservedAt: null,
        signer: ALICE,
        module: "SubtensorModule",
      }),
    ),
    [BASE + 2, BASE],
  );
  assert.deepEqual(
    await loadExtrinsicsHeadHotTier(spy, {
      limit: 10,
      ceilingObservedAt: null,
      signer: BOB,
      module: "SubtensorModule",
    }),
    [],
  );
});

test("a short extrinsic page inside the chain core's window is the whole answer", async () => {
  // The sudo route and an account's extrinsics: a rare call or signer leaves
  // the page short, and inside the core's window nothing older is missing.
  const before = currentChainCoreWindowAnswerGeneration();
  const inside = await loadExtrinsicFeedColdTier(env, {
    limit: 10,
    module: "SubtensorModule",
    blockStart: BASE,
  });
  assert.deepEqual(
    (inside?.extrinsics ?? []).map((row) => row.block_number),
    [BASE + 2, BASE],
  );
  const account = await loadAccountExtrinsicsColdTier(env, BOB, {
    limit: 10,
    blockStart: BASE + 1,
  });
  assert.deepEqual(
    (account?.extrinsics ?? []).map((row) => row.block_number),
    [BASE + 3, BASE + 1],
  );
  assert.equal(currentChainCoreWindowAnswerGeneration(), before);
  // Reaching below the floor, the short page is the window's, labelled.
  await loadExtrinsicFeedColdTier(env, {
    limit: 10,
    module: "SubtensorModule",
    blockStart: BASE - 10,
  });
  await loadExtrinsicFeedColdTier(env, {
    limit: 10,
    module: "SubtensorModule",
  });
  assert.equal(currentChainCoreWindowAnswerGeneration(), before + 2);
  // A core that holds no whole window claims none of the request.
  const windowless: Record<string, unknown> = {
    NATIVE_CHAIN_READ_STORE: {
      tables: [],
      store: {
        query: async (text: string, values: unknown[] = []) =>
          text.includes("chain.coverage")
            ? []
            : (await db.query(toPositionalPlaceholders(text), values)).rows,
      },
    },
  };
  await loadExtrinsicFeedColdTier(windowless, {
    limit: 10,
    module: "SubtensorModule",
    blockStart: BASE,
  });
  assert.equal(currentChainCoreWindowAnswerGeneration(), before + 3);
});

test("chain events page across blocks and filter by pallet and method", async () => {
  const feed = await loadChainEventsHeadHotTier(env, {
    limit: 4,
    ceiling: null,
  });
  assert.deepEqual(
    feed?.map((row) => [Number(row.block_number), Number(row.event_index)]),
    [
      [BASE + 3, 2],
      [BASE + 3, 1],
      [BASE + 3, 0],
      [BASE + 2, 2],
    ],
  );
  const staked = await loadChainEventsHeadHotTier(env, {
    limit: 10,
    ceiling: BASE + 2,
    floor: BASE,
    cursorEventIndex: 2,
    pallet: "SubtensorModule",
    method: "StakeAdded",
  });
  assert.deepEqual(blocks(staked), [BASE + 2, BASE]);
  assert.equal(staked?.[0]?.phase, "ApplyExtrinsic");
});

test("the chain-activity aggregate counts the newest window's events by pallet and method", async () => {
  const all = await loadChainEventsStatsHotTier(env, 4);
  assert.deepEqual(all, {
    first: BASE,
    last: BASE + 3,
    groups: [
      { pallet: "Balances", method: "Withdraw", count: 4 },
      { pallet: "System", method: "ExtrinsicSuccess", count: 4 },
      { pallet: "SubtensorModule", method: "StakeAdded", count: 2 },
      { pallet: "System", method: "ExtrinsicFailed", count: 2 },
    ],
  });
  // The window ends at the core's head, not at a fixed block.
  const newest = await loadChainEventsStatsHotTier(env, 1);
  assert.deepEqual(newest?.groups, [
    { pallet: "Balances", method: "Withdraw", count: 1 },
    { pallet: "System", method: "ExtrinsicFailed", count: 1 },
    { pallet: "System", method: "ExtrinsicSuccess", count: 1 },
  ]);
  // A window reaching below the core's floor declines, so the caller asks the
  // lakehouse for the older blocks instead of under-counting.
  assert.equal(await loadChainEventsStatsHotTier(env, 5), null);
  assert.equal(await loadChainEventsStatsHotTier(env, 0), null);
});

test("the chain-activity aggregate declines a read it cannot trust", async () => {
  const views = env.NATIVE_CHAIN_READ_STORE as {
    store: { query: (text: string, values?: unknown[]) => Promise<unknown[]> };
  };
  const answering = (stats: () => Promise<unknown[]>) => ({
    NATIVE_CHAIN_READ_STORE: {
      ...views,
      store: {
        query: (text: string, values: unknown[] = []) =>
          text.includes("GROUP BY kind")
            ? stats()
            : views.store.query(text, values),
      },
    },
  });
  // A count that is not a count is no measurement.
  assert.equal(
    await loadChainEventsStatsHotTier(
      answering(async () => [
        { pallet: "System", method: "Remarked", count: -1 },
      ]),
      4,
    ),
    null,
  );
  // A failed read declines like the feed's does.
  assert.equal(
    await loadChainEventsStatsHotTier(
      answering(async () => {
        throw new Error("statement timeout");
      }),
      4,
    ),
    null,
  );
  // An unnamed kind keeps its count with null names.
  assert.deepEqual(
    (
      await loadChainEventsStatsHotTier(
        answering(async () => [{ pallet: null, method: null, count: 2 }]),
        4,
      )
    )?.groups,
    [{ pallet: null, method: null, count: 2 }],
  );
});

test("one block's extrinsics, events and chain events read in order", async () => {
  const extrinsics = await loadBlockExtrinsicsHotTier(
    env,
    String(BASE + 2),
    BASE + 2,
    { limit: 10 },
  );
  assert.equal(extrinsics?.extrinsic_count, 2);
  const events = await loadBlockEventsHotTier(env, String(BASE + 2), BASE + 2, {
    limit: 1,
  });
  // One row on the page, and the block's true indexed total beside it.
  assert.equal(events?.events.length, 1);
  assert.equal(events?.event_count, 2);
  const chainEvents = await loadBlockChainEventsHotTier(env, BASE + 1);
  assert.deepEqual(
    chainEvents?.events.map((event) => event.method),
    ["ExtrinsicSuccess", "ExtrinsicFailed", "Withdraw"],
  );
});

test("an extrinsic resolves by position and by hash, with its events embedded", async () => {
  const byPosition = await loadExtrinsicHotTier(env, `${BASE + 2}-1`);
  assert.equal(byPosition?.extrinsic?.extrinsic_hash, xhash(BASE + 2, 1));
  assert.deepEqual(
    byPosition?.events.map(
      (event) => (event as { event_kind: string }).event_kind,
    ),
    ["StakeAdded", "Withdraw"],
  );
  // Hex case does not matter to a hash.
  const byHash = await loadExtrinsicHotTier(
    env,
    xhash(BASE + 3, 1)
      .toUpperCase()
      .replace("0X", "0x"),
  );
  assert.equal(byHash?.extrinsic?.block_number, BASE + 3);
  assert.equal(await loadExtrinsicHotTier(env, hash(42)), null);
});

test("an account's events merge both sides of the key, newest first", async () => {
  const alice = await loadAccountEventsHotTier(env, ALICE, 10);
  assert.deepEqual(
    alice?.map((row) => [Number(row.block_number), Number(row.event_index)]),
    [
      [BASE + 2, 2],
      [BASE + 2, 1],
      [BASE, 2],
      [BASE, 1],
    ],
  );
  // BOB is a hotkey on the stakes and a coldkey on his own fees.
  const bob = await loadAccountEventsHotTier(env, BOB, 3);
  assert.deepEqual(
    bob?.map((row) => [Number(row.block_number), row.event_kind]),
    [
      [BASE + 3, "Withdraw"],
      [BASE + 2, "StakeAdded"],
      [BASE + 1, "Withdraw"],
    ],
  );
  assert.deepEqual(await loadAccountEventsHotTier(env, CAROL, 5), []);
  const claims = await loadAccountBasketClaimEventsHotTier(
    env,
    ALICE,
    ["StakeAdded"],
    10,
  );
  assert.deepEqual(blocks(claims), [BASE + 2, BASE]);
  // The account index starts at the window's first block, so a floor at or
  // after it is covered and one before it is not.
  assert.equal(
    (await loadAccountEventsAboveFloorHotTier(env, ALICE, T0, 10))?.length,
    4,
  );
  assert.equal(
    await loadAccountEventsAboveFloorHotTier(env, ALICE, T0 - 1, 10),
    null,
  );
});

test("a covered block answers hot, and a block the window does not hold declines", async () => {
  const ops = {
    hot: (height: number) => loadBlockChainEventsHotTier(env, height),
    cold: async () => null,
    isEmpty: () => true,
  };
  const covered = await answerBlockDetail(env, String(BASE + 1), ops);
  assert.equal(covered.kind, "answer");
  const byHash = await answerBlockDetail(env, hash(BASE + 3), ops);
  assert.equal(byHash.kind, "answer");
  const outside = await answerBlockDetail(env, String(BASE + 9), ops);
  assert.equal(outside.kind, "gap");
});

test("with the retained copy unanswerable, the chain core still answers what it holds whole", async () => {
  // The fleet on 2026-11-28: a selected retained owner with no census, which
  // made every block route answer history_unavailable, held blocks included.
  const fleet = { ...env, RETAINED_BLOCKS_NETWORKS: "mainnet" };
  let coldReads = 0;
  const ops = {
    hot: (height: number) => loadBlockChainEventsHotTier(fleet, height),
    cold: async () => {
      coldReads += 1;
      return null;
    },
    isEmpty: () => true,
  };
  const covered = await answerBlockDetail(fleet, String(BASE + 1), ops);
  assert.equal(covered.kind, "answer");
  assert.equal(coldReads, 0);
  // Below the chain core's floor the block stays the retained owner's: its
  // cold loader is asked, which on the fleet raises history_unavailable.
  const below = await answerBlockDetail(fleet, String(BASE - 5), ops);
  assert.equal(coldReads, 1);
  assert.equal(below.kind, "miss");
});

test("a block the chain core holds whole answers hot even below the archive's own seam", async () => {
  // The archive's seam (here the configured floor) sat above the core's floor,
  // and every height between them read the archive although the core held it.
  const archived = { ...env, ICEBERG_BLOCKS_MAX: String(BASE + 2) };
  let coldReads = 0;
  const ops = {
    hot: (height: number) => loadBlockChainEventsHotTier(archived, height),
    cold: async () => {
      coldReads += 1;
      return null;
    },
    isEmpty: () => true,
  };
  const covered = await answerBlockDetail(archived, String(BASE + 2), ops);
  assert.equal(covered.kind, "answer");
  assert.equal(covered.kind === "answer" && covered.tier, "hot");
  assert.equal(coldReads, 0);
  // Below the core's floor the archive still answers.
  assert.equal(
    (await answerBlockDetail(archived, String(BASE - 1), ops)).kind,
    "miss",
  );
  assert.equal(coldReads, 1);
  // With no chain core bound, the archive keeps every height under its seam.
  const unbound = { ICEBERG_BLOCKS_MAX: String(BASE + 2) };
  await answerBlockDetail(unbound, String(BASE + 2), {
    ...ops,
    hot: (height: number) => loadBlockChainEventsHotTier(unbound, height),
  });
  assert.equal(coldReads, 2);
  // A core whose head is below the archive's seam leaves the archive the
  // heights it holds.
  await answerBlockDetail(
    { ...env, ICEBERG_BLOCKS_MAX: String(BASE + 100) },
    String(BASE + 2),
    ops,
  );
  assert.equal(coldReads, 3);
});

test("a failed chain-core read answers nothing rather than guessing", async () => {
  const broken = {
    NATIVE_CHAIN_READ_STORE: {
      tables: [],
      store: {
        query: async () => {
          throw new Error("unavailable");
        },
      },
    },
  };
  assert.equal(await chainDetailCoverage(broken), null);
  assert.equal(
    await loadExtrinsicsHeadHotTier(broken, {
      limit: 5,
      ceilingObservedAt: null,
    }),
    null,
  );
  assert.equal(await loadAccountEventsHotTier(broken, ALICE, 5), null);
  assert.equal(await loadExtrinsicHotTier(broken, `${BASE}-1`), null);
});

/** The row render's own text: one lookup a key through the block's time. */
const isRender = (text: string) => text.includes("chain.epoch_ms(COALESCE");

test("a settled extrinsic row is rendered once: a repeat page renders only the rows it has not kept", async () => {
  const renders: unknown[][] = [];
  const spy = {
    NATIVE_CHAIN_READ_STORE: {
      store: {
        query: async (text: string, values: unknown[] = []) => {
          if (isRender(text)) renders.push(values);
          return (await db.query(toPositionalPlaceholders(text), values)).rows;
        },
      },
    },
  };
  const page = (limit: number) =>
    loadExtrinsicsHeadHotTier(spy, { limit, ceilingObservedAt: null });
  const first = await page(3);
  assert.equal(renders.length, 1);
  // The same page again renders nothing and answers the same rows, in order.
  assert.deepEqual(await page(3), first);
  assert.equal(renders.length, 1);
  // A longer page renders only the rows the first did not: its two new keys
  // sit within one block cluster, so they are one lookup bounded by their
  // blocks (network, low, high, then each key's block and index).
  const longer = await page(5);
  assert.equal(renders.length, 2);
  assert.deepEqual(renders[1]!.slice(1).map(Number), [
    BASE + 1,
    BASE + 2,
    BASE + 2,
    0,
    BASE + 1,
    1,
  ]);
  assert.deepEqual(longer?.slice(0, 3), first);
  assert.deepEqual(
    longer?.map((row) => [
      Number(row.block_number),
      Number(row.extrinsic_index),
    ]),
    [
      [BASE + 3, 1],
      [BASE + 3, 0],
      [BASE + 2, 1],
      [BASE + 2, 0],
      [BASE + 1, 1],
    ],
  );
  // A row handed out is a copy: changing it does not change the next read.
  longer![0]!.signer = "changed";
  assert.notEqual((await page(1))?.[0]?.signer, "changed");
});

test("a row is kept only once its block has settled", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // The newest block is half an hour old: not settled, so rendered each time.
  vi.setSystemTime(T0 + 3 * 12_000 + EXTRINSIC_ROW_SETTLED_MS / 2);
  let renders = 0;
  const spy = {
    NATIVE_CHAIN_READ_STORE: {
      store: {
        query: async (text: string, values: unknown[] = []) => {
          if (isRender(text)) renders += 1;
          return (await db.query(toPositionalPlaceholders(text), values)).rows;
        },
      },
    },
  };
  const read = () =>
    loadExtrinsicsHeadHotTier(spy, {
      limit: 2,
      ceilingObservedAt: null,
      block: BASE + 3,
    });
  await read();
  await read();
  assert.equal(renders, 2);
  // An hour on, it has settled and is kept.
  vi.setSystemTime(T0 + 3 * 12_000 + EXTRINSIC_ROW_SETTLED_MS);
  await read();
  await read();
  assert.equal(renders, 3);
});

test("the keep skips a row with no time or with large arguments, and holds EXTRINSIC_ROWS_KEPT_MAX rows, oldest use first out", async () => {
  const renders: number[] = [];
  let block = 0;
  const rowOf = (n: number, overrides: Record<string, unknown> = {}) => ({
    block_number: n,
    extrinsic_index: 0,
    extrinsic_hash: hash(n),
    signer: ALICE,
    call_module: "System",
    call_function: "remark",
    success: true,
    fee_tao: "0",
    tip_tao: "0",
    call_args: "{}",
    observed_at: T0,
    ...overrides,
  });
  let shape: Record<string, unknown> = {};
  const fake = {
    NATIVE_CHAIN_READ_STORE: {
      store: {
        query: async (text: string) => {
          if (isRender(text)) {
            renders.push(block);
            return [rowOf(block, shape)];
          }
          return [{ block_number: block, extrinsic_index: 0 }];
        },
      },
    },
  };
  const read = async (n: number) => {
    block = n;
    return loadExtrinsicsHeadHotTier(fake, {
      limit: 1,
      ceilingObservedAt: null,
    });
  };
  // Large arguments, no time, or no call arguments at all.
  shape = { call_args: "x".repeat(EXTRINSIC_ROW_KEPT_ARGS_MAX + 1) };
  await read(1);
  await read(1);
  shape = { observed_at: null };
  await read(2);
  await read(2);
  assert.deepEqual(renders, [1, 1, 2, 2]);
  shape = { call_args: null };
  await read(3);
  await read(3);
  assert.deepEqual(renders, [1, 1, 2, 2, 3]);
  // EXTRINSIC_ROWS_KEPT_MAX more rows, touching row 3 halfway so it is not
  // the oldest use: row 4, the first of them, is the one pushed out.
  shape = {};
  renders.length = 0;
  for (let n = 4; n < 4 + EXTRINSIC_ROWS_KEPT_MAX; n += 1) {
    await read(n);
    if (n === 4 + EXTRINSIC_ROWS_KEPT_MAX / 2) await read(3);
  }
  assert.equal(renders.length, EXTRINSIC_ROWS_KEPT_MAX);
  renders.length = 0;
  await read(3);
  await read(5);
  assert.deepEqual(renders, []);
  await read(4);
  assert.deepEqual(renders, [4]);
});
