import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { nativeOwnershipEnv } from "./helpers/native-ownership-env.ts";
import { subnetStateStub } from "./helpers/subnet-state-stub.ts";
import {
  fetchOwnershipChangeRows,
  loadAccountEntitiesColdTier,
  loadSubnetOwnershipHistoryColdTier,
  loadSubnetOwnerObservations,
} from "../src/subnet-ownership-cold-tier.ts";
import { chainCoreLakeStatement } from "../src/chain-core-projection.ts";
import { OWNERSHIP_DEGRADED_EVENTS_FROM_FLOOR } from "../src/uncurated-event-streams.ts";

const OLD_COLDKEY_BYTES = [
  [
    230, 177, 94, 10, 88, 222, 149, 217, 176, 218, 228, 3, 237, 17, 117, 251,
    19, 70, 95, 132, 123, 114, 171, 235, 189, 66, 130, 2, 183, 175, 143, 88,
  ],
];
const NEW_COLDKEY_BYTES = [
  [
    109, 111, 100, 108, 115, 117, 98, 116, 101, 110, 115, 114, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  ],
];
const NEW_COLDKEY_SS58 = "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F";

function ownershipRow(overrides: Record<string, unknown> = {}) {
  return {
    pallet: "SubtensorModule",
    method: "SubnetOwnerChanged",
    block_number: 8_587_754,
    observed_at: 1_783_600_000_000,
    // A JSON STRING, because that is what `chain_events.args` is in the
    // catalog -- the object form is the driver shape this tier RESTORES it to
    // (see the test below), never what R2 SQL answers. The read validates
    // against the catalog now, so the object form is a row the lakehouse
    // cannot emit.
    args: JSON.stringify({
      netuid: 7,
      old_coldkey: OLD_COLDKEY_BYTES,
      new_coldkey: NEW_COLDKEY_BYTES,
    }),
    ...overrides,
  };
}

beforeEach(() =>
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw Error("SQL HTTP is retired");
    }),
  ),
);
afterEach(() => {
  assert.equal(vi.mocked(fetch).mock.calls.length, 0);
  vi.unstubAllGlobals();
});

test("native ownership cards decode both string and parsed event arguments", async () => {
  for (const row of [
    ownershipRow(),
    ownershipRow({ args: JSON.parse(ownershipRow().args) }),
  ]) {
    const f = nativeOwnershipEnv([row]);
    const data = await loadAccountEntitiesColdTier(f.env, NEW_COLDKEY_SS58);
    assert.equal(data?.ownership_tie_count, 1);
    assert.equal(data?.ownership_ties[0].role, "gained_ownership");
    assert.equal(data?.ownership_ties[0].netuid, 7);
    assert.equal(data?.labels.length, 0);
    assert.equal(
      f.keys[0],
      "metagraph/native-projections/v1/mainnet/current.json",
    );
    assert.ok(f.keys[1]?.endsWith("/chain-ownership.json"));
  }
});
test("the lost-owner side uses the same decoder", async () => {
  const f = nativeOwnershipEnv([
    ownershipRow({
      args: JSON.stringify({
        netuid: 18,
        old_coldkey: NEW_COLDKEY_BYTES,
        new_coldkey: OLD_COLDKEY_BYTES,
      }),
    }),
  ]);
  const data = await loadAccountEntitiesColdTier(f.env, NEW_COLDKEY_SS58);
  assert.equal(data?.ownership_ties[0].role, "lost_ownership");
  assert.equal(data?.ownership_ties[0].netuid, 18);
});
test("absent, broken and malformed native projections decline even with a legacy token", async () => {
  for (const env of [
    undefined,
    { NATIVE_PROJECTIONS: "enabled", NATIVE_HISTORY_FIXTURE: "legacy" },
    nativeOwnershipEnv(null).env,
    nativeOwnershipEnv([ownershipRow({ args: "{not json" })]).env,
    {
      METAGRAPH_ARCHIVE: {
        get: async () => {
          throw Error("unavailable");
        },
      },
    },
  ]) {
    assert.equal(
      await loadAccountEntitiesColdTier(env as never, NEW_COLDKEY_SS58),
      null,
    );
  }
});
test("a complete empty stream is measured absence", async () => {
  const f = nativeOwnershipEnv([]);
  assert.equal(
    (await loadAccountEntitiesColdTier(f.env, NEW_COLDKEY_SS58))
      ?.ownership_tie_count,
    0,
  );
  assert.equal((await loadSubnetOwnershipHistoryColdTier(f.env, 7))?.count, 0);
});
test("subnet history narrows the shared event stream without discarding other-subnet evidence", async () => {
  const f = nativeOwnershipEnv([
    ownershipRow(),
    ownershipRow({
      block_number: 8600000,
      args: JSON.stringify({
        netuid: 18,
        old_coldkey: OLD_COLDKEY_BYTES,
        new_coldkey: NEW_COLDKEY_BYTES,
      }),
    }),
  ]);
  const data = await loadSubnetOwnershipHistoryColdTier(f.env, 7);
  assert.equal(data?.netuid, 7);
  assert.equal(data?.count, 1);
  assert.equal(
    (data?.ownership_changes as Array<Record<string, unknown>>)[0].netuid,
    7,
  );
  assert.equal(data?.event_method, "SubnetOwnerChanged");
  assert.equal((await loadSubnetOwnershipHistoryColdTier(f.env, 19))?.count, 0);
});
test("either missing source declines the entire ownership history", async () => {
  for (const f of [
    nativeOwnershipEnv(null, []),
    nativeOwnershipEnv([], null),
  ]) {
    assert.equal(await loadSubnetOwnershipHistoryColdTier(f.env, 7), null);
    assert.ok(f.keys.some((key) => key.endsWith("/chain-ownership.json")));
    assert.ok(
      f.keys.includes(
        "metagraph/state-archive/v1/subnet_ownership_history/current.json",
      ),
    );
  }
});
test("owner observations preserve chronological order, subnet filtering and empty slices", async () => {
  const f = nativeOwnershipEnv(
    [],
    [
      { netuid: 7, owner_coldkey: "second", captured_at: 2 },
      { netuid: 8, owner_coldkey: "other", captured_at: 0 },
      { netuid: 7, owner_coldkey: "first", captured_at: 1 },
    ],
  );
  assert.deepEqual(await loadSubnetOwnerObservations(f.env, 7), [
    { owner_coldkey: "first", captured_at: 1 },
    { owner_coldkey: "second", captured_at: 2 },
  ]);
  assert.deepEqual(await loadSubnetOwnerObservations(f.env, 999), []);
  const pointer =
    "metagraph/state-archive/v1/subnet_ownership_history/current.json";
  f.objects.set(pointer, { raw: "{}", etag: "broken", size: 2 });
  assert.equal(await loadSubnetOwnerObservations(f.env, 7), null);
});
test("invalid subnet identifiers stop before any storage read", async () => {
  const f = nativeOwnershipEnv([]);
  for (const value of [null, "seven", -3])
    assert.equal(await loadSubnetOwnershipHistoryColdTier(f.env, value), null);
  assert.equal(await loadSubnetOwnerObservations(f.env, -1), null);
  assert.deepEqual(f.keys, []);
});
test("the portable producer retains its explicitly injected native query and argument restoration", async () => {
  for (const network of [undefined, "testnet"] as const) {
    const queries: string[] = [];
    const rows = await fetchOwnershipChangeRows(
      {},
      network,
      async (_env, sql) => {
        queries.push(sql);
        return [ownershipRow(), ownershipRow({ args: { netuid: 18 } })];
      },
    );
    assert.equal(queries.length, 1);
    assert.match(
      queries[0],
      new RegExp(
        `FROM ${network === "testnet" ? "chain_testnet" : "chain"}\\.chain_events`,
      ),
    );
    assert.match(
      queries[0],
      /pallet = 'SubtensorModule' AND method = 'SubnetOwnerChanged' ORDER BY block_number ASC/,
    );
    assert.ok(!queries[0].includes(NEW_COLDKEY_SS58));
    assert.deepEqual(rows?.[0].args, JSON.parse(ownershipRow().args));
    assert.deepEqual(rows?.[1].args, { netuid: 18 });
  }
  assert.equal(
    await fetchOwnershipChangeRows({}, undefined, async () => null),
    null,
  );
  assert.equal(
    await fetchOwnershipChangeRows({}, undefined, async () => [
      ownershipRow({ args: "bad" }),
    ]),
    null,
  );
});

const FLOOR_MS = 1_796_000_000_000;
const FLOOR_ISO = new Date(FLOOR_MS).toISOString();

test("a windowed read starts at the floor it is given, and an unusable floor declines before any read", async () => {
  const queries: string[] = [];
  const rows = await fetchOwnershipChangeRows(
    {},
    undefined,
    async (_env, sql) => {
      queries.push(sql);
      return [ownershipRow()];
    },
    FLOOR_MS,
  );
  assert.equal(rows?.length, 1);
  assert.match(
    queries[0]!,
    new RegExp(
      `method = 'SubnetOwnerChanged' AND observed_at >= ${FLOOR_MS} ORDER BY block_number ASC`,
    ),
  );
  for (const bad of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
    assert.equal(
      await fetchOwnershipChangeRows(
        {},
        undefined,
        async (_env, sql) => {
          queries.push(sql);
          return [];
        },
        bad,
      ),
      null,
      String(bad),
    );
  }
  assert.equal(queries.length, 1, "no read for an unusable floor");
});

test("the chain core admits the stream read from its events floor, and still refuses it unbounded", async () => {
  // The refusal that kept chain-ownership absent: a history read with no window
  // is admitted only where the events family starts at genesis. Read from the
  // floor, the same stream is admitted.
  const floor = { block: 9_475_200, ms: FLOOR_MS };
  const floors = {
    mainnet: {
      blocks: floor,
      extrinsics: floor,
      chain_events: floor,
      account_events: floor,
    },
  };
  const sqlFor = async (from?: number) => {
    let sql = "";
    await fetchOwnershipChangeRows(
      {},
      undefined,
      async (_env, text) => {
        sql = text;
        return [];
      },
      from,
    );
    return sql;
  };
  assert.notEqual(chainCoreLakeStatement(await sqlFor(FLOOR_MS), floors), null);
  assert.equal(chainCoreLakeStatement(await sqlFor(), floors), null);
  assert.equal(
    chainCoreLakeStatement(await sqlFor(FLOOR_MS - 1), floors),
    null,
    "a read reaching below the floor is still refused",
  );
});

test("a stream read from a floor is served with the floor named, and its counts stay real", async () => {
  const f = nativeOwnershipEnv(
    [ownershipRow()],
    [
      { netuid: 7, owner_coldkey: "first", captured_at: 1 },
      { netuid: 7, owner_coldkey: "second", captured_at: 2 },
    ],
    FLOOR_ISO,
  );
  const entities = await loadAccountEntitiesColdTier(f.env, NEW_COLDKEY_SS58);
  assert.equal(entities?.ownership_tie_count, 1);
  const marker = (
    entities as { degraded?: { reason: string; detail?: string } }
  ).degraded;
  assert.equal(marker?.reason, OWNERSHIP_DEGRADED_EVENTS_FROM_FLOOR);
  assert.match(marker?.detail ?? "", new RegExp(FLOOR_ISO));

  const history = await loadSubnetOwnershipHistoryColdTier(f.env, 7);
  // The event in the stream and the observed change both answer.
  assert.equal(history?.count, 2);
  const historyMarker = history?.degraded as
    { reason: string; detail?: string } | undefined;
  assert.equal(historyMarker?.reason, OWNERSHIP_DEGRADED_EVENTS_FROM_FLOOR);
  assert.match(historyMarker?.detail ?? "", new RegExp(FLOOR_ISO));
});

test("a stream read from genesis carries no floor marker, with or without the field", async () => {
  for (const eventsFrom of [undefined, null]) {
    const f = nativeOwnershipEnv([ownershipRow()], [], eventsFrom);
    const entities = await loadAccountEntitiesColdTier(f.env, NEW_COLDKEY_SS58);
    assert.equal(entities?.ownership_tie_count, 1);
    assert.equal("degraded" in (entities ?? {}), false);
    const history = await loadSubnetOwnershipHistoryColdTier(f.env, 7);
    assert.equal(history?.count, 1);
    assert.equal("degraded" in (history ?? {}), false);
  }
});

test("owner observations come from the application's store where it holds them", async () => {
  const seen: { sql: string; values?: unknown[] }[] = [];
  const store = (rows: Record<string, unknown>[] | Error) => ({
    NATIVE_READ_STORE: {
      tables: ["subnet_ownership_history"],
      store: {
        async query(sql: string, values?: unknown[]) {
          seen.push({ sql, values });
          if (rows instanceof Error) throw rows;
          return rows;
        },
        async first() {
          return null;
        },
      },
    },
  });
  assert.deepEqual(
    await loadSubnetOwnerObservations(
      store([
        { owner_coldkey: "first", captured_at: "1796000000000" },
        { owner_coldkey: "second", captured_at: 1796000300000 },
      ]) as never,
      7,
    ),
    [
      { owner_coldkey: "first", captured_at: 1_796_000_000_000 },
      { owner_coldkey: "second", captured_at: 1_796_000_300_000 },
    ],
  );
  assert.match(seen[0]!.sql, /FROM subnet_ownership_history WHERE netuid = \?/);
  assert.match(seen[0]!.sql, /ORDER BY captured_at ASC/);
  assert.deepEqual(seen[0]!.values, [7]);
  assert.deepEqual(
    await loadSubnetOwnerObservations(store([]) as never, 7),
    [],
  );
  // A bound store that cannot answer declines; it does not fall through to a
  // different copy of the ledger.
  assert.equal(
    await loadSubnetOwnerObservations(store(new Error("down")) as never, 7),
    null,
  );
  // A store that does not own the table refuses the read by name.
  assert.equal(
    await loadSubnetOwnerObservations(
      {
        NATIVE_READ_STORE: {
          tables: ["subnets"],
          store: { query: async () => [], first: async () => null },
        },
      } as never,
      7,
    ),
    null,
  );
});

test("a published archive answers before the store, and a broken one declines rather than falling through", async () => {
  const store = {
    tables: ["subnet_ownership_history"],
    store: {
      async query() {
        return [{ owner_coldkey: "from-store", captured_at: 5 }];
      },
      async first() {
        return null;
      },
    },
  };
  const f = nativeOwnershipEnv(
    [],
    [{ netuid: 7, owner_coldkey: "from-archive", captured_at: 1 }],
  );
  const both = { ...f.env, NATIVE_READ_STORE: store };
  assert.deepEqual(await loadSubnetOwnerObservations(both as never, 7), [
    { owner_coldkey: "from-archive", captured_at: 1 },
  ]);
  f.objects.set(
    "metagraph/state-archive/v1/subnet_ownership_history/current.json",
    { raw: "{}", etag: "broken", size: 2 },
  );
  assert.equal(await loadSubnetOwnerObservations(both as never, 7), null);
});

test("the state schema's owner ledger answers first once observed, and a failing one declines", async () => {
  // ADR 0029 phase 2: state.subnets ahead of the published archive and the
  // store, which are never read once the producer has observed subnets.
  const f = nativeOwnershipEnv(
    [],
    [{ netuid: 7, owner_coldkey: "from-archive", captured_at: 1 }],
  );
  const ledger = [
    { owner_coldkey: "first", captured_at: 10 },
    { owner_coldkey: "second", captured_at: 20 },
  ];
  const asked: number[] = [];
  const observed = {
    ...f.env,
    SUBNET_STATE_STORE: subnetStateStub({
      ownerObservations: async (netuid) => {
        asked.push(netuid);
        return ledger;
      },
    }),
  };
  assert.deepEqual(
    await loadSubnetOwnerObservations(observed as never, 7),
    ledger,
  );
  assert.deepEqual(asked, [7]);
  assert.deepEqual(f.keys, [], "the archive is not read");
  // Before the first pass the archive answers as it did.
  assert.deepEqual(
    await loadSubnetOwnerObservations(
      { ...f.env, SUBNET_STATE_STORE: subnetStateStub() } as never,
      7,
    ),
    [{ owner_coldkey: "from-archive", captured_at: 1 }],
  );
  assert.equal(
    await loadSubnetOwnerObservations(
      {
        ...f.env,
        SUBNET_STATE_STORE: subnetStateStub({
          ownerObservations: async () => {
            throw new Error("state unavailable");
          },
        }),
      } as never,
      7,
    ),
    null,
  );
});
