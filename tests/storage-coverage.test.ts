// The runtime's storage items against the rows that hold them
// (src/storage-coverage.ts): the comparison over a fixture runtime and node,
// and its database reads on a real engine (PGlite).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, test, vi } from "vitest";
import { createStorageCoverageStore } from "../src/db/state-storage-coverage.ts";
import type { LaneHealthRecord } from "../src/lane-health.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import {
  NOT_KEPT,
  runStorageCoverageWatchdog,
  selectedStorageCoverageStore,
  snakeCase,
  TYPED_ITEMS,
  type StorageCoverageStore,
} from "../src/storage-coverage.ts";
import { bytesToHex, storageMapPrefix } from "../src/twox-storage-key.ts";
import {
  encodeRuntime,
  type RuntimeSpec,
} from "./helpers/runtime-metadata-fixture.ts";
import { runStalenessLane } from "./helpers/staleness-lane.ts";

// Ids: 0 u8, 1 u16, 2 NetUid, 3 NetUidStorageIndex, 4 (NetUid, u16), 5 events.
const RUNTIME: RuntimeSpec = {
  spec: 603,
  types: [
    { def: { primitive: 3 } },
    { def: { primitive: 4 } },
    { path: ["subtensor", "NetUid"], def: { composite: [[null, 1]] } },
    {
      path: ["subtensor", "NetUidStorageIndex"],
      def: { composite: [[null, 1]] },
    },
    { def: { tuple: [2, 1] } },
    {
      path: ["pallet_lending", "Event"],
      def: {
        variant: [
          ["Opened", 0, [["netuid", 2]]],
          ["Paused", 1, []],
        ],
      },
    },
  ],
  pallets: [
    {
      name: "System",
      index: 0,
      storage: [
        { name: "Digest", value: 1 },
        { name: "Number", value: 1 },
      ],
    },
    {
      name: "SubtensorModule",
      index: 7,
      storage: [
        { name: "Tempo", key: 2, hashers: [6], value: 1 },
        { name: "MechanismEmission", key: 3, hashers: [6], value: 1 },
        { name: "Active", key: 2, hashers: [6], value: 1 },
        { name: "TotalIssuance", value: 1 },
        { name: "VotingPower", key: 4, hashers: [6, 6], value: 1 },
        { name: "Unset", value: 1 },
      ],
    },
    {
      name: "Lending",
      index: 40,
      events: 5,
      storage: [{ name: "ShortPositions", key: 2, hashers: [6], value: 1 }],
    },
  ],
};
const HASH = `0x${"12".repeat(32)}`;
const URL_ONE = "https://first.example";
const prefix = (pallet: string, item: string) =>
  bytesToHex(storageMapPrefix(pallet, item));
const u16 = (n: number) => Buffer.from([n & 255, n >> 8]).toString("hex");

function storeOf(
  change: Partial<StorageCoverageStore> = {},
): StorageCoverageStore {
  return {
    runtime: async () => ({
      spec_version: 603,
      gzip: gzipSync(encodeRuntime(RUNTIME)),
    }),
    items: async () => ["Lending.ShortPositions"],
    fields: async () => ["total_issuance", "voting_power"],
    subnets: async () => ({
      block: 900,
      fields: new Map([
        [1, new Set(["tempo", "mechanism_emission_mechanism_1"])],
        [2, new Set(["tempo"])],
      ]),
    }),
    filled: async (tables) => [...tables],
    undecoded: async () => ["event Lending.Paused"],
    ...change,
  };
}

/** The chain the store above agrees with: subnet 9 is not an active one. */
const CHAIN: Record<string, string[]> = {
  [prefix("SubtensorModule", "Tempo")]: [u16(1), u16(2), u16(9)],
  [prefix("SubtensorModule", "MechanismEmission")]: [u16(4_097)],
};

function node(
  keys: Record<string, unknown> = CHAIN,
  answer?: (call: { method: string; params: unknown[] }) => unknown,
) {
  const calls: { method: string; params: unknown[] }[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const batch = JSON.parse(String(init?.body)) as {
      id: number;
      method: string;
      params: unknown[];
    }[];
    return Response.json(
      batch.map(({ id, method, params }) => {
        calls.push({ method, params });
        const told = answer?.({ method, params });
        if (told !== undefined) return { jsonrpc: "2.0", id, ...told };
        if (method === "chain_getBlockHash")
          return { jsonrpc: "2.0", id, result: HASH };
        assert.equal(method, "state_getKeysPaged");
        const key = String(params[0]);
        const held = keys[key] ?? [];
        return {
          jsonrpc: "2.0",
          id,
          result: Array.isArray(held)
            ? held.map((suffix: unknown) =>
                typeof suffix === "string" ? key + suffix : suffix,
              )
            : held,
        };
      }),
    );
  };
  return { calls, options: { fetchImpl, admission: async () => {} } };
}

async function run(store: StorageCoverageStore | null, { options } = node()) {
  const rows: LaneHealthRecord[] = [];
  const insert = async (row: LaneHealthRecord) => {
    rows.push(row);
    return [row];
  };
  const result = await runStorageCoverageWatchdog(
    { insert },
    store,
    [URL_ONE],
    options,
  ).catch((error: unknown) => error);
  return { rows, result };
}

describe("the runtime's storage items against the rows", () => {
  test("a runtime held whole is ok, and says what it counted", async () => {
    const chain = node();
    const { rows, result } = await run(storeOf(), chain);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].lane, "storage-coverage");
    assert.equal(rows[0].verdict, "ok");
    assert.equal(
      rows[0].detail,
      "Spec 603: 9 storage items, 7 stored, 1 empty on the chain, 1 left out, " +
        "0 missing; 2 per-subnet items on 2 subnets, 0 different",
    );
    assert.deepEqual(result, {
      verdict: "ok",
      detail: rows[0].detail,
    });
    // The item no row vouches for is asked for at the head, the per-subnet
    // ones at the block the pass read.
    const reads = chain.calls.filter((c) => c.method === "state_getKeysPaged");
    const unset = prefix("SubtensorModule", "Unset");
    const tempo = prefix("SubtensorModule", "Tempo");
    assert.deepEqual(reads[0].params, [unset, 1, unset]);
    assert.deepEqual(reads[1].params, [tempo, 1_000, tempo, HASH]);
    assert.equal(reads.length, 3);
  });

  test("an item the chain holds and no row does is named", async () => {
    const { rows } = await run(
      storeOf({ items: async () => [], fields: async () => [] }),
      node({
        ...CHAIN,
        [prefix("Lending", "ShortPositions")]: [u16(1)],
        [prefix("SubtensorModule", "Unset")]: [""],
      }),
    );
    assert.equal(rows[0].verdict, "stale");
    assert.match(
      rows[0].detail!,
      /2 missing.*Not stored: SubtensorModule\.Unset, Lending\.ShortPositions$/,
    );
  });

  test("an empty table does not hold its items", async () => {
    const { rows } = await run(
      storeOf({ filled: async () => ["state.metagraph_current"] }),
      node({ ...CHAIN, [prefix("System", "Number")]: [""] }),
    );
    assert.match(rows[0].detail!, /Not stored: System\.Number$/);
  });

  test("a subnet's difference either way is read twice, then named", async () => {
    const chain = node({
      [prefix("SubtensorModule", "Tempo")]: [u16(1)],
      [prefix("SubtensorModule", "MechanismEmission")]: [u16(2), u16(4_097)],
    });
    const { rows } = await run(storeOf(), chain);
    assert.equal(rows[0].verdict, "stale");
    assert.match(
      rows[0].detail!,
      /2 different\. Differs from the chain: SubtensorModule\.Tempo on subnet 2, SubtensorModule\.MechanismEmission on subnet 2$/,
    );
    assert.equal(
      chain.calls.filter((c) => c.method === "chain_getBlockHash").length,
      2,
    );
  });

  test("a call or event stored without its contents is named", async () => {
    const { rows } = await run(
      storeOf({
        undecoded: async (blocks) => {
          assert.equal(blocks, 400);
          return [
            "call unknown",
            "event Lending.Opened",
            "event Lending.Paused",
          ];
        },
      }),
    );
    assert.equal(rows[0].verdict, "stale");
    assert.match(
      rows[0].detail!,
      /Stored without contents: call unknown, event Lending\.Opened$/,
    );
  });

  test("a long list is cut, never its count", async () => {
    const { rows } = await run(
      storeOf({
        undecoded: async () =>
          Array.from({ length: 23 }, (_, index) => `call A.c${index}`),
      }),
    );
    assert.match(rows[0].detail!, /call A\.c19 and 3 more$/);
  });

  test("what cannot be read is unknown, and the reason stays private", async () => {
    const tempo = prefix("SubtensorModule", "Tempo");
    const cases: [
      StorageCoverageStore | null,
      ReturnType<typeof node>,
      RegExp,
    ][] = [
      [null, node(), /store unavailable/],
      [storeOf({ runtime: async () => null }), node(), /No runtime metadata/],
      [storeOf({ subnets: async () => null }), node(), /No subnet pass/],
      [storeOf(), node({ [tempo]: "private" }), /not a key array/],
      [storeOf(), node({ [tempo]: [7] }), /not a key array/],
      [
        storeOf(),
        node({ [tempo]: Array.from({ length: 1_000 }, () => u16(1)) }),
        /more keys than one read/,
      ],
      [
        storeOf(),
        node(CHAIN, () => ({ error: { code: 1, message: "private" } })),
        /private/,
      ],
    ];
    for (const [store, chain, reason] of cases) {
      const { rows, result } = await run(store, chain);
      assert.equal(rows[0].verdict, "unknown");
      assert.equal(rows[0].detail, "Storage coverage could not be compared");
      assert.match((result as Error).message, reason);
    }
  });

  test("a verdict nobody keeps fails the lane", async () => {
    const { options } = node();
    await assert.rejects(
      runStorageCoverageWatchdog(undefined, storeOf(), [URL_ONE], options),
      /verdict store unavailable/,
    );
    await assert.rejects(
      runStorageCoverageWatchdog(
        { insert: async () => [] },
        storeOf(),
        [URL_ONE],
        options,
      ),
      /not acknowledged/,
    );
  });

  test("the registered lane reads its bound store", async () => {
    assert.equal(selectedStorageCoverageStore({}), null);
    const rows: LaneHealthRecord[] = [];
    vi.stubGlobal("fetch", node().options.fetchImpl);
    try {
      await runStalenessLane("storage-coverage", {
        EMISSION_DRIFT_RPC_URL: URL_ONE,
        STORAGE_COVERAGE_STORE: storeOf(),
        LANE_HEALTH_STORE: {
          insert: async (row: LaneHealthRecord) => {
            rows.push(row);
            return [row];
          },
        },
      });
    } finally {
      vi.unstubAllGlobals();
    }
    assert.equal(rows[0].verdict, "ok");
  });

  test("names are spelled as the census spells them", () => {
    for (const [name, spelled] of [
      ["Tempo", "tempo"],
      ["LastMechansimStepBlock", "last_mechansim_step_block"],
      ["CRV3WeightCommits", "crv3_weight_commits"],
      ["AlphaV2MapLastKey", "alpha_v2_map_last_key"],
      ["TotalHotkeySharesV2", "total_hotkey_shares_v2"],
    ])
      assert.equal(snakeCase(name), spelled);
  });

  test("no item is both held and left out, or held twice", () => {
    const typed = Object.values(TYPED_ITEMS).flat();
    assert.equal(new Set(typed).size, typed.length);
    assert.deepEqual(
      typed.filter((item) => item in NOT_KEPT),
      [],
    );
  });
});

describe("the database's side", () => {
  let store: StorageCoverageStore;
  let db: PGlite;

  beforeAll(async () => {
    db = new PGlite();
    for (const name of [
      "0057_chain_core.sql",
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0070_state_subnets_and_stake.sql",
      "0073_state_chain_census.sql",
      "0089_state_param_scopes.sql",
      "0074_market.sql",
      "0077_state_storage_values.sql",
      "0095_state_relations.sql",
      "0149_chain_runtime_metadata.sql",
    ])
      await db.exec(
        readFileSync(
          new URL(`../migrations/postgres/${name}`, import.meta.url),
          "utf8",
        ),
      );
    const source = (schema: string) => ({
      query: <T>(text: string, values: unknown[] = []) =>
        db.transaction(async (tx) => {
          await tx.exec(`SET LOCAL search_path = ${schema}`);
          return (await tx.query(toPositionalPlaceholders(text), values))
            .rows as T[];
        }),
    });
    store = createStorageCoverageStore({
      state: source("state"),
      chain: source("chain"),
      market: source("market"),
    });
  });

  test("an empty database holds nothing", async () => {
    assert.equal(await store.runtime(), null);
    assert.equal(await store.subnets(), null);
    assert.deepEqual(await store.items(), []);
    assert.deepEqual(await store.fields(), []);
    assert.deepEqual(await store.undecoded(400), []);
    assert.deepEqual(
      await store.filled(["state.axons", "market.pool_samples"]),
      [],
    );
  });

  test("each read answers what its rows hold", async () => {
    await db.exec(`
      SELECT chain.ensure_partitions('finney', 1, 1000);
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', n, decode(lpad(to_hex(n), 64, '0'), 'hex'), 603, 1, 2, 0, 0, now()
      FROM unnest(ARRAY[10, 990, 1000]) AS n;
      INSERT INTO chain.event_kinds (pallet, name) VALUES ('Lending', 'Opened'), ('Lending', 'Closed');
      INSERT INTO chain.calls (pallet, name) VALUES ('Lending', 'open'), ('Lending', 'close');
      INSERT INTO chain.events (network_id, block_number, event_index, kind, phase, args)
      SELECT 'finney', v.block, v.index, k.kind, 0, v.args::jsonb
      FROM (VALUES (10, 0, 'Closed', NULL), (990, 0, 'Opened', NULL), (1000, 0, 'Closed', '{}'))
        AS v(block, index, name, args) JOIN chain.event_kinds k ON k.name = v.name;
      INSERT INTO chain.extrinsics (network_id, block_number, extrinsic_index, call, args)
      SELECT 'finney', v.block, v.index, c.call, v.args::jsonb
      FROM (VALUES (10, 0, 'close', NULL), (990, 0, 'open', NULL), (1000, 0, 'close', '{}'),
        (1000, 1, NULL, '{}')) AS v(block, index, name, args) LEFT JOIN chain.calls c ON c.name = v.name;
      INSERT INTO chain.runtime_metadata (network_id, block_number, block_hash, spec_version,
        metadata_sha256, metadata_bytes, metadata_gzip)
      SELECT 'finney', n, decode(repeat('11', 32), 'hex'), n, decode(repeat('22', 32), 'hex'), 3, '\\x010203'
      FROM unnest(ARRAY[602, 603]) AS n;

      INSERT INTO state.observations (family, block_number, observed_at)
      VALUES ('storage_values', 900, now()), ('subnet_values', 990, now());
      INSERT INTO state.storage_items (id, pallet, item, block_number, entries)
      VALUES (1, 'Lending', 'ShortPositions', 900, 0), (2, 'Lending', 'Retired', 800, 4);
      INSERT INTO state.storage_observations (pallet, item, block_number, observed_at, entries)
      VALUES ('Multisig', 'Multisigs', 980, now(), 1), ('Proxy', 'Gone', 1, now() - interval '3 days', 1);
      INSERT INTO state.chain_values (block_number, block_time, "values")
      VALUES (1, now(), '{"old_item": 1}'), (990, now(), '{"basket_config": {}}');
      INSERT INTO state.hyperparams (id, scope, name, kind)
      VALUES (1, 'storage', 'total_issuance', 'tao'), (2, 'storage', 'closed_param', 'u16'),
        (3, 'storage', 'voting_power', 'u64'), (4, 'storage', 'never_held', 'u64'),
        (5, 'hyperparameter', 'tempo', 'u16');
      INSERT INTO state.chain_params (param, valid_from, valid_to, value)
      VALUES (1, 1, NULL, 5), (2, 1, 9, 5), (5, 1, NULL, 5);
      INSERT INTO state.subnet_values_current (netuid, block_number, block_time, epoch_block, "values")
      VALUES (2, 700, now(), 600, '{"tempo": "360"}'), (1, 990, now(), 900, '{"tempo": "99", "kappa": "1"}');
      INSERT INTO state.subnet_account_epochs (netuid, item, block_number, block_time, epoch_block, accounts, "values")
      VALUES (1, 3, 990, now(), 900, '{}', '{}'), (77, 4, 990, now(), 900, '{}', '{}');
      INSERT INTO state.delegate_takes (hotkey, valid_from, take) VALUES (decode(repeat('01', 32), 'hex'), 1, 5);
    `);
    assert.deepEqual(await store.runtime(), {
      spec_version: 603,
      gzip: Buffer.from([1, 2, 3]),
    });
    // An item with no entry is read; one an older pass read last is not.
    assert.deepEqual((await store.items()).sort(), [
      "Lending.ShortPositions",
      "Multisig.Multisigs",
    ]);
    assert.deepEqual((await store.fields()).sort(), [
      "basket_config",
      "total_issuance",
      "voting_power",
    ]);
    assert.deepEqual(await store.subnets(), {
      block: 990,
      fields: new Map([
        [1, new Set(["kappa", "tempo"])],
        [2, new Set(["tempo"])],
      ]),
    });
    assert.deepEqual(
      await store.filled([
        "state.axons",
        "state.delegate_takes",
        "chain.blocks",
      ]),
      ["state.delegate_takes", "chain.blocks"],
    );
    assert.deepEqual(await store.undecoded(400), [
      "call Lending.open",
      "call unknown",
      "event Lending.Opened",
    ]);
  });
});
