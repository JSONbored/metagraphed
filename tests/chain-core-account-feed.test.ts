import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, test } from "vitest";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import {
  CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS,
  chainCoreAccountWindow,
  loadChainCoreAccountFeed,
  loadChainCoreAccountTail,
  loadChainCoreAccountTotals,
  readChainCoreAccountFeed,
} from "../src/chain-core-account-feed.ts";
import { loadArchiveAccountGroups } from "../src/archive-account-feeds.ts";
import {
  loadIndexedAccountFeedAggregate,
  loadIndexedAccountFeedGroups,
  loadIndexedAccountFeedPage,
} from "../src/indexed-account-feeds.ts";
import { mergeAccountFeedPage } from "../src/history-account-feed.ts";
import type { ChainDetailSyncRows } from "../src/chain-detail-sync-payload.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { RetainedHistoryUnavailableError } from "../src/retained-history-store.ts";
import { currentChainCoreWindowAnswerGeneration } from "../src/chain-core-window.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { archiveSelectionObject } from "../src/archive-history-sealer.ts";

// An account's timeline from the chain core (ADR 0029 phase 1b): the account
// feeds read the core's window when the retained copy selects nothing, and
// decline whatever that window cannot answer whole.
const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const BASE = 9_700_000;
const T0 = 1_795_800_000_000;
const ALICE = encodeAccountId32(new Uint8Array(32).fill(1))!;
const BOB = encodeAccountId32(new Uint8Array(32).fill(2))!;
const CAROL = encodeAccountId32(new Uint8Array(32).fill(3))!;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

let db: PGlite;
let env: Record<string, unknown>;

/** Block BASE + i: ALICE stakes onto BOB in every block, and pays a fee. */
function block(i: number): ChainDetailSyncRows {
  const n = BASE + i;
  const produced = T0 + i * 12_000;
  return {
    blockRows: [
      {
        block_number: n,
        block_hash: hash(n),
        spec_version: 497,
        observed_at: produced + 900,
      },
    ],
    extrinsicRows: [
      {
        block_number: n,
        extrinsic_index: 1,
        extrinsic_hash: hash(n * 10 + 2),
        signer: ALICE,
        call_module: "SubtensorModule",
        call_function: "add_stake",
        success: true,
        fee_tao: "0.0001",
        tip_tao: "0",
        call_args: "[]",
        observed_at: produced,
      },
    ],
    chainEventRows: [
      {
        block_number: n,
        event_index: 1,
        pallet: "SubtensorModule",
        method: "StakeAdded",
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
      {
        block_number: n,
        event_index: 2,
        extrinsic_index: 1,
        event_kind: "Withdraw",
        hotkey: null,
        coldkey: ALICE,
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
    "0093_chain_core_account_rollups.sql",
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
    // The native deployment: projections on, the core bound, no retained copy.
    NATIVE_PROJECTIONS: "enabled",
    NATIVE_CHAIN_READ_STORE: {
      tables: ["account_event_rows"],
      store: {
        query: async (text: string, values: unknown[] = []) =>
          (await db.query(toPositionalPlaceholders(text), values)).rows,
      },
    },
  };
});

const both = (account: string) =>
  (["hotkey", "coldkey"] as const).map((side) => ({ side, account }));
const positions = (
  rows:
    | { block_number: number | null; event_index: number | null }[]
    | null
    | undefined,
) => (rows ?? []).map((row) => [row.block_number, row.event_index]);

describe("account feed pages from the chain core", () => {
  test("a page the window fills is the account's newest rows, typed as the retained ones are", async () => {
    const rows = await loadIndexedAccountFeedPage(env, both(ALICE), 3);
    assert.deepEqual(positions(rows), [
      [BASE + 3, 2],
      [BASE + 3, 1],
      [BASE + 2, 2],
    ]);
    assert.deepEqual(rows![1], {
      block_number: BASE + 3,
      event_index: 1,
      extrinsic_index: 1,
      event_kind: "StakeAdded",
      hotkey: BOB,
      coldkey: ALICE,
      netuid: 7,
      uid: null,
      amount_tao: 1.5,
      alpha_amount: 3,
      // No timestamp inherent in this fixture, so the block's time is when it was read.
      observed_at: T0 + 3 * 12_000 + 900,
    });
  });

  test("an offset page is read as far as the page needs, and filters by kind and side", async () => {
    const page = await loadIndexedAccountFeedPage(
      env,
      [{ side: "coldkey", account: ALICE, kind: "StakeAdded" }],
      2,
      1,
    );
    assert.deepEqual(positions(page), [
      [BASE + 2, 1],
      [BASE + 1, 1],
    ]);
    const asHotkey = await loadIndexedAccountFeedPage(
      env,
      [{ side: "hotkey", account: BOB }],
      2,
    );
    assert.deepEqual(positions(asHotkey), [
      [BASE + 3, 1],
      [BASE + 2, 1],
    ]);
  });

  test("a short page for a request reaching below the floor answers the window's rows, labelled", async () => {
    // Older rows may exist below the floor, so the answer is the window's
    // newest rows, recorded so the response is labelled degraded rather than
    // presented as the account's whole history. Declining it answered 503 for
    // every account whose history reaches past the window.
    const before = currentChainCoreWindowAnswerGeneration();
    const rows = await loadIndexedAccountFeedPage(env, both(ALICE), 50);
    assert.equal(rows!.length, 8);
    assert.deepEqual(positions(rows).slice(0, 2), [
      [BASE + 3, 2],
      [BASE + 3, 1],
    ]);
    assert.equal(currentChainCoreWindowAnswerGeneration(), before + 1);
    // CAROL has no rows in the window: an empty page, labelled the same way.
    assert.deepEqual(await loadIndexedAccountFeedPage(env, both(CAROL), 5), []);
    assert.equal(currentChainCoreWindowAnswerGeneration(), before + 2);
    // A page the window fills is the account's newest whatever lies below,
    // and a request inside the window is whole: neither is labelled.
    await loadIndexedAccountFeedPage(env, both(ALICE), 3);
    await loadIndexedAccountFeedPage(
      env,
      both(CAROL).map((selector) => ({ ...selector, blockStart: BASE })),
      5,
    );
    assert.equal(currentChainCoreWindowAnswerGeneration(), before + 2);
  });

  test("a request wholly inside the window is answered whole, even short or empty", async () => {
    const inside = await loadIndexedAccountFeedPage(
      env,
      both(ALICE).map((selector) => ({ ...selector, blockStart: BASE + 2 })),
      50,
    );
    assert.deepEqual(positions(inside), [
      [BASE + 3, 2],
      [BASE + 3, 1],
      [BASE + 2, 2],
      [BASE + 2, 1],
    ]);
    assert.deepEqual(
      await loadIndexedAccountFeedPage(
        env,
        both(CAROL).map((selector) => ({ ...selector, blockStart: BASE })),
        5,
      ),
      [],
    );
  });

  test("a request wholly below the window, or on a network the core does not hold, declines", async () => {
    await assert.rejects(
      loadIndexedAccountFeedPage(
        env,
        both(ALICE).map((selector) => ({ ...selector, blockEnd: BASE - 1 })),
        1,
      ),
      RetainedHistoryUnavailableError,
    );
    await assert.rejects(
      loadIndexedAccountFeedPage(env, both(ALICE), 1, 0, "testnet"),
      RetainedHistoryUnavailableError,
    );
  });
});

/** An archive bucket that selects account_events over [first, last] by
 * block, with none of the account index (no source ceiling, no feeds). */
function archiveSelecting(first: number, last: number) {
  const generation = "a".repeat(64);
  const root = `metagraph/indexed-history/v1/mainnet/account_events/generations/${generation}`;
  const selection = archiveSelectionObject({
    version: 2,
    network: "mainnet",
    table: "account_events",
    segments: [
      {
        network: "mainnet",
        table: "account_events",
        generation,
        firstBlock: first,
        lastBlock: last,
        blockManifest: {
          key: `${root}/block-manifest.json`,
          etag: "0".repeat(32),
          bytes: 1,
        },
        rows: 1,
      },
    ],
  });
  return {
    async get(key: string) {
      if (key !== selection.key) return null;
      return {
        size: selection.bytes.byteLength,
        etag: "1".repeat(32),
        json: async () =>
          JSON.parse(new TextDecoder().decode(selection.bytes)) as unknown,
      };
    },
  };
}

describe("account feeds while the archive selects account_events by block", () => {
  test("the chain core's window answers, as it did before any generation was selected", async () => {
    const expected = positions(
      await loadIndexedAccountFeedPage(env, both(ALICE), 3),
    );
    assert.equal(expected.length, 3);
    // Short of genesis, then from genesis with no source ceiling published.
    for (const first of [8_668_800, 0]) {
      const archived = {
        ...env,
        METAGRAPH_ARCHIVE: archiveSelecting(first, 9_374_399),
      };
      const rows = await loadIndexedAccountFeedPage(archived, both(ALICE), 3);
      assert.deepEqual(positions(rows), expected, `from ${first}`);
    }
  });
});

describe("account feed aggregates from the chain core", () => {
  test("an aggregate wholly inside the window folds every row; one reaching below it declines", async () => {
    const groups = await loadIndexedAccountFeedGroups(
      env,
      both(ALICE).map((selector) => ({ ...selector, blockStart: BASE })),
    );
    assert.ok(Array.isArray(groups) && groups.length > 0);
    const count = await loadIndexedAccountFeedAggregate(
      env,
      both(ALICE).map((selector) => ({ ...selector, blockStart: BASE })),
      async (rows) => {
        let n = 0;
        for await (const _row of rows) n += 1;
        return n;
      },
    );
    assert.equal(count, 8);
    await assert.rejects(
      loadIndexedAccountFeedGroups(env, both(ALICE)),
      RetainedHistoryUnavailableError,
    );
  });

  test("a windowed aggregate starting at or after the floor block's time is whole; one before it declines", async () => {
    // A windowed route (stake-flow, stake-moves) bounds its read by time, not
    // by block, and was declined for reaching "below" a floor it never named.
    // The floor block is BASE, read at T0 + 900 (no timestamp inherent here).
    const floorMs = T0 + 900;
    const groups = await loadIndexedAccountFeedGroups(
      env,
      both(ALICE).map((selector) => ({ ...selector, observedStart: floorMs })),
    );
    assert.ok(Array.isArray(groups) && groups.length > 0);
    await assert.rejects(
      loadIndexedAccountFeedGroups(
        env,
        both(ALICE).map((selector) => ({
          ...selector,
          observedStart: floorMs - 1,
        })),
      ),
      RetainedHistoryUnavailableError,
    );
  });
});

describe("loadChainCoreAccountFeed", () => {
  const page = (streams: Parameters<typeof mergeAccountFeedPage>[0]) =>
    mergeAccountFeedPage(streams, 1, 0);
  // The account's id, read before its rows; every other read answers `rows`.
  const fake = (coverage: unknown[], rows: unknown[] = []) => ({
    NATIVE_CHAIN_READ_STORE: {
      store: {
        query: async (text: string) =>
          text.includes("chain.coverage")
            ? coverage
            : text.includes("AS counterparty")
              ? [{ account: "1", counterparty: null, kinds: null }]
              : rows,
      },
    },
  });
  const selectors = [{ side: "coldkey" as const, account: ALICE }];

  test("no core, no whole window, or an inverted one: nothing to answer from", async () => {
    assert.equal(
      await loadChainCoreAccountFeed({}, selectors, "mainnet", false, page, 1),
      undefined,
    );
    for (const coverage of [
      [],
      [{ floor: null, head: 5 }],
      [{ floor: 9, head: 5 }],
    ])
      assert.equal(
        await loadChainCoreAccountFeed(
          fake(coverage),
          selectors,
          "mainnet",
          false,
          page,
          1,
        ),
        undefined,
      );
  });

  test("an aggregate past its bound declines rather than folding part of the window", async () => {
    // Each a row of its own: the reads' rows are merged by their position.
    const rows = Array.from(
      { length: CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS + 1 },
      (_, index) => ({ block_number: index, event_index: 0 }),
    );
    assert.equal(
      await loadChainCoreAccountTail(
        fake([{ floor: 1, head: 9 }], rows),
        selectors,
        "mainnet",
        4,
        true,
      ),
      undefined,
    );
    assert.equal(
      await loadChainCoreAccountFeed(
        fake([{ floor: 1, head: 9 }], rows),
        [{ ...selectors[0]!, blockStart: 1 }],
        "mainnet",
        true,
        async () => "folded",
      ),
      undefined,
    );
  });

  test("a page with no size reads the aggregate bound, and a row missing its order fails closed", async () => {
    const row = {
      block_number: "5",
      event_index: "1",
      extrinsic_index: null,
      event_kind: "Withdraw",
      hotkey: null,
      coldkey: ALICE,
      netuid: null,
      uid: null,
      amount_tao: "0.5",
      alpha_amount: null,
      observed_at: null,
    };
    await assert.rejects(
      loadChainCoreAccountFeed(
        fake([{ floor: 1, head: 9 }], [row]),
        [{ ...selectors[0]!, blockStart: 1 }],
        "mainnet",
        false,
        page,
      ),
      /lacks its feed order/,
    );
    const served = await loadChainCoreAccountFeed(
      fake([{ floor: 1, head: 9 }], [{ ...row, observed_at: "60000" }]),
      [{ ...selectors[0]!, blockStart: 1 }],
      "mainnet",
      false,
      page,
    );
    assert.deepEqual(positions(served), [[5, 1]]);
  });
});

describe("the chain core asked first", () => {
  const page =
    (limit: number) => (streams: Parameters<typeof mergeAccountFeedPage>[0]) =>
      mergeAccountFeedPage(streams, limit, 0);

  test("it answers a page it fills and a request inside its window, and leaves a short page reaching below its floor to the archive", async () => {
    const before = currentChainCoreWindowAnswerGeneration();
    const filled = await loadChainCoreAccountFeed(
      env,
      both(ALICE),
      "mainnet",
      false,
      page(3),
      3,
      true,
    );
    assert.equal(filled?.length, 3);
    assert.equal(
      await loadChainCoreAccountFeed(
        env,
        both(ALICE),
        "mainnet",
        false,
        page(50),
        50,
        true,
      ),
      undefined,
    );
    const inside = await loadChainCoreAccountFeed(
      env,
      both(ALICE).map((selector) => ({ ...selector, blockStart: BASE })),
      "mainnet",
      false,
      page(50),
      50,
      true,
    );
    assert.equal(inside?.length, 8);
    assert.equal(
      currentChainCoreWindowAnswerGeneration(),
      before,
      "nothing it answers is a labelled window",
    );
  });

  test("a fallback answers from the core's first read, never a second", async () => {
    // Every statement that reads rows of the account index, counted.
    const inner = (
      env.NATIVE_CHAIN_READ_STORE as {
        store: { query: (text: string, values?: unknown[]) => unknown };
      }
    ).store;
    let reads = 0;
    const counted = {
      ...env,
      NATIVE_CHAIN_READ_STORE: {
        tables: ["account_event_rows"],
        store: {
          query: (text: string, values: unknown[] = []) => {
            if (text.includes("FROM chain.account_events e")) reads += 1;
            return inner.query(text, values);
          },
        },
      },
    };
    const once = async (read: () => Promise<unknown>) => {
      reads = 0;
      const answer = await read();
      return { answer, reads };
    };
    // A short page reaching below the floor: the core declines the complete
    // answer, then serves the labelled one from the same rows.
    const single = await once(() =>
      readChainCoreAccountFeed(counted, both(ALICE), "mainnet", false, 50),
    );
    assert.equal(
      (single.answer as { partial: boolean } | undefined)?.partial,
      true,
    );
    const labelled = currentChainCoreWindowAnswerGeneration();
    const page = await once(() =>
      loadIndexedAccountFeedPage(counted, both(ALICE), 50),
    );
    assert.equal((page.answer as unknown[]).length, 8);
    assert.equal(currentChainCoreWindowAnswerGeneration(), labelled + 1);
    assert.ok(single.reads > 0);
    assert.equal(page.reads, single.reads);
    // An aggregate reaching below the floor declines in every mode: no
    // second read on the way to history_unavailable.
    reads = 0;
    await assert.rejects(
      loadIndexedAccountFeedAggregate(counted, both(ALICE), async () => 0),
      RetainedHistoryUnavailableError,
    );
    assert.equal(reads, 0);
    // Past its bound: read once, then declined.
    const bound = Array.from(
      { length: CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS + 1 },
      (_, index) => ({ block_number: index, event_index: 0 }),
    );
    let walks = 0;
    const busy = {
      NATIVE_CHAIN_READ_STORE: {
        store: {
          query: async (text: string) => {
            if (text.includes("chain.coverage")) return [{ floor: 1, head: 9 }];
            if (text.includes("AS counterparty"))
              return [{ account: "1", counterparty: null, kinds: null }];
            walks += 1;
            return bound;
          },
        },
      },
    };
    assert.equal(
      await loadIndexedAccountFeedAggregate(
        busy,
        [{ side: "all", account: "*", netuid: 0, blockStart: 1 }],
        async () => 0,
      ),
      undefined,
    );
    assert.equal(walks, 1);
  });

  test("a page continues from its cursor through the core's index", async () => {
    const first = await loadIndexedAccountFeedPage(env, both(ALICE), 3);
    const last = first!.at(-1)!;
    const next = await loadIndexedAccountFeedPage(
      env,
      both(ALICE).map((selector) => ({
        ...selector,
        blockStart: BASE,
        cursor: [last.observed_at!, last.block_number!, last.event_index!],
      })),
      3,
    );
    assert.deepEqual(positions(next), [
      [BASE + 2, 1],
      [BASE + 1, 2],
      [BASE + 1, 1],
    ]);
  });

  test("its floor is where the archive stops", async () => {
    assert.deepEqual(await chainCoreAccountWindow(env, "mainnet"), {
      floor: BASE,
      head: BASE + 3,
    });
    assert.equal(await chainCoreAccountWindow({}, "mainnet"), null);
    // Its rows above a cut it reaches down to, and none it does not.
    assert.equal(
      (
        await loadChainCoreAccountTail(
          env,
          both(ALICE),
          "mainnet",
          BASE + 1,
          false,
        )
      )?.length,
      4,
    );
    for (const [store, above] of [
      [env, BASE - 2],
      [{}, BASE],
    ] as const)
      assert.equal(
        await loadChainCoreAccountTail(
          store,
          both(ALICE),
          "mainnet",
          above,
          false,
        ),
        undefined,
      );
  });

  test("its totals are the fold of its rows, grouped in one read", async () => {
    const byGroup = (groups: Record<string, unknown>[] | null | undefined) =>
      [...(groups ?? [])]
        .map((g) => [
          g.event_kind,
          g.netuid,
          g.event_count,
          g.first_block,
          g.last_block,
          g.first_observed,
          g.last_observed,
          Number((g.total_tao as number | null)?.toFixed(9) ?? NaN),
          g.total_alpha,
        ])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    const totals = await loadChainCoreAccountTotals(
      env,
      both(ALICE),
      "mainnet",
      BASE - 1,
    );
    const folded = await loadIndexedAccountFeedGroups(
      env,
      both(ALICE).map((selector) => ({ ...selector, blockStart: BASE })),
    );
    assert.deepEqual(byGroup(totals), byGroup(folded));
    assert.deepEqual(
      byGroup(totals).map((g) => g.slice(0, 5)),
      [
        ["StakeAdded", 7, 4, BASE, BASE + 3],
        ["Withdraw", null, 4, BASE, BASE + 3],
      ],
    );
    // Above the head there is nothing; a cut the core does not reach down
    // to, or no core, declines.
    assert.deepEqual(
      await loadChainCoreAccountTotals(env, both(ALICE), "mainnet", BASE + 3),
      [],
    );
    assert.equal(
      await loadChainCoreAccountTotals(env, both(ALICE), "mainnet", BASE - 2),
      undefined,
    );
    assert.equal(
      await loadChainCoreAccountTotals({}, both(ALICE), "mainnet", BASE - 1),
      undefined,
    );
    // A total is one account's sides with no other bound.
    for (const selectors of [
      [],
      [{ side: "coldkey" as const, account: ALICE, kind: "StakeAdded" }],
      [{ side: "all" as const, account: "*" }],
    ])
      assert.equal(
        await loadChainCoreAccountTotals(env, selectors, "mainnet", BASE - 1),
        undefined,
      );
    // More rows than any aggregate may read decline rather than group part.
    const busy = {
      NATIVE_CHAIN_READ_STORE: {
        store: {
          query: async (text: string) =>
            text.includes("chain.coverage")
              ? [{ floor: 1, head: 9 }]
              : [
                  { event_kind: "StakeAdded", netuid: 7, event_count: 30_000 },
                  {
                    event_kind: "Withdraw",
                    netuid: null,
                    event_count: "20001",
                  },
                ],
        },
      },
    };
    assert.equal(
      await loadChainCoreAccountTotals(busy, both(ALICE), "mainnet", 0),
      undefined,
    );
  });

  test("a core holding every block from genesis answers an account's lifetime alone", async () => {
    const genesis = (rows?: unknown[]) => ({
      NATIVE_CHAIN_READ_STORE: {
        tables: [],
        store: {
          query: async (text: string, values: unknown[] = []) => {
            if (text.includes("chain.coverage"))
              return [{ floor: "0", head: String(BASE + 3) }];
            if (rows) return rows;
            return (await db.query(toPositionalPlaceholders(text), values))
              .rows;
          },
        },
      },
    });
    const lifetime = await loadArchiveAccountGroups(
      genesis(),
      both(ALICE),
      "mainnet",
    );
    assert.equal(lifetime?.whole, true);
    assert.deepEqual(
      lifetime?.groups.map((g) => [g.event_kind, g.event_count]).sort(),
      [
        ["StakeAdded", 4],
        ["Withdraw", 4],
      ],
    );
    // Past the fold's group bound it declines rather than answer part; a
    // group with no kind reads as such.
    const group = {
      event_kind: null,
      netuid: null,
      event_count: 1,
      total_tao: null,
      total_alpha: null,
      first_block: "1",
      last_block: "1",
      first_observed: "60000",
      last_observed: "60000",
    };
    assert.equal(
      await loadArchiveAccountGroups(
        genesis(new Array(4097).fill(group)),
        both(ALICE),
        "mainnet",
      ),
      undefined,
    );
    assert.deepEqual(
      (
        await loadArchiveAccountGroups(genesis([group]), both(ALICE), "mainnet")
      )?.groups.map((g) => [g.event_kind, g.first_observed]),
      [[null, 60000]],
    );
    // Short of genesis, with no archive bound, or on a network the core
    // does not hold: nothing to answer from.
    for (const network of ["mainnet", "testnet"] as const)
      assert.equal(
        await loadArchiveAccountGroups(env, both(ALICE), network),
        undefined,
      );
  });
});
