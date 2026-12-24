// The stake reads behind /subnets/{netuid}/holders, /chain/holders,
// /validators/{hotkey}/nominators, /accounts/{ss58}/positions, the nominator
// counts and the owner's stake split (src/db/state-stake-reads.ts), on a real
// engine (PGlite) holding the state migrations, and the loaders answering from
// the seam (src/stake-state-store.ts) alone, since the app ledgers retired with
// the stake sync lanes (MET-7467).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test } from "vitest";
import { StateSyncSchema } from "../schemas-src/state-sync.ts";
import { loadChainHolders } from "../src/chain-holders.ts";
import {
  createStateStakeReads,
  withStateNominatorCounts,
  withStateOwnerPositions,
} from "../src/db/state-stake-reads.ts";
import { createPgStateSyncStore } from "../src/db/state-sync.ts";
import type { NeuronSummaryStore } from "../src/neuron-summary-store.ts";
import {
  loadAccountPositionsFromStore,
  POSITION_SCAN_CAP,
} from "../src/nominator-positions-hot-tier.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import {
  selectedStakeStateStore,
  type StakeStateStore,
} from "../src/stake-state-store.ts";
import type { SubnetEnrichmentStore } from "../src/subnet-enrichment-store.ts";
import {
  buildSubnetHolders,
  loadSubnetHolders,
} from "../src/subnet-holders.ts";
import { topHoldersHoldings } from "../src/top-holders-holdings.ts";
import { loadNominatorPositions } from "../src/validator-nominator-positions.ts";

const k = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const ss58 = (n: number) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(k(n).slice(2), "hex")))!;
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const at = (block: number) => T0 + block * 12_000;
const read = (block: number) => ({
  block_number: block,
  block_hash: `0x${"ab".repeat(32)}`,
  block_time: at(block),
  chunk: { index: 0, count: 1 },
});
const whole = { from: null, to: null };

// Keys: coldkeys 1..5, hotkeys 11..13.
const [C1, C2, C3, C4, C5] = [1, 2, 3, 4, 5];
const [H1, H2, H3] = [11, 12, 13];

describe("the stake reads", () => {
  let db: PGlite;
  let statements: string[];
  const run =
    (runner: PGlite | { query: PGlite["query"] }) =>
    async <T>(text: string, values: unknown[] = []) =>
      (await runner.query(toPositionalPlaceholders(text), values)).rows as T[];
  const state = () => ({
    query: async <T>(text: string, values: unknown[] = []) => {
      statements.push(text);
      return run(db)<T>(text, values);
    },
  });
  const write = (body: unknown) =>
    createPgStateSyncStore(
      {
        read: { query: run(db) },
        transaction: (callback) =>
          db.transaction((tx) =>
            callback({ query: run(tx as unknown as PGlite) }),
          ),
      },
      { query: async <T>() => [] as T[] },
    ).write(StateSyncSchema.parse(body));

  const shares = (block: number, rows: [number, number, number, string][]) =>
    write({
      family: "stake-shares",
      ...read(block),
      range: whole,
      rows: rows.map(([coldkey, hotkey, netuid, held]) => ({
        coldkey: k(coldkey),
        hotkey: k(hotkey),
        netuid,
        shares: held,
      })),
    });
  const alpha = (
    block: number,
    subnets: {
      netuid: number;
      epoch: number;
      pools: [number, string, string][];
    }[],
  ) =>
    write({
      family: "hotkey-alpha",
      ...read(block),
      range: whole,
      subnets: subnets.map(({ netuid, epoch, pools }) => ({
        netuid,
        epoch_block: epoch,
        hotkeys: pools.map(([hotkey]) => k(hotkey)),
        total_alpha: pools.map(([, total]) => total),
        total_shares: pools.map(([, , held]) => held),
      })),
    });

  /** Subnet 1: H1 holds 3.5 alpha over 350 shares (C1 100, C2 250) and H2
   * 1 alpha over 50 shares (C1); H3 has shares and no epoch row. Subnet 2:
   * H1 holds 9 alpha over 90 shares (C3). Root: C4 on H1. The newest epoch
   * rows (block 90) win over the older ones (block 50). As the producer
   * does, each pass walks the shares at the epoch rows' block too, and the
   * newest shares pass (block 100) runs no new epoch. */
  const positions: [number, number, number, string][] = [
    [C1, H1, 1, "100"],
    [C2, H1, 1, "250"],
    [C1, H2, 1, "50"],
    [C5, H3, 1, "10"],
    [C3, H1, 2, "90"],
    [C4, H1, 0, "5"],
  ];
  const seed = async () => {
    await alpha(50, [
      { netuid: 1, epoch: 40, pools: [[H1, "1", "1"]] },
      { netuid: 2, epoch: 40, pools: [[H1, "1", "1"]] },
    ]);
    await alpha(90, [
      {
        netuid: 1,
        epoch: 80,
        pools: [
          [H1, "3500000000", "350"],
          [H2, "1000000000", "50"],
          [H3, "0", "0"],
        ],
      },
      { netuid: 0, epoch: 80, pools: [[H1, "5000000000", "5"]] },
    ]);
    await shares(90, positions);
    // Subnet 2's newest row is its own, a later observation.
    await alpha(95, [
      { netuid: 2, epoch: 85, pools: [[H1, "9000000000", "90"]] },
    ]);
    await shares(95, positions);
    await shares(100, positions);
  };

  beforeEach(async () => {
    statements = [];
    db = new PGlite();
    for (const name of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0070_state_subnets_and_stake.sql",
      "0073_state_chain_census.sql",
      "0089_state_param_scopes.sql",
      "0129_stake_shares_closed.sql",
      "0145_state_history.sql",
      // The daily price the top holders read (0080 copies the snapshots'
      // pool half, so their table comes first).
      "0022_closed_day_revisions.sql:subnet_snapshots",
      "0074_market.sql",
      "0078_market_economics.sql",
      "0133_basket_targets_count.sql",
      "0080_market_pool_days.sql",
    ]) {
      const [file, table] = name.split(":");
      const text = readFileSync(
        new URL(`../migrations/postgres/${file}`, import.meta.url),
        "utf8",
      );
      if (table === undefined) await db.exec(text);
      else
        await db.exec(
          "CREATE SCHEMA IF NOT EXISTS app; " +
            text.match(
              new RegExp(`CREATE TABLE app\\.${table} \\([\\s\\S]*?\\n\\);`),
            )![0],
        );
    }
    await db.exec("SET search_path TO state");
  });

  test("every read answers null before the producer observed stake", async () => {
    const reads = createStateStakeReads(state());
    assert.equal(await reads.subnetHolders(1, 5), null);
    assert.equal(await reads.chainHolders(), null);
    assert.equal(await reads.validatorNominators(ss58(H1)), null);
    assert.equal(await reads.accountPositions(ss58(C1), 5), null);
    assert.equal(await reads.nominatorCounts([ss58(H1)]), null);
    assert.equal(await reads.ownerPositions(1), null);
    // The holder reads need both families: shares alone are not priced.
    await shares(100, [[C1, H1, 1, "1"]]);
    assert.equal(await reads.subnetHolders(1, 5), null);
    assert.equal(await reads.chainHolders(), null);
    assert.equal(await reads.validatorNominators(ss58(H1)), null);
  });

  test("a subnet's holders are priced against its newest epoch", async () => {
    await seed();
    const reads = createStateStakeReads(state());
    const held = await reads.subnetHolders(1, 1);
    assert.deepEqual(held, {
      rows: [{ coldkey: ss58(C2), alpha: 2.5, hotkey_count: 1 }],
      aggregate: {
        holder_count: 2,
        total_alpha: 4.5,
        positions_captured_at: at(90),
        top5_alpha: 4.5,
        top10_alpha: 4.5,
        top20_alpha: 4.5,
      },
      capturedAt: at(90),
      block: 90,
      registration: null,
    });
    assert.deepEqual((await reads.subnetHolders(1, 5))!.rows, [
      { coldkey: ss58(C2), alpha: 2.5, hotkey_count: 1 },
      { coldkey: ss58(C1), alpha: 2, hotkey_count: 2 },
    ]);
    // A subnet with no epoch row has no priced holder, stamped by the pass.
    assert.deepEqual(await reads.subnetHolders(7, 5), {
      rows: [],
      aggregate: {
        holder_count: 0,
        total_alpha: null,
        positions_captured_at: null,
        top5_alpha: null,
        top10_alpha: null,
        top20_alpha: null,
      },
      capturedAt: at(95),
      block: null,
      registration: null,
    });
    await assert.rejects(reads.subnetHolders(0, 5), /holders identity/);
    await assert.rejects(reads.subnetHolders(1, 0), /holders limit/);
  });

  test("a subnet is read at one block: its newest epoch's, shares and pools both", async () => {
    // Pass 90 walks subnet 1's epoch and every share at one block.
    await alpha(90, [
      {
        netuid: 1,
        epoch: 80,
        pools: [
          [H1, "3500000000", "350"],
          [H2, "1000000000", "50"],
        ],
      },
    ]);
    await shares(90, [
      [C1, H1, 1, "100"],
      [C2, H1, 1, "250"],
      [C1, H2, 1, "50"],
    ]);
    // Pass 100 runs no new epoch (the same epoch's row is not written
    // again), while C2 adds shares, C3 joins and C1 leaves H2.
    await alpha(100, [
      { netuid: 1, epoch: 80, pools: [[H1, "9000000000", "900"]] },
    ]);
    const later: [number, number, number, string][] = [
      [C1, H1, 1, "100"],
      [C2, H1, 1, "700"],
      [C3, H1, 1, "100"],
    ];
    await shares(100, later);
    const reads = createStateStakeReads(state());
    // Every read answers at block 90, where the pool totals were read: the
    // later shares are not priced against the earlier pools, and the
    // position C1 closed after it still stood there.
    const held = await reads.subnetHolders(1, 5);
    assert.equal(held!.block, 90);
    assert.deepEqual(held!.rows, [
      { coldkey: ss58(C2), alpha: 2.5, hotkey_count: 1 },
      { coldkey: ss58(C1), alpha: 2, hotkey_count: 2 },
    ]);
    assert.equal(held!.aggregate.total_alpha, 4.5);
    const [chain] = (await reads.chainHolders())!.rows;
    assert.equal(chain.observed_block, 90);
    assert.equal(chain.holder_count, 2);
    assert.deepEqual(
      (await reads.validatorNominators(ss58(H1)))!.rows.map((row) => [
        row.coldkey,
        row.alpha,
        row.observed_block,
      ]),
      [
        [ss58(C2), 2.5, 90],
        [ss58(C1), 1, 90],
      ],
    );
    assert.deepEqual(
      (await reads.accountPositions(ss58(C1), 5))!.rows.map((row) => [
        row.hotkey,
        row.alpha,
        row.share_fraction,
        row.observed_block,
      ]),
      [
        [ss58(H1), 1, 100 / 350, 90],
        [ss58(H2), 1, 1, 90],
      ],
    );
    assert.deepEqual((await reads.accountPositions(ss58(C3), 5))!.rows, []);
    // The next epoch moves the answer to its block, with the shares there.
    await alpha(110, [
      { netuid: 1, epoch: 105, pools: [[H1, "9000000000", "900"]] },
    ]);
    await shares(110, later);
    const moved = await reads.subnetHolders(1, 5);
    assert.equal(moved!.block, 110);
    assert.deepEqual(moved!.rows, [
      { coldkey: ss58(C2), alpha: 7, hotkey_count: 1 },
      { coldkey: ss58(C1), alpha: 1, hotkey_count: 1 },
      { coldkey: ss58(C3), alpha: 1, hotkey_count: 1 },
    ]);
    // A subnet with no epoch row is read at the shares pass, unpriced.
    await shares(120, [...later, [C1, H3, 9, "5"]]);
    assert.deepEqual(
      (await reads.accountPositions(ss58(C1), 5))!.rows.find(
        (row) => row.netuid === 9,
      ),
      {
        hotkey: ss58(H3),
        netuid: 9,
        share_fraction: 1,
        alpha: null,
        observed_block: 120,
        captured_at: at(120),
      },
    );
  });

  test("every subnet's concentration is computed once per pass pair", async () => {
    await seed();
    const reads = createStateStakeReads(state());
    const expected = {
      rows: [
        {
          netuid: 1,
          holder_count: 2,
          total_alpha: 4.5,
          top1_alpha: 2.5,
          top5_alpha: 4.5,
          top10_alpha: 4.5,
          top20_alpha: 4.5,
          top_holder: ss58(C2),
          observed_block: 90,
          positions_captured_at: at(90),
        },
        {
          netuid: 2,
          holder_count: 1,
          total_alpha: 9,
          top1_alpha: 9,
          top5_alpha: 9,
          top10_alpha: 9,
          top20_alpha: 9,
          top_holder: ss58(C3),
          observed_block: 95,
          positions_captured_at: at(95),
        },
      ],
      // The oldest pool any row was valued against.
      capturedAt: at(90),
    };
    assert.deepEqual(await reads.chainHolders(), expected);
    const before = statements.length;
    assert.deepEqual(await reads.chainHolders(), expected);
    // Only the observation was read again.
    assert.equal(statements.length, before + 1);
    // A new pass is a new answer, each subnet read at its own newest
    // epoch: subnet 1's moves with it, subnet 2's stays at block 95.
    await alpha(110, [
      { netuid: 1, epoch: 105, pools: [[H1, "1000000000", "100"]] },
    ]);
    await shares(110, [[C1, H1, 1, "100"]]);
    const moved = await reads.chainHolders();
    assert.deepEqual(
      moved!.rows.map((row) => [
        row.netuid,
        row.top_holder,
        row.observed_block,
      ]),
      [
        [1, ss58(C1), 110],
        [2, ss58(C3), 95],
      ],
    );
  });

  test("a chain with no priced holder is stamped by the alpha pass", async () => {
    await alpha(90, []);
    await shares(100, [[C1, H1, 1, "1"]]);
    const reads = createStateStakeReads(state());
    assert.deepEqual(await reads.chainHolders(), {
      rows: [],
      capturedAt: at(90),
    });
    assert.deepEqual(await reads.validatorNominators(ss58(H1)), {
      rows: [],
      capturedAt: at(90),
    });
  });

  test("a failed concentration read is not kept", async () => {
    await seed();
    let fail = true;
    const flaky = {
      query: async <T>(text: string, values: unknown[] = []) => {
        if (fail && text.includes("ranked")) {
          fail = false;
          throw new Error("down");
        }
        return run(db)<T>(text, values);
      },
    };
    const reads = createStateStakeReads(flaky);
    await assert.rejects(reads.chainHolders(), /down/);
    assert.equal((await reads.chainHolders())!.rows.length, 2);
  });

  test("a failure behind a newer pass does not evict the newer answer", async () => {
    let block = 1;
    let ranked = 0;
    let fail!: (error: Error) => void;
    const reads = createStateStakeReads({
      query: async <T>(text: string) => {
        if (text.startsWith("SELECT family"))
          return [
            { family: "stake_shares", block: String(block), ms: "1" },
            { family: "hotkey_alpha", block: "1", ms: "1" },
          ] as T[];
        ranked += 1;
        if (ranked === 1)
          return new Promise<T[]>((_, reject) => {
            fail = reject;
          });
        return [] as T[];
      },
    });
    const first = reads.chainHolders();
    while (ranked === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    block = 2;
    assert.deepEqual(await reads.chainHolders(), { rows: [], capturedAt: 1 });
    fail(new Error("old pass down"));
    await assert.rejects(first, /old pass down/);
    assert.deepEqual(await reads.chainHolders(), { rows: [], capturedAt: 1 });
    assert.equal(ranked, 2);
  });

  test("a validator's nominators, one row per coldkey and subnet", async () => {
    await seed();
    const reads = createStateStakeReads(state());
    assert.deepEqual(await reads.validatorNominators(ss58(H1)), {
      rows: [
        {
          coldkey: ss58(C3),
          netuid: 2,
          alpha: 9,
          observed_block: 95,
          positions_captured_at: at(95),
        },
        {
          coldkey: ss58(C2),
          netuid: 1,
          alpha: 2.5,
          observed_block: 90,
          positions_captured_at: at(90),
        },
        {
          coldkey: ss58(C1),
          netuid: 1,
          alpha: 1,
          observed_block: 90,
          positions_captured_at: at(90),
        },
      ],
      capturedAt: at(90),
    });
    // An unpriced hotkey has no nominator to rank; an address that is not
    // one has none to find.
    assert.deepEqual((await reads.validatorNominators(ss58(H3)))!.rows, []);
    assert.deepEqual(await reads.validatorNominators("not-an-address"), {
      rows: [],
      capturedAt: at(95),
    });
  });

  test("an account's positions carry their pool's share", async () => {
    await seed();
    const reads = createStateStakeReads(state());
    assert.equal(
      await reads.accountPositions(ss58(C1), 5).then((r) => r!.capturedAt),
      at(100),
    );
    const positions = (await reads.accountPositions(ss58(C1), 5))!.rows;
    // Each position's alpha is priced against its pool's newest epoch:
    // 100 of H1's 350 shares over 3.5 alpha, all 50 of H2's over 1.
    assert.deepEqual(positions, [
      {
        hotkey: ss58(H1),
        netuid: 1,
        share_fraction: 100 / 350,
        alpha: 1,
        observed_block: 90,
        captured_at: at(90),
      },
      {
        hotkey: ss58(H2),
        netuid: 1,
        share_fraction: 1,
        alpha: 1,
        observed_block: 90,
        captured_at: at(90),
      },
    ]);
    assert.equal((await reads.accountPositions(ss58(C1), 1))!.rows.length, 1);
    // An unpriced pool still has a share, and no alpha; root is outside the
    // ledger.
    assert.deepEqual((await reads.accountPositions(ss58(C5), 5))!.rows, [
      {
        hotkey: ss58(H3),
        netuid: 1,
        share_fraction: 1,
        alpha: null,
        observed_block: 90,
        captured_at: at(90),
      },
    ]);
    assert.deepEqual((await reads.accountPositions(ss58(C4), 5))!.rows, []);
    assert.deepEqual(await reads.accountPositions("nope", 5), {
      rows: [],
      capturedAt: at(100),
    });
    await assert.rejects(
      reads.accountPositions(ss58(C1), 0),
      /positions limit/,
    );
  });

  test("an account's positions are its own alpha, not its neuron's stake (MET-7467)", async () => {
    // Chain at block 9636783. SN19: the coldkey holds 176586879079095 of
    // hotkey H1's 207626386352173 shares, the pool's alpha equal to its
    // shares; H1's neuron stake adds what it inherits from its parents and
    // their weighted root stake, and fraction x that served 995,133.89 for
    // 176,586.879 alpha. SN64: H2 holds no UID, so no neuron prices it, and
    // its position (AlphaV2 474007607363897298169e-7 of
    // TotalHotkeySharesV2 176678469769507341322e-6 over 228068255847296
    // alpha) was dropped as unpriceable.
    await alpha(90, [
      {
        netuid: 19,
        epoch: 80,
        pools: [[H1, "207626386352173", "207626386352173"]],
      },
      {
        netuid: 64,
        epoch: 80,
        pools: [[H2, "228068255847296", "176678469769507.341322"]],
      },
    ]);
    const held: [number, number, number, string][] = [
      [C1, H1, 19, "176586879079095"],
      [C2, H1, 19, "31039507273078"],
      [C1, H2, 64, "47400760736389.7298169"],
    ];
    await shares(90, held);
    await shares(100, held);
    let neuronReads = 0;
    const env = {
      STAKE_STATE_STORE: createStateStakeReads(state()),
      NEURON_VIEW_STORE: {
        rows: async () => {
          neuronReads += 1;
          return [{ hotkey: ss58(H1), netuid: 19, stake_tao: 1_170_055.61 }];
        },
      },
    };
    const hot = await loadAccountPositionsFromStore(
      env as unknown as Env,
      ss58(C1),
    );
    assert.deepEqual(hot!.positions, [
      {
        hotkey: ss58(H1),
        netuid: 19,
        share_fraction: 0.850503,
        quantity_basis: "pool_shares",
        stake_alpha: 176_586.879079095,
        stake_tao: 176_586.879079095,
        observed_block: 90,
      },
      {
        hotkey: ss58(H2),
        netuid: 64,
        // Of the pool's own total, not of the one holder this test wrote.
        share_fraction: 0.268288,
        quantity_basis: "pool_shares",
        stake_alpha: 61_188.03746198837,
        stake_tao: 61_188.037461988,
        observed_block: 90,
      },
    ]);
    assert.equal(hot!.total_stake_alpha, 237_774.916541083);
    assert.equal(hot!.degraded, undefined);
    assert.equal(neuronReads, 0);
  });

  test("nominator counts are distinct coldkeys, root included, once per pass", async () => {
    await seed();
    const reads = createStateStakeReads(state());
    const asked = [ss58(H1), ss58(H2), ss58(H1), "nope", ss58(99)];
    const expected = [
      { hotkey: ss58(H1), nominator_count: 4, scan_at: at(100) },
      { hotkey: ss58(H2), nominator_count: 1, scan_at: at(100) },
      { hotkey: "nope", nominator_count: null, scan_at: at(100) },
      { hotkey: ss58(99), nominator_count: null, scan_at: at(100) },
    ];
    assert.deepEqual(await reads.nominatorCounts(asked), expected);
    const before = statements.length;
    assert.deepEqual(await reads.nominatorCounts(asked), expected);
    assert.equal(statements.length, before + 1);
  });

  test("a subnet's positions with their shares, in the ledger's order", async () => {
    await seed();
    const reads = createStateStakeReads(state());
    const expected = [
      { coldkey: ss58(C1), hotkey: ss58(H1), share_fraction: 100 / 350 },
      { coldkey: ss58(C2), hotkey: ss58(H1), share_fraction: 250 / 350 },
      { coldkey: ss58(C1), hotkey: ss58(H2), share_fraction: 1 },
      { coldkey: ss58(C5), hotkey: ss58(H3), share_fraction: 1 },
    ].sort(
      (a, b) =>
        (a.hotkey < b.hotkey ? -1 : a.hotkey > b.hotkey ? 1 : 0) ||
        (a.coldkey < b.coldkey ? -1 : a.coldkey > b.coldkey ? 1 : 0),
    );
    assert.deepEqual(await reads.ownerPositions(1), expected);
    assert.deepEqual(await reads.ownerPositions(0), []);
    assert.deepEqual(await reads.ownerPositions(70000), []);
    await assert.rejects(reads.ownerPositions(1.5), /subnet identity/);
  });

  test("a subnet past the complete-row budget is refused", async () => {
    const many = Array.from({ length: 100001 }, (_, i) => ({
      coldkey: k(i + 1).slice(2),
      hotkey: k(H1).slice(2),
      share_fraction: 0,
    }));
    const reads = createStateStakeReads({
      query: async <T>(text: string) =>
        (text.startsWith("SELECT family")
          ? [{ family: "stake_shares", block: "1", ms: "1" }]
          : many) as T[],
    });
    await assert.rejects(reads.ownerPositions(1), /complete-row budget/);
  });

  test("the top holders rank free balance, priced stake and their sum", async () => {
    await seed();
    const market = {
      query: async <T>(text: string, values: unknown[] = []) =>
        run(db)<T>(text.replace(/\bpool_days\b/g, "market.pool_days"), values),
    };
    const price = (netuid: number, day: string, alpha: number) =>
      db.query(
        "INSERT INTO market.pool_days (netuid, day, sampled, observed_at, alpha_price) " +
          "VALUES ($1, $2, false, now(), $3)",
        [netuid, day, alpha],
      );
    // Subnet 1's newest day prices it at 2; subnet 2's newest day carries
    // no price, so its positions are not valued.
    await price(1, "2026-11-30", 5);
    await price(1, "2026-12-01", 2);
    await price(2, "2026-11-30", 3);
    await price(2, "2026-12-01", 0);
    const reads = createStateStakeReads(state(), market);
    // Stake alone is not the leaderboard: balances are its other leg.
    assert.equal(await reads.topHoldings(10), null);
    await write({
      family: "balances",
      ...read(120),
      range: whole,
      rows: [
        [C1, "2000000000"],
        [C3, "500000000"],
        [C4, "3000000000"],
        [C5, "0"],
      ].map(([account, free]) => ({
        account: k(account as number),
        free,
        reserved: "7",
        frozen: "0",
      })),
    });
    assert.equal(await createStateStakeReads(state()).topHoldings(10), null);
    await assert.rejects(reads.topHoldings(0), /top holders cap/);

    const byKey = (held: { rows: Record<string, unknown>[] } | null) =>
      [...held!.rows].sort((a, b) =>
        String(a.ss58).localeCompare(String(b.ss58)),
      );
    const row = (coldkey: number, free: number, delegated: number) => ({
      ss58: ss58(coldkey),
      free_tao: free,
      delegated_tao: delegated,
      total_tao: free + delegated,
    });
    // C1: 1 alpha on each of H1 and H2 at 2 TAO; C2: 2.5 alpha on H1.
    const all = await reads.topHoldings(10);
    assert.deepEqual(
      byKey(all),
      [row(C1, 2, 4), row(C2, 0, 5), row(C3, 0.5, 0), row(C4, 3, 0)].sort(
        (a, b) => a.ss58.localeCompare(b.ss58),
      ),
    );
    // The oldest observation it rests on: the hotkey alpha pass.
    assert.equal(all!.capturedAt, at(95));
    // One of each sort: C4 by free, C2 by delegated, C1 by total.
    assert.deepEqual(
      byKey(await reads.topHoldings(1)),
      [row(C1, 2, 4), row(C2, 0, 5), row(C4, 3, 0)].sort((a, b) =>
        a.ss58.localeCompare(b.ss58),
      ),
    );
  });

  test("the wrapped stores answer nothing until stake is observed", async () => {
    // The app ledgers they delegated to retired with the stake sync lanes
    // (MET-7467): before the producer has observed stake there is no count and
    // no position to serve, and the stores' other reads still delegate.
    const reads = createStateStakeReads(state());
    const summary = withStateNominatorCounts(reads, {
      completeRows: async () => [{ kept: true }],
    } as unknown as Omit<NeuronSummaryStore, "nominatorCounts">);
    const enrichment = withStateOwnerPositions(reads, {
      ownerColdkey: async () => "owner",
    } as unknown as Omit<SubnetEnrichmentStore, "ownerPositions">);
    assert.deepEqual(await summary.nominatorCounts([ss58(H1)]), []);
    assert.deepEqual(await summary.completeRows(), [{ kept: true }]);
    assert.deepEqual(await enrichment.ownerPositions(1), []);
    assert.equal(await enrichment.ownerColdkey(1), "owner");
    await seed();
    assert.equal(
      (await summary.nominatorCounts([ss58(H2)]))[0].nominator_count,
      1,
    );
    assert.equal((await enrichment.ownerPositions(2)).length, 1);
  });
});

describe("the loaders answer from the stake seam alone", () => {
  const seam = (overrides: Partial<StakeStateStore>): StakeStateStore => ({
    subnetHolders: async () => null,
    chainHolders: async () => null,
    validatorNominators: async () => null,
    accountPositions: async () => null,
    topHoldings: async () => null,
    ...overrides,
  });
  const env = (store: StakeStateStore) => ({ STAKE_STATE_STORE: store });
  const down = async () => {
    throw new Error("down");
  };

  test("the seam is selected only when bound", () => {
    assert.equal(selectedStakeStateStore(undefined), null);
    assert.equal(selectedStakeStateStore({}), null);
    assert.equal(selectedStakeStateStore({ STAKE_STATE_STORE: {} }), null);
    const store = seam({});
    assert.equal(selectedStakeStateStore(env(store)), store);
  });

  test("subnet holders", async () => {
    const answered = await loadSubnetHolders(
      3,
      { limit: 2 },
      env(
        seam({
          subnetHolders: async (netuid, limit) => ({
            rows: [{ coldkey: "c", alpha: netuid, hotkey_count: limit }],
            aggregate: { holder_count: 1, total_alpha: 3, top5_alpha: 3 },
            capturedAt: 9,
            block: 7,
            registration: { registered_at_block: 3, ended_at_block: 8 },
          }),
        }),
      ),
    );
    assert.deepEqual(answered.rows, [
      { coldkey: "c", alpha: 3, hotkey_count: 2 },
    ]);
    assert.equal(answered.aggregate!.holderCount, 1);
    assert.equal(answered.capturedAt, 9);
    assert.equal(answered.block, 7);
    const card = buildSubnetHolders(answered, 3);
    assert.equal(card.registered_at_block, 3);
    assert.equal(card.registration_ended_at_block, 8);
    assert.equal(answered.decline, null);
    // Before the pass the pool totals are unproven; on failure, unavailable.
    const before = await loadSubnetHolders(3, {}, env(seam({})));
    assert.equal(before.decline, "pool_totals_unproven");
    const failed = await loadSubnetHolders(
      3,
      {},
      env(seam({ subnetHolders: down })),
    );
    assert.equal(failed.decline, "unavailable");
    // Root declines before anything is asked.
    const root = await loadSubnetHolders(
      0,
      {},
      env(seam({ subnetHolders: down })),
    );
    assert.equal(root.decline, "root_not_in_alpha_map");
  });

  test("top holders' holdings", async () => {
    const rows = [
      { ss58: "a", free_tao: 1, delegated_tao: 0, total_tao: 1 },
      { ss58: "b", free_tao: 0, delegated_tao: 2, total_tao: 2 },
    ];
    const held = await topHoldersHoldings(
      env(
        seam({ topHoldings: async () => ({ rows, capturedAt: 7 }) }),
      ) as never,
      5,
    );
    assert.deepEqual(held, {
      cells: new Map([
        ["a", { free_tao: 1, delegated_tao: 0, total_tao: 1 }],
        ["b", { free_tao: 0, delegated_tao: 2, total_tao: 2 }],
      ]),
      sorts: ["free_tao", "delegated_tao", "total_tao"],
      capturedAt: 7,
    });
    // An empty answer is no leg, and so are a failed one and an unobserved
    // state.
    assert.equal(
      await topHoldersHoldings(
        env(
          seam({ topHoldings: async () => ({ rows: [], capturedAt: 1 }) }),
        ) as never,
      ),
      null,
    );
    assert.equal(
      await topHoldersHoldings(env(seam({ topHoldings: down })) as never),
      null,
    );
    assert.equal(await topHoldersHoldings(env(seam({})) as never), null);
  });

  test("chain holders", async () => {
    const answered = await loadChainHolders(
      env(
        seam({
          chainHolders: async () => ({ rows: [{ netuid: 1 }], capturedAt: 4 }),
        }),
      ),
    );
    assert.deepEqual(answered, {
      rows: [{ netuid: 1 }],
      capturedAt: 4,
      decline: null,
    });
    const before = await loadChainHolders(env(seam({})));
    assert.equal(before.decline, "pool_totals_unproven");
    const failed = await loadChainHolders(env(seam({ chainHolders: down })));
    assert.equal(failed.decline, "unavailable");
  });

  test("a validator's nominators", async () => {
    const answered = await loadNominatorPositions(
      "h",
      env(
        seam({
          validatorNominators: async (hotkey) => ({
            rows: [{ coldkey: hotkey }],
            capturedAt: 4,
          }),
        }),
      ),
    );
    assert.deepEqual(answered, {
      rows: [{ coldkey: "h" }],
      capturedAt: 4,
      decline: null,
    });
    const before = await loadNominatorPositions("h", env(seam({})));
    assert.equal(before.decline, "pool_totals_unproven");
    const failed = await loadNominatorPositions(
      "h",
      env(seam({ validatorNominators: down })),
    );
    assert.equal(failed.decline, "unavailable");
  });

  test("an account's positions", async () => {
    const coldkey = ss58(1);
    const hotkey = ss58(11);
    let asked = 0;
    const store = seam({
      accountPositions: async (account, limit) => {
        asked += 1;
        assert.equal(account, coldkey);
        assert.equal(limit, POSITION_SCAN_CAP + 1);
        return {
          rows: [
            {
              hotkey,
              netuid: 1,
              share_fraction: 0.5,
              alpha: 5,
              captured_at: at(1),
            },
          ],
          capturedAt: at(1),
        };
      },
    });
    const hot = await loadAccountPositionsFromStore(
      env(store) as unknown as Env,
      coldkey,
    );
    assert.equal(hot!.position_count, 1);
    assert.equal(hot!.positions[0].stake_tao, 5);
    assert.equal(hot!.captured_at, new Date(at(1)).toISOString());
    assert.equal(asked, 1);

    // A zero is stamped with the state's pass.
    const empty = seam({
      accountPositions: async () => ({ rows: [], capturedAt: at(2) }),
    });
    const zero = await loadAccountPositionsFromStore(
      env(empty) as unknown as Env,
      coldkey,
    );
    assert.equal(zero!.position_count, 0);
    assert.equal(zero!.captured_at, new Date(at(2)).toISOString());

    // A failed read, an unobserved state and no seam all decline.
    for (const declined of [
      env(seam({ accountPositions: down })),
      env(seam({})),
      {},
    ])
      assert.equal(
        await loadAccountPositionsFromStore(
          declined as unknown as Env,
          coldkey,
        ),
        null,
      );
  });
});
