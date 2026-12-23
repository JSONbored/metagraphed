// One state schema holding a reused netuid, a dissolved one and one registered
// again without an epoch yet, and what every reader of
// state.hotkey_alpha_epochs must answer over it. PGlite runs it for coverage
// and tests/registrations.pg18.ts on the engine that serves it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createStateAlphaPoolsStore } from "../../src/db/state-alpha-pools.ts";
import { HOLDINGS_SQL } from "../../src/db/state-insider-signals.ts";
import { createStateStakeCapital } from "../../src/db/state-stake-capital.ts";
import { createStateStakeReads } from "../../src/db/state-stake-reads.ts";
import { toPositionalPlaceholders } from "../../src/pg-sql.ts";
import { encodeAccountId32 } from "../../src/ss58.ts";

export interface Engine {
  exec(sql: string): Promise<unknown>;
  query(text: string, values: unknown[]): Promise<{ rows: unknown[] }>;
}

const HOTKEY = "01".repeat(32);
const COLDKEY = "02".repeat(32);
const ss58 = (hex: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(hex, "hex")))!;
const migration = (name: string) =>
  readFileSync(
    new URL(`../../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

/** Netuid 5 has one registration and 0 is root. 7 was registered at 100, seen
 * gone at 500 and registered again at 600; 8 is gone since 900; 9 was
 * registered again at 900 and has run no epoch since. Block 400 is eight days
 * before every newest epoch, so a yield window reaches it. */
const SEED = `
  SET search_path TO state, market;
  INSERT INTO observations VALUES ('stake_shares', 1000, now()),
    ('hotkey_alpha', 1000, now()), ('subnets', 1000, now()), ('balances', 1000, now());
  INSERT INTO subnets (netuid, valid_from, valid_to, registered_at_block, owner_hotkey, owner_coldkey)
    SELECT n, f, t, r, decode('${HOTKEY}', 'hex'), decode('${COLDKEY}', 'hex')
    FROM (VALUES (5,100,NULL,100), (7,100,500,100), (7,600,700,600), (7,700,NULL,600),
      (8,100,900,100), (9,100,500,100), (9,900,NULL,900)) v(n,f,t,r);
  INSERT INTO hotkey_alpha_epochs
    SELECT n, b, timestamptz '2026-11-20 00:00Z' - d * interval '1 day', b,
      ARRAY[decode('${HOTKEY}', 'hex')], ARRAY[a * 1000000000::bigint], ARRAY[s::numeric]
    FROM (VALUES (0,800,0,1000,1000), (5,400,8,100,100), (5,800,0,101,100),
      (7,400,8,900,100), (7,700,1,10,10), (7,800,0,20,20),
      (8,400,8,400,100), (8,850,0,500,100), (9,450,7,300,100)) v(n,b,d,a,s);
  INSERT INTO stake_shares (coldkey, hotkey, netuid, valid_from, valid_to, shares)
    SELECT decode('${COLDKEY}', 'hex'), decode('${HOTKEY}', 'hex'), n, f, t, s
    FROM (VALUES (5,100,NULL,10), (7,100,500,100), (7,600,NULL,5), (8,100,NULL,100),
      (9,100,500,100), (9,900,NULL,7)) v(n,f,t,s);
  INSERT INTO pool_days (netuid, day, sampled, observed_at, alpha_price)
    SELECT n, '2026-11-20', false, '2026-11-20 00:00Z', 1 FROM unnest(ARRAY[5,7,8,9]) n;`;

export async function seedReusedNetuids(db: Engine) {
  for (const name of [
    "0060_subnet_emission_state.sql",
    "0070_state_subnets_and_stake.sql",
    "0145_state_history.sql",
  ])
    await db.exec(migration(name));
  const poolDays = migration("0080_market_pool_days.sql").match(
    /CREATE TABLE market\.pool_days \([\s\S]*?\n\);/,
  )![0];
  await db.exec(`CREATE SCHEMA market; ${poolDays} ${SEED}`);
}

export async function checkReusedNetuids(db: Engine) {
  const reader = {
    query: async <T>(text: string, values: unknown[] = []) =>
      (await db.query(toPositionalPlaceholders(text), values)).rows as T[],
  };
  const hotkey = ss58(HOTKEY);
  const pools = createStateAlphaPoolsStore(reader);
  const first = { registered_at_block: 100, ended_at_block: 500 };
  const second = { registered_at_block: 600, ended_at_block: null };
  const gone = { registered_at_block: 100, ended_at_block: 900 };
  const empty = { registered_at_block: 900, ended_at_block: null };

  // The history of a reused netuid is its newest subnet's, and each earlier
  // registration stays readable by its block.
  const history = async (
    netuid: number,
    query: Parameters<typeof pools.history>[2] = {},
  ) => {
    const read = (await pools.history(netuid, hotkey, query))!;
    return {
      registration: read.registration,
      bounds: [read.oldest_block, read.newest_block],
      blocks: read.points.map((point) => point.block_number),
    };
  };
  assert.deepEqual(await history(7), {
    registration: second,
    bounds: [700, 800],
    blocks: [800, 700],
  });
  assert.deepEqual(
    (await pools.history(7, hotkey, { limit: 1 }))!.registrations,
    [second, first],
  );
  assert.deepEqual((await history(7, { before: 700 })).blocks, []);
  assert.deepEqual(await history(7, { registration: 100 }), {
    registration: first,
    bounds: [400, 400],
    blocks: [400],
  });
  assert.deepEqual(
    (await history(7, { registration: 100, before: 400 })).blocks,
    [],
  );
  // A registration the netuid never had is no epoch, not another subnet's.
  assert.deepEqual(await history(7, { registration: 101 }), {
    registration: null,
    bounds: [null, null],
    blocks: [],
  });
  assert.deepEqual(await history(8), {
    registration: gone,
    bounds: [400, 850],
    blocks: [850, 400],
  });
  assert.deepEqual(await history(9), {
    registration: empty,
    bounds: [null, null],
    blocks: [],
  });
  assert.deepEqual((await history(9, { registration: 100 })).blocks, [450]);
  assert.deepEqual(await history(0), {
    registration: null,
    bounds: [800, 800],
    blocks: [800],
  });

  // The pools as they are now: the newest subnet's, a dissolved one's with the
  // block it was gone at, and none for a subnet that has run no epoch.
  const seven = (await pools.pools(7))!;
  assert.equal(seven.block_number, 800);
  assert.deepEqual(seven.registration, second);
  const eight = (await pools.pools(8))!;
  assert.equal(eight.block_number, 850);
  assert.deepEqual(eight.registration, gone);
  assert.equal(await pools.pools(9), null);
  assert.equal((await pools.pools(0))!.registration, null);
  const held = (await pools.holders(8, hotkey))!;
  assert.equal(held.holder_count, 1);
  assert.deepEqual(held.registration, gone);
  assert.equal(await pools.holders(9, hotkey), null);

  const stake = createStateStakeReads(reader, reader);
  const holders = async (netuid: number) => {
    const read = (await stake.subnetHolders(netuid, 5))!;
    return [read.block, read.rows.map((row) => row.alpha), read.registration];
  };
  assert.deepEqual(await holders(7), [800, [5], second]);
  assert.deepEqual(await holders(8), [850, [500], gone]);
  assert.deepEqual(await holders(9), [null, [], empty]);

  // The network's reads list no dissolved subnet, though the chain still shows
  // shares on it, and 9's new shares have no price before its first epoch.
  const chain = (await stake.chainHolders())!;
  assert.deepEqual(
    chain.rows.map((row) => [row.netuid, row.total_alpha]),
    [
      [5, 10.1],
      [7, 5],
    ],
  );
  const nominators = (await stake.validatorNominators(hotkey))!;
  assert.deepEqual(
    nominators.rows.map((row) => [row.netuid, row.alpha]),
    [
      [5, 10.1],
      [7, 5],
    ],
  );
  const positions = (await stake.accountPositions(ss58(COLDKEY), 10))!;
  assert.deepEqual(
    positions.rows.map((row) => [row.netuid, row.alpha, row.observed_block]),
    [
      [5, 10.1, 800],
      [7, 5, 800],
      [9, null, 1000],
    ],
  );
  const [top] = (await stake.topHoldings(5))!.rows;
  assert.ok(Math.abs(Number(top!.delegated_tao) - 15.1) < 1e-9);

  // Capital: the dissolved subnet and the one without an epoch are in no
  // position and no total, and 7 has no yield against its predecessor.
  const capital = async () => {
    const store = createStateStakeCapital(reader, reader);
    const read = (await store.hotkeyPools([hotkey]))!;
    return {
      pools: read.rows.map((row) => [row.netuid, row.alpha]),
      yields: read.rows
        .filter((row) => row.yield !== null)
        .map((row) => row.netuid),
      network: read.networkTao,
      held: (await store.accountPortfolio(ss58(COLDKEY)))!.holdings.rows.map(
        (row) => row.netuid,
      ),
    };
  };
  assert.deepEqual(await capital(), {
    pools: [
      [0, 1000],
      [5, 101],
      [7, 20],
    ],
    yields: [5],
    network: 1121,
    held: [5, 7],
  });
  // An epoch newer than the subnets pass cannot be called dissolved by it.
  await db.exec(
    "UPDATE observations SET block_number = 840 WHERE family = 'subnets'",
  );
  assert.equal((await capital()).network, 1621);
  await db.exec(
    "UPDATE observations SET block_number = 1000 WHERE family = 'subnets'",
  );

  const insiders = async (netuid: number) =>
    (
      await reader.query<{ alpha: string }>(HOLDINGS_SQL, [
        netuid,
        netuid,
        netuid,
        JSON.stringify([COLDKEY]),
      ])
    )[0]!.alpha;
  assert.equal(await insiders(7), "5000000000");
  assert.equal(await insiders(9), "0");
}
