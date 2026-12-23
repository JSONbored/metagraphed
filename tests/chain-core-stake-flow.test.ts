// The stake-flow windows from the chain core (src/chain-core-stake-flow.ts):
// the same rows the retired lane's statement gave through the derived
// account_events table, grouped from the account index with no event joined
// to chain.blocks, and the route cards built from them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, test } from "vitest";
import { chainCoreProjectionReader } from "../src/chain-core-projection.ts";
import {
  loadChainCoreStakeFlow,
  loadChainStakeFlow,
  loadSubnetStakeFlowFromChainCore,
  STAKE_FLOW_MEMO_CAP,
  STAKE_FLOW_MEMO_MS,
  UNCACHED_STAKE_FLOW_COLD_DAYS,
} from "../src/chain-core-stake-flow.ts";
import { buildChainStakeFlow } from "../src/chain-stake-flow.ts";
import { buildStakeFlow } from "../src/stake-flow.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { chainCoreStakeFlowEnv } from "./helpers/cold-tier-env.ts";

afterEach(() => resetModuleState());

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 4, 0);
const FIRST = 9_590_000;
/** Blocks 12 s apart ending at NOW: 10,000 of them, about 33 hours. */
const COUNT = 10_000;
const FLOOR_TIME = NOW - (COUNT - 1) * 12_000;
const CUTOFF = NOW - DAY;

/** The statement the retired stake-flow lane issued, the oracle here. */
const LANE_SQL =
  "SELECT netuid, event_kind, COALESCE(SUM(amount_tao), 0) AS total_tao, " +
  "COUNT(*) AS event_count, MAX(observed_at) AS last_observed " +
  "FROM chain.account_events WHERE event_kind IN ('StakeAdded', 'StakeRemoved') " +
  `AND observed_at >= ${CUTOFF} GROUP BY netuid, event_kind`;

type Row = Record<string, unknown>;
type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  Plans?: PlanNode[];
};

/** Each block holds two events of each (netuid, stake kind) it names and a
 * transfer: every 11th names no subnet, every 7th event has no amount, and
 * every amount is whole TAO, so a float sum is exact either way. */
async function fixture() {
  const db = new PGlite();
  for (const file of [
    "0057_chain_core.sql",
    "0058_chain_core_reads.sql",
    "0059_chain_core_block_time.sql",
  ])
    await db.exec(
      readFileSync(
        new URL(`../migrations/postgres/${file}`, import.meta.url),
        "utf8",
      ),
    );
  await db.exec(`
    SELECT chain.ensure_partitions('finney', ${FIRST}, ${FIRST + COUNT});
    INSERT INTO chain.event_kinds (pallet, name) VALUES
      ('SubtensorModule', 'StakeAdded'), ('SubtensorModule', 'StakeRemoved'),
      ('Balances', 'Transfer');
    INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
    VALUES (decode(repeat('01', 32), 'hex'), repeat('5', 48), 'finney', 0);
    INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
      produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
    SELECT 'finney', ${FIRST} + g, decode(lpad(to_hex(${FIRST} + g), 64, '0'), 'hex'),
      497, to_timestamp((${NOW} - (${COUNT - 1} - g) * 12000) / 1000.0), 1, 5, 0, 0, now()
    FROM generate_series(0, ${COUNT - 1}) g;
    INSERT INTO chain.account_events (network_id, block_number, event_index, kind,
      hotkey, netuid, amount_rao)
    SELECT 'finney', ${FIRST} + g, e,
      (SELECT kind FROM chain.event_kinds WHERE name = CASE WHEN e = 4 THEN 'Transfer'
        WHEN e % 2 = 0 THEN 'StakeAdded' ELSE 'StakeRemoved' END),
      1, CASE WHEN g % 11 = 0 THEN NULL ELSE g % 4 END,
      CASE WHEN (g + e) % 7 = 0 THEN NULL ELSE ((g + e) % 5)::bigint * 1000000000 END
    FROM generate_series(0, ${COUNT - 1}) g, generate_series(0, 4) e;
    INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
    SELECT 'finney', f, ${FIRST}, ${FIRST + COUNT - 1}
    FROM unnest(ARRAY['blocks', 'extrinsics', 'events', 'account_events']) f;`);
  const seen: { text: string; values: unknown[] }[] = [];
  const store = {
    query: async <R>(text: string, values: unknown[] = []) => {
      seen.push({ text, values });
      return (await db.query(toPositionalPlaceholders(text), values))
        .rows as R[];
    },
  };
  const env = {
    NATIVE_PROJECTIONS: "enabled",
    NATIVE_CHAIN_READ_STORE: { tables: [], store },
  };
  return { db, store, env, seen };
}

/** One line per row, numbers as numbers, in one order. */
const lines = (rows: Row[]) =>
  rows
    .map((row) =>
      JSON.stringify({
        netuid: row.netuid === null ? null : Number(row.netuid),
        event_kind: row.event_kind,
        total_tao: Number(row.total_tao),
        event_count: Number(row.event_count),
        last_observed: Number(row.last_observed),
      }),
    )
    .sort();

async function plan(db: PGlite, text: string, values: unknown[]) {
  const { rows } = await db.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
    `EXPLAIN (FORMAT JSON) ${toPositionalPlaceholders(text)}`,
    values,
  );
  return rows[0]!["QUERY PLAN"][0].Plan;
}

const reads = (node: PlanNode, table: string): boolean =>
  node["Relation Name"]?.startsWith(table) === true ||
  (node.Plans ?? []).some((child) => reads(child, table));

/** Whether no event meets chain.blocks: the plan reads blocks, and no join
 * holds both a blocks scan and an account-index scan below it. */
function noEventMeetsBlocks(root: PlanNode): boolean {
  assert.ok(reads(root, "blocks"), "the plan reads no block");
  const joins: PlanNode[] = [];
  const walk = (node: PlanNode) => {
    if (/Join|Nested Loop/.test(node["Node Type"])) joins.push(node);
    (node.Plans ?? []).forEach(walk);
  };
  walk(root);
  return joins.every(
    (join) => !(reads(join, "blocks") && reads(join, "account_events")),
  );
}

describe("loadChainCoreStakeFlow", () => {
  test("answers each window exactly as the lane's statement does over the derived table", async () => {
    const { db, store, env, seen } = await fixture();
    const floors = {
      mainnet: {
        blocks: { block: FIRST, ms: NOW - 2 * DAY },
        extrinsics: { block: FIRST, ms: NOW - 2 * DAY },
        chain_events: { block: FIRST, ms: NOW - 2 * DAY },
        account_events: { block: FIRST, ms: NOW - 2 * DAY },
      },
    };
    const rows = await chainCoreProjectionReader(store, floors)({}, LANE_SQL);
    assert.ok(rows && rows.length > 0);
    const ours = await loadChainCoreStakeFlow(env, "mainnet", CUTOFF);
    assert.ok(ours);
    assert.deepEqual(lines(ours), lines(rows));
    // Every (netuid, kind) the window holds, the unnamed subnet among them,
    // and no transfer.
    assert.equal(ours.length, 10);
    assert.ok(ours.some((row) => row.netuid === null));
    assert.ok(ours.every((row) => row.event_kind !== "Transfer"));
    // The same column names the rows give.
    assert.deepEqual(
      Object.keys(ours[0]!).sort(),
      Object.keys(rows[0]!).sort(),
    );
    // A window past the newest block holds nothing.
    assert.deepEqual(
      await loadChainCoreStakeFlow(env, "mainnet", NOW + DAY),
      [],
    );
    assert.ok(seen.length > 0);
    await db.close();
  });

  test("reads one block's time per group and joins no event to chain.blocks, where the derived table joins every event", async () => {
    const { db, store, env, seen } = await fixture();
    await loadChainCoreStakeFlow(env, "mainnet", CUTOFF);
    const ours = seen.at(-1)!;
    assert.match(ours.text, /GROUP BY 1, 2\) g$/);
    assert.equal(
      noEventMeetsBlocks(await plan(db, ours.text, ours.values)),
      true,
    );
    // The lane's statement over the derived table joins blocks to every
    // event, the plan this replaces: the predicate refuses it.
    const floors = {
      mainnet: {
        blocks: { block: FIRST, ms: NOW - 2 * DAY },
        extrinsics: { block: FIRST, ms: NOW - 2 * DAY },
        chain_events: { block: FIRST, ms: NOW - 2 * DAY },
        account_events: { block: FIRST, ms: NOW - 2 * DAY },
      },
    };
    await chainCoreProjectionReader(store, floors)({}, LANE_SQL);
    const rows = seen.at(-1)!;
    assert.equal(
      noEventMeetsBlocks(await plan(db, rows.text, rows.values)),
      false,
    );
    await db.close();
  });

  test("stake that moved within one subnet is no flow of it; a move between subnets is", async () => {
    const { db, env } = await fixture();
    const read = async () =>
      new Map(
        (await loadChainCoreStakeFlow(env, "mainnet", CUTOFF))!.map((row) => [
          `${row.netuid} ${row.event_kind}`,
          [Number(row.total_tao), Number(row.event_count)],
        ]),
      );
    const add = (at: number, index: number, kind: string, netuid: number) =>
      db.query(
        `INSERT INTO chain.account_events (network_id, block_number, event_index, kind,
           hotkey, netuid, amount_rao, alpha_rao)
         SELECT 'finney', $1, $2, kind, 1, $3, 7000000000, 9 FROM chain.event_kinds WHERE name = $4`,
        [FIRST + COUNT - at, index, netuid, kind],
      );
    const before = await read();
    // One subnet, neighbouring events, the same alpha and TAO: a move.
    await add(1, 10, "StakeRemoved", 1);
    await add(1, 11, "StakeAdded", 1);
    assert.deepEqual(await read(), before);
    // Two subnets, and one subnet with an event between the halves.
    await add(2, 10, "StakeRemoved", 1);
    await add(2, 11, "StakeAdded", 2);
    await add(3, 10, "StakeRemoved", 3);
    await add(3, 12, "StakeAdded", 3);
    const after = await read();
    for (const [group, [tao, count]] of before) {
      const moved = [
        "1 StakeRemoved",
        "2 StakeAdded",
        "3 StakeRemoved",
        "3 StakeAdded",
      ].includes(group);
      assert.deepEqual(
        after.get(group),
        moved ? [tao! + 7, count! + 1] : [tao, count],
        group,
      );
    }
    await db.close();
  });

  test("declines what the core cannot answer whole, and names no kind it cannot read", async () => {
    const { db, env } = await fixture();
    assert.equal(await loadChainCoreStakeFlow({}, "mainnet", CUTOFF), null);
    assert.equal(await loadChainCoreStakeFlow(env, "mainnet", -1), null);
    assert.equal(await loadChainCoreStakeFlow(env, "mainnet", 1.5), null);
    // The block table itself begins at the coverage floor. Finding the
    // first held block is not proof that the older part of a window exists.
    assert.equal(
      await loadChainCoreStakeFlow(env, "mainnet", FLOOR_TIME - 1),
      null,
    );
    const atFloor = await loadChainCoreStakeFlow(env, "mainnet", FLOOR_TIME);
    assert.ok(atFloor?.length);
    // A window below the account index's floor.
    await db.exec(
      `UPDATE chain.coverage SET complete_from = ${FIRST + COUNT - 10} WHERE family = 'account_events'`,
    );
    assert.equal(await loadChainCoreStakeFlow(env, "mainnet", CUTOFF), null);
    // No coverage at all.
    await db.exec("DELETE FROM chain.coverage");
    assert.equal(await loadChainCoreStakeFlow(env, "mainnet", CUTOFF), null);
    await db.close();
    const fake = (
      kinds: Row[] | Error,
      window: Row = { floor: 1, through: 3, window_first: 2 },
    ) => ({
      NATIVE_CHAIN_READ_STORE: {
        tables: [],
        store: {
          query: async (text: string) => {
            if (text.includes("AS window_first")) return [window];
            if (kinds instanceof Error) throw kinds;
            return kinds;
          },
        },
      },
    });
    assert.equal(
      await loadChainCoreStakeFlow(fake([{ kind: "x" }]), "mainnet", CUTOFF),
      null,
    );
    assert.deepEqual(
      await loadChainCoreStakeFlow(fake([]), "mainnet", CUTOFF),
      [],
    );
    assert.equal(
      await loadChainCoreStakeFlow(fake(new Error("down")), "mainnet", CUTOFF),
      null,
    );
    for (const window of [
      { floor: 1, through: null, window_first: 2 },
      { floor: 1, through: 3, window_first: null },
      { floor: 2, through: 3, window_first: 1 },
    ]) {
      assert.equal(
        await loadChainCoreStakeFlow(fake([], window), "mainnet", CUTOFF),
        null,
      );
    }
  });

  test("pins the checked head during aggregation and declines a known incomplete head", async () => {
    const { db, store, env } = await fixture();
    const before = await loadChainCoreStakeFlow(env, "mainnet", CUTOFF);
    assert.ok(before?.length);
    const nextBlock = FIRST + COUNT;
    const racingStore = {
      query: async <R>(text: string, values: unknown[] = []) => {
        if (text.startsWith("SELECT g.netuid")) {
          // A backfill or follower can write a known block above a gap.
          // Here it arrives after the reader captured coverage.
          await db.exec(`
            INSERT INTO chain.blocks (network_id, block_number, block_hash,
              spec_version, produced_at, extrinsic_count, event_count, fee_rao,
              tip_rao, observed_at)
            VALUES ('finney', ${nextBlock},
              decode(lpad(to_hex(${nextBlock}), 64, '0'), 'hex'), 497,
              to_timestamp((${NOW} + 12000) / 1000.0), 1, 1, 0, 0, now());
            INSERT INTO chain.account_events (network_id, block_number,
              event_index, kind, hotkey, netuid, amount_rao)
            VALUES ('finney', ${nextBlock}, 0,
              (SELECT kind FROM chain.event_kinds WHERE name = 'StakeAdded'),
              1, 42, 1000000000);
          `);
        }
        return store.query<R>(text, values);
      },
    };
    const after = await loadChainCoreStakeFlow(
      { NATIVE_CHAIN_READ_STORE: { store: racingStore } },
      "mainnet",
      CUTOFF,
    );
    assert.ok(after);
    assert.deepEqual(lines(after), lines(before));
    // At the next coverage read the upper gap is known, so a truncated
    // answer would be misleading even though the previous snapshot was valid.
    assert.equal(await loadChainCoreStakeFlow(env, "mainnet", CUTOFF), null);
    await db.close();
  });
});

describe("one subnet's groups", () => {
  test("are that subnet's chain-wide groups, never the unnamed subnet's", async () => {
    const { db, env } = await fixture();
    const all = await loadChainCoreStakeFlow(env, "mainnet", FLOOR_TIME);
    assert.ok(all);
    // The unnamed subnet has groups of its own in the window.
    assert.ok(all.some((row) => row.netuid === null));
    const at = () => FLOOR_TIME + 30 * DAY;
    for (const netuid of [0, 1, 2, 3]) {
      const own: Row[] = all.filter(
        (row) => row.netuid !== null && Number(row.netuid) === netuid,
      );
      assert.ok(own.length);
      const card = await loadSubnetStakeFlowFromChainCore(
        env,
        netuid,
        {},
        "mainnet",
        at,
      );
      // An event that names no subnet is never subnet 0's.
      assert.deepEqual(
        card?.data,
        buildStakeFlow(own, netuid, { window: "30d" }),
      );
    }
    for (const netuid of [-1, 1.5, 65536])
      assert.equal(
        await loadSubnetStakeFlowFromChainCore(env, netuid, {}, "mainnet", at),
        null,
      );
    await db.close();
  });
});

describe("the route cards", () => {
  // The fixture's blocks span about 33 hours, so a window answers whole only
  // when its cutoff is at or after the coverage floor.
  const at7d = () => FLOOR_TIME + 7 * DAY;
  const at30d = () => FLOOR_TIME + 30 * DAY;

  test("the chain card is the shared builder over the window's groups", async () => {
    const { db, env } = await fixture();
    const rows = await loadChainCoreStakeFlow(env, "mainnet", FLOOR_TIME);
    assert.ok(rows?.length);
    const card = await loadChainStakeFlow(
      env,
      { window: "7d", limit: 2 },
      "mainnet",
      at7d,
    );
    assert.deepEqual(
      card,
      buildChainStakeFlow(rows, { window: "7d", limit: 2 }),
    );
    // Four named subnets moved stake; the page is capped, the count is not.
    assert.equal(card?.subnet_count, 4);
    assert.equal(card?.subnets.length, 2);
    // The default window is the route's.
    assert.equal(
      (await loadChainStakeFlow(env, {}, "mainnet", at7d))?.window,
      "7d",
    );
    // A window older than the core's floor, one the route does not take,
    // and no core at all each decline.
    assert.equal(
      await loadChainStakeFlow(env, { window: "7d" }, "mainnet", () => NOW),
      null,
    );
    assert.equal(
      await loadChainStakeFlow(env, { window: "90d" }, "mainnet", at7d),
      null,
    );
    assert.equal(
      await loadChainStakeFlow({}, { window: "7d" }, "mainnet", at7d),
      null,
    );
    await db.close();
  });

  test("the subnet card narrows to one subnet and one direction", async () => {
    const { db, env } = await fixture();
    const all = await loadChainCoreStakeFlow(env, "mainnet", FLOOR_TIME);
    assert.ok(all);
    const rows: Row[] = all.filter(
      (row) => row.netuid !== null && Number(row.netuid) === 2,
    );
    assert.ok(rows.length);
    const both = await loadSubnetStakeFlowFromChainCore(
      env,
      2,
      {},
      "mainnet",
      at30d,
    );
    assert.deepEqual(both?.data, buildStakeFlow(rows, 2, { window: "30d" }));
    assert.equal(
      both?.generatedAt,
      new Date(
        Math.max(...rows.map((row) => Number(row.last_observed))),
      ).toISOString(),
    );
    const inflow = await loadSubnetStakeFlowFromChainCore(
      env,
      2,
      { direction: "in" },
      "mainnet",
      at30d,
    );
    assert.deepEqual(
      inflow?.data,
      buildStakeFlow(
        rows.filter((row) => row.event_kind === "StakeAdded"),
        2,
        { window: "30d" },
      ),
    );
    assert.equal(inflow?.data.unstake_events, 0);
    // A covered window with nothing moved is a measured zero.
    const quiet = await loadSubnetStakeFlowFromChainCore(
      env,
      77,
      {},
      "mainnet",
      at30d,
    );
    assert.equal(quiet?.data.stake_events, 0);
    assert.equal(quiet?.generatedAt, null);
    // A window the route does not take declines.
    assert.equal(
      await loadSubnetStakeFlowFromChainCore(
        env,
        2,
        { window: "1y" },
        "mainnet",
        at30d,
      ),
      null,
    );
    await db.close();
  });
});

describe("the route cards' memo", () => {
  const flowRow = {
    netuid: 7,
    event_kind: "StakeAdded",
    total_tao: 100,
    event_count: "3",
    last_observed: String(NOW - 1000),
  };

  test("repeated and concurrent reads of one window share one aggregate", async () => {
    const { queries, ...env } = chainCoreStakeFlowEnv([flowRow]);
    const at = (ms: number) => () => ms;
    const [a, b] = await Promise.all([
      loadChainStakeFlow(env, { window: "7d" }, "mainnet", at(NOW)),
      loadChainStakeFlow(env, { window: "7d", limit: 1 }, "mainnet", at(NOW)),
    ]);
    assert.equal(a?.subnet_count, 1);
    assert.equal(b?.subnet_count, 1);
    // The window, its kinds and its groups, once for both.
    assert.equal(queries.length, 3);
    // The same window a second later is the same minute's answer.
    await loadChainStakeFlow(env, { window: "7d" }, "mainnet", at(NOW + 1000));
    assert.equal(queries.length, 3);
    // Another window is its own aggregate; a subnet's card of that window is
    // the same chain-wide one.
    await loadChainStakeFlow(env, { window: "30d" }, "mainnet", at(NOW));
    assert.equal(queries.length, 6);
    await loadSubnetStakeFlowFromChainCore(env, 7, {}, "mainnet", at(NOW));
    assert.equal(queries.length, 6);
    // The next minute reads the window again.
    await loadChainStakeFlow(
      env,
      { window: "7d" },
      "mainnet",
      at(NOW + STAKE_FLOW_MEMO_MS),
    );
    assert.equal(queries.length, 9);
  });

  test("every subnet's card of one window and minute shares one aggregate", async () => {
    const { queries, ...env } = chainCoreStakeFlowEnv([flowRow]);
    const card = (netuid: number) =>
      loadSubnetStakeFlowFromChainCore(env, netuid, {}, "mainnet", () => NOW);
    const [seven, eight] = await Promise.all([card(7), card(8)]);
    assert.equal(seven?.data.stake_events, 3);
    assert.equal(queries.length, 3);
    // Another subnet's card is its own groups, none of 7's.
    assert.equal(eight?.data.stake_events, 0);
    // An unknown subnet answers a measured zero from the same aggregate, so
    // rotating netuids starts no scan.
    for (const netuid of [0, 1234, 65535]) {
      const unknown = await card(netuid);
      assert.equal(unknown?.data.stake_events, 0);
      assert.equal(unknown?.data.netuid, netuid);
      assert.equal(unknown?.generatedAt, null);
    }
    assert.equal(queries.length, 3);
    // A netuid out of range declines before any read.
    assert.equal(await card(65536), null);
    assert.equal(queries.length, 3);
  });

  test("a decline is never kept, and the oldest window leaves past the cap", async () => {
    const { queries: asked, ...none } = chainCoreStakeFlowEnv(null);
    for (let read = 0; read < 2; read++)
      assert.equal(
        await loadChainStakeFlow(none, { window: "7d" }, "mainnet", () => NOW),
        null,
      );
    // Each read asked for the window again: nothing kept the decline.
    assert.equal(asked.length, 2);

    const { queries, ...env } = chainCoreStakeFlowEnv([flowRow]);
    const read = (minute: number) =>
      loadSubnetStakeFlowFromChainCore(
        env,
        7,
        {},
        "mainnet",
        () => NOW + minute * STAKE_FLOW_MEMO_MS,
      );
    for (let minute = 0; minute <= STAKE_FLOW_MEMO_CAP; minute++)
      await read(minute);
    assert.equal(queries.length, 3 * (STAKE_FLOW_MEMO_CAP + 1));
    // The newest is still kept; the first was evicted and reads again.
    await read(STAKE_FLOW_MEMO_CAP);
    assert.equal(queries.length, 3 * (STAKE_FLOW_MEMO_CAP + 1));
    await read(0);
    assert.equal(queries.length, 3 * (STAKE_FLOW_MEMO_CAP + 2));
  });

  test("a decline evicted before it settles leaves the newer window kept", async () => {
    const { queries, ...none } = chainCoreStakeFlowEnv(null);
    const read = (minute: number) =>
      loadSubnetStakeFlowFromChainCore(
        none,
        7,
        {},
        "mainnet",
        () => NOW + minute * STAKE_FLOW_MEMO_MS,
      );
    // Every flight starts before any settles, so the first is evicted by the
    // last while still in flight, and its decline finds no entry of its own.
    const all = await Promise.all(
      Array.from({ length: STAKE_FLOW_MEMO_CAP + 1 }, (_, minute) =>
        read(minute),
      ),
    );
    assert.ok(all.every((card) => card === null));
    assert.equal(queries.length, STAKE_FLOW_MEMO_CAP + 1);
    await read(0);
    assert.equal(queries.length, STAKE_FLOW_MEMO_CAP + 2);
  });

  test("an uncached caller's 90-day window answers only from the memo", async () => {
    const { queries, ...env } = chainCoreStakeFlowEnv([flowRow]);
    const uncached = (window: string) =>
      loadSubnetStakeFlowFromChainCore(
        env,
        7,
        { window, coldDaysMax: UNCACHED_STAKE_FLOW_COLD_DAYS },
        "mainnet",
        () => NOW,
      );
    // Cold, it declines and starts nothing, however often it is asked.
    assert.equal(await uncached("90d"), null);
    assert.equal(await uncached("90d"), null);
    assert.equal(queries.length, 0);
    // Within the cap it still aggregates cold, once per minute.
    assert.equal((await uncached("30d"))?.data.stake_events, 3);
    await uncached("30d");
    assert.equal(queries.length, 3);
    // A cached route's read of the same minute warms it, and the uncached
    // caller then answers from that aggregate without another.
    const warm = await loadSubnetStakeFlowFromChainCore(
      env,
      7,
      { window: "90d" },
      "mainnet",
      () => NOW,
    );
    assert.equal(queries.length, 6);
    assert.deepEqual((await uncached("90d"))?.data, warm?.data);
    assert.equal(queries.length, 6);
  });
});
