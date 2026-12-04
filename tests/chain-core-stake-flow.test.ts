// The stake-flow lane's windows from the chain core (src/chain-core-stake-flow.ts):
// the same rows the lane's statement gives through the derived account_events
// table, with the events folded per block before chain.blocks is joined.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, test } from "vitest";
import { chainCoreProjectionReader } from "../src/chain-core-projection.ts";
import { loadChainCoreStakeFlow } from "../src/chain-core-stake-flow.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";

afterEach(() => resetModuleState());

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 4, 0);
const FIRST = 9_590_000;
/** Blocks 12 s apart ending at NOW: 10,000 of them, about 33 hours. */
const COUNT = 10_000;
const CUTOFF = NOW - DAY;

/** The lane's statement, as computeChainStakeFlow issues it. */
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

/** For every scan of `table` under `node`: whether an Aggregate below
 * `node` stands between them. */
function folded(node: PlanNode, table: string, under = false): boolean[] {
  const here = under || node["Node Type"] === "Aggregate";
  return [
    ...(node["Relation Name"]?.startsWith(table) ? [here] : []),
    ...(node.Plans ?? []).flatMap((child) => folded(child, table, here)),
  ];
}

/** Whether every join that meets chain.blocks meets the account events only
 * through an aggregate: the blocks are joined to per-block groups, never to
 * the events themselves. */
function blocksMeetGroups(root: PlanNode): boolean {
  const joins: PlanNode[] = [];
  const walk = (node: PlanNode) => {
    if (
      /Join|Nested Loop/.test(node["Node Type"]) &&
      (node.Plans ?? []).some((child) => reads(child, "blocks"))
    )
      joins.push(node);
    (node.Plans ?? []).forEach(walk);
  };
  walk(root);
  assert.ok(joins.length > 0, "no join meets chain.blocks");
  const scans = joins.flatMap((join) => folded(join, "account_events"));
  return scans.length > 0 && scans.every(Boolean);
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

  test("joins chain.blocks to the events' per-block groups, where the derived table joins every event", async () => {
    const { db, store, env, seen } = await fixture();
    await loadChainCoreStakeFlow(env, "mainnet", CUTOFF);
    const ours = seen.at(-1)!;
    assert.match(ours.text, /GROUP BY e\.block_number, e\.netuid, e\.kind\) p/);
    assert.equal(
      blocksMeetGroups(await plan(db, ours.text, ours.values)),
      true,
    );
    // The lane's statement over the derived table meets blocks per event,
    // the plan this replaces: the predicate refuses it.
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
      blocksMeetGroups(await plan(db, rows.text, rows.values)),
      false,
    );
    await db.close();
  });

  test("declines what the core cannot answer whole, and names no kind it cannot read", async () => {
    const { db, env } = await fixture();
    assert.equal(await loadChainCoreStakeFlow({}, "mainnet", CUTOFF), null);
    assert.equal(await loadChainCoreStakeFlow(env, "mainnet", -1), null);
    assert.equal(await loadChainCoreStakeFlow(env, "mainnet", 1.5), null);
    // A window below the account index's floor.
    await db.exec(
      `UPDATE chain.coverage SET complete_from = ${FIRST + COUNT - 10} WHERE family = 'account_events'`,
    );
    assert.equal(await loadChainCoreStakeFlow(env, "mainnet", CUTOFF), null);
    // No coverage at all.
    await db.exec("DELETE FROM chain.coverage");
    assert.equal(await loadChainCoreStakeFlow(env, "mainnet", CUTOFF), null);
    await db.close();
    const fake = (kinds: Row[] | Error) => ({
      NATIVE_CHAIN_READ_STORE: {
        tables: [],
        store: {
          query: async (text: string) => {
            if (text.includes("AS window_first"))
              return [{ floor: 1, window_first: 2 }];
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
  });
});
