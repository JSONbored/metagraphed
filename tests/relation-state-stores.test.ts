// The account and subnet routes switched to the state schema's relation
// tables (ADR 0029 phase 5, migration 0095), on PostgreSQL itself (PGlite):
// every switched store's reads of one fixture (tests/helpers/relation-state-
// fixture.ts, which the PostgreSQL 18 suites run too), and each route's
// builder over what the store hands it, checked against the route's
// published schema.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, test } from "vitest";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { scopedSource } from "../src/native-api-process.ts";
import { NATIVE_SOURCE_RELATIONS } from "../src/native-source-manifest.ts";
import type { PgStoreRuntime } from "../src/pg-store-runtime.ts";
import worker from "../workers/data-api.ts";
import { dataApiEnv } from "./helpers/worker-env.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { createPgAccountProxiesStore } from "../src/pg-proxies.ts";
import { createPgColdkeySwapsStore } from "../src/pg-coldkey-swaps.ts";
import { createPgEvmAssociationsStore } from "../src/pg-evm-associations.ts";
import { createPgAccountMultisigsStore } from "../src/pg-multisigs.ts";
import { createPgSubnetLimitOrdersStore } from "../src/pg-subnet-limit-orders.ts";
import {
  createPgAccountIdentityStateStore,
  IDENTITY_HISTORY_WINDOW_CAP,
} from "../src/pg-account-identity.ts";
import { createPgValidatorEnrichmentStore } from "../src/pg-validator-enrichment.ts";
import {
  buildAccountProxies,
  loadAccountProxies,
} from "../src/account-proxies.ts";
import {
  buildAccountColdkeySwap,
  buildPendingColdkeySwaps,
  loadAccountColdkeySwap,
  loadPendingColdkeySwaps,
} from "../src/coldkey-swaps.ts";
import {
  buildEvmAssociations,
  loadEvmAssociations,
} from "../src/evm-associations.ts";
import { loadAddressMapping } from "../src/address-mapping.ts";
import {
  buildAccountMultisigs,
  loadAccountMultisigs,
} from "../src/account-multisigs.ts";
import {
  buildSubnetLimitOrders,
  loadSubnetLimitOrders,
} from "../src/subnet-limit-orders.ts";
import {
  accountIdentityFromState,
  accountIdentityHistoryFromState,
  loadAccountIdentityHistoryState,
  loadAccountIdentityState,
} from "../src/account-identity-state.ts";
import { loadIdentityByColdkeyMap } from "../src/account-identity.ts";
import { identityHash } from "../src/account-identity-history.ts";
import { AccountProxiesArtifactSchema } from "../schemas-src/routes/account-proxies.ts";
import {
  AccountColdkeySwapArtifactSchema,
  PendingColdkeySwapsArtifactSchema,
} from "../schemas-src/routes/coldkey-swaps.ts";
import { AccountMultisigsArtifactSchema } from "../schemas-src/routes/account-multisigs.ts";
import { SubnetLimitOrdersArtifactSchema } from "../schemas-src/routes/subnet-limit-orders.ts";
import {
  AccountIdentityArtifactSchema,
  AccountIdentityHistoryArtifactSchema,
} from "../schemas-src/routes/account-identity.ts";
import {
  ALICE,
  assertRelationStateReads,
  BASE,
  BOB,
  blockMs,
  CAROL,
  DAVE,
  H160_HELD,
  H160_LOST,
  H160_STORAGE,
  IDENTITY_FIRST,
  IDENTITY_SECOND,
  keyHex,
  LIMIT_PRICE,
  MULTISIG,
  OBSERVED_MS,
  ORDER,
  RELATION_STATE_MIGRATIONS,
  seedRelationState,
} from "./helpers/relation-state-fixture.ts";

const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const iso = (ms: string) => new Date(Number(ms)).toISOString();
type Row = Record<string, unknown>;

describe("the relation state stores", () => {
  let db: PGlite;
  const query = async <T>(text: string, values: unknown[] = []) =>
    (await db.query<T>(toPositionalPlaceholders(text), values)).rows;
  // The `state` and `state_views` sources exactly as the native process
  // scopes them (src/native-api-process.ts scopedSource): each read its own
  // READ ONLY transaction with the schema-pinned search_path.
  const runtime = {
    transaction: <T>(
      callback: (scope: {
        query<R>(text: string, values?: unknown[]): Promise<R[]>;
        first<R>(text: string, values?: unknown[]): Promise<R | null>;
        run(text: string, values?: unknown[]): Promise<{ changes: number }>;
      }) => Promise<T>,
    ) =>
      db.transaction(async (tx) => {
        const run = (text: string, values: unknown[] = []) =>
          tx.query<Record<string, unknown>>(
            toPositionalPlaceholders(text),
            values,
          );
        return callback({
          query: async <R>(text: string, values?: unknown[]) =>
            (await run(text, values)).rows as R[],
          first: async <R>(text: string, values?: unknown[]) =>
            ((await run(text, values)).rows[0] ?? null) as R | null,
          run: async (text: string, values?: unknown[]) => ({
            changes: (await run(text, values)).affectedRows ?? 0,
          }),
        });
      }),
  } as unknown as PgStoreRuntime;
  const scoped = (name: "state" | "state_views") =>
    scopedSource(runtime, {
      name,
      schema: "state",
      owner: "fixture",
      relations: NATIVE_SOURCE_RELATIONS[name],
      access: "read",
    });
  const state = scoped("state");
  const views = scoped("state_views");
  const stores = () => ({
    proxies: createPgAccountProxiesStore(state),
    coldkeySwaps: createPgColdkeySwapsStore({ state, views }),
    evm: createPgEvmAssociationsStore(views),
    multisigs: createPgAccountMultisigsStore(views),
    limitOrders: createPgSubnetLimitOrdersStore({ state, views }),
    identity: createPgAccountIdentityStateStore({ state, views }),
  });
  const env = () => {
    const s = stores();
    return {
      ACCOUNT_PROXIES_STORE: s.proxies,
      COLDKEY_SWAPS_STORE: s.coldkeySwaps,
      EVM_ASSOCIATIONS_STORE: s.evm,
      ACCOUNT_MULTISIGS_STORE: s.multisigs,
      SUBNET_LIMIT_ORDERS_STORE: s.limitOrders,
      ACCOUNT_IDENTITY_STATE_STORE: s.identity,
    };
  };
  /** Run `check` with one family's observation withdrawn, then restore it. */
  async function unobserved(family: string, check: () => Promise<void>) {
    const [mark] = await query<{ block_number: string; observed_at: string }>(
      "SELECT block_number::text AS block_number, observed_at::text AS observed_at " +
        "FROM observations WHERE family = ?",
      [family],
    );
    await query("DELETE FROM observations WHERE family = ?", [family]);
    try {
      await check();
    } finally {
      await query(
        "INSERT INTO observations (family, block_number, observed_at) VALUES (?, ?::bigint, ?::timestamptz)",
        [family, mark!.block_number, mark!.observed_at],
      );
    }
  }

  beforeAll(async () => {
    db = new PGlite();
    for (const name of RELATION_STATE_MIGRATIONS)
      await db.exec(migration(name));
    await seedRelationState(async (text, values) =>
      db.query(text, values ?? []),
    );
    // The `state` and `state_views` sources' own search_path.
    await db.exec("SET search_path TO state");
  });

  test("every switched store reads the fixture as the routes' builders expect", async () => {
    await assertRelationStateReads(stores());
  });

  test("ordering by a key is ordering by its finney address", () => {
    const keys = [
      new Uint8Array(32),
      new Uint8Array(32).fill(255),
      ...Array.from({ length: 2000 }, () => new Uint8Array(randomBytes(32))),
    ].map((bytes) => ({
      hex: Buffer.from(bytes).toString("hex"),
      address: encodeAccountId32(bytes)!,
    }));
    assert.ok(keys.every(({ address }) => address.length === 48));
    const byKey = [...keys].sort((a, b) => (a.hex < b.hex ? -1 : 1));
    const byAddress = [...keys].sort((a, b) =>
      a.address < b.address ? -1 : 1,
    );
    assert.deepEqual(byKey, byAddress);
  });

  test("proxies: the current definitions, and no capture without an observation", async () => {
    const artifact = AccountProxiesArtifactSchema.parse(
      buildAccountProxies(await loadAccountProxies(env(), ALICE), ALICE),
    );
    assert.equal(artifact.proxy_count, 3);
    assert.equal(artifact.deposit, "1000000000");
    assert.equal(artifact.captured_at, iso(OBSERVED_MS));
    assert.deepEqual(
      artifact.proxies.map((p) => [p.delegate, p.proxy_type, p.delay]),
      [
        [BOB, "Any", 10],
        [BOB, "Staking", 0],
        [CAROL, "Staking", 0],
      ],
    );
    // An account that delegates to nobody, and a family never read, are
    // both the builder's null count: the rule the app table's reads kept.
    const none = buildAccountProxies(
      await loadAccountProxies(env(), DAVE),
      DAVE,
    );
    assert.equal(none.proxy_count, null);
    await unobserved("proxies", async () => {
      assert.deepEqual(await loadAccountProxies(env(), ALICE), []);
      assert.equal(
        buildAccountProxies(await loadAccountProxies(env(), ALICE), ALICE)
          .proxy_count,
        null,
      );
    });
  });

  test("coldkey swaps: the pending list, one account's card, and the cold decline", async () => {
    const pending = PendingColdkeySwapsArtifactSchema.parse(
      buildPendingColdkeySwaps(await loadPendingColdkeySwaps(env())),
    );
    assert.equal(pending.swap_count, 3);
    assert.deepEqual(
      pending.swaps.map((s) => [s.coldkey, s.execute_at, s.disputed]),
      [
        [BOB, 5035000, true],
        [ALICE, 5036000, false],
        [CAROL, null, null],
      ],
    );
    assert.equal(pending.swaps[1]!.announced_at, BASE + 7);
    assert.equal(pending.swaps[1]!.disputed_at, null);
    assert.deepEqual(pending.policy, {
      announcement_delay: 36000,
      reannouncement_delay: 7200,
      captured_at: iso(OBSERVED_MS),
    });
    const card = AccountColdkeySwapArtifactSchema.parse(
      buildAccountColdkeySwap(
        await loadAccountColdkeySwap(env(), ALICE),
        ALICE,
      ),
    );
    assert.equal(card.announcement?.new_coldkey, BOB);
    assert.deepEqual(card.lineage.coldkey, {
      successor: BOB,
      root: null,
      captured_at: iso(OBSERVED_MS),
    });
    assert.deepEqual(
      card.lineage.hotkey.map((h) => h.netuid),
      [3, 7],
    );
    await unobserved("coldkey_swaps", async () => {
      const cold = buildPendingColdkeySwaps(
        await loadPendingColdkeySwaps(env()),
      );
      assert.equal(cold.swap_count, null);
      assert.equal(cold.policy, null);
    });
  });

  test("EVM associations: every range newest first, and only a held one answers the mapping", async () => {
    const held = buildEvmAssociations(
      await loadEvmAssociations(env(), H160_HELD),
    );
    assert.equal(held.association_count, 3);
    assert.deepEqual(held.associations[0], {
      ss58: null,
      netuid: 64,
      uid: 7,
      associated_at: 9000100,
      captured_at: iso(blockMs(BASE + 3)),
    });
    // The newest held range carries no hotkey: the mapping keeps the
    // precompile, though an older held range and a lost one name one.
    assert.equal(held.current?.ss58, null);
    const lost = buildEvmAssociations(
      await loadEvmAssociations(env(), H160_LOST),
    );
    assert.equal(lost.association_count, 1);
    assert.equal(lost.current, null);
    const mapping = await loadAddressMapping(
      env() as unknown as Env,
      H160_STORAGE.toUpperCase().replace("0X", "0x"),
    );
    assert.equal(mapping.source, "storage");
    assert.equal(mapping.ss58, DAVE);
    assert.equal(mapping.queried_at, iso(blockMs(BASE + 3)));
    assert.equal(mapping.association_count, 1);
  });

  test("multisigs: an account's verified multisigs, from any side", async () => {
    const artifact = AccountMultisigsArtifactSchema.parse(
      buildAccountMultisigs(await loadAccountMultisigs(env(), CAROL), CAROL),
    );
    assert.deepEqual(artifact.multisigs, [
      {
        multisig: MULTISIG,
        threshold: 2,
        signatories: [ALICE, BOB, CAROL],
        signatory_count: 3,
        role: "signatory",
        captured_at: iso(blockMs(BASE + 9)),
      },
    ]);
    const own = buildAccountMultisigs(
      await loadAccountMultisigs(env(), MULTISIG),
      MULTISIG,
    );
    assert.equal((own.multisigs as { role: string }[])[0]!.role, "multisig");
    assert.equal(
      buildAccountMultisigs(await loadAccountMultisigs(env(), DAVE), DAVE)
        .multisig_count,
      null,
    );
  });

  test("limit orders: a subnet's executed orders, priced and with the chain's status, and nothing invented", async () => {
    const artifact = SubnetLimitOrdersArtifactSchema.parse(
      buildSubnetLimitOrders(await loadSubnetLimitOrders(env(), 64), 64),
    );
    assert.equal(artifact.order_count, 3);
    assert.equal(artifact.captured_at, iso(blockMs(BASE + 13)));
    // The derivation's stamp is the newest relation event within the
    // coverage, here the same OrderSkipped, so the book's stamp holds.
    assert.equal(await stores().limitOrders.derivedAt?.(), blockMs(BASE + 13));
    assert.deepEqual(
      artifact.orders.map((o) => [o.kind, o.status, o.price]),
      [
        ["LimitSell", "PartiallyFilled", String(LIMIT_PRICE.skipped)],
        // Two of BOB's TakeProfit orders at different prices: no price.
        ["TakeProfit", "Cancelled", null],
        ["LimitBuy", "Fulfilled", String(LIMIT_PRICE.executed)],
      ],
    );
    // An event derived before 0114 carries no detail; 0114's fill gives it
    // the one its extrinsic holds, and leaves the other families' rows.
    const detail = () =>
      query<{ family: string; detail: unknown }>(
        "SELECT family, detail FROM relation_events " +
          "WHERE block_number = ? AND event_index = ?",
        [BASE + 10, 6],
      );
    const [derived] = await detail();
    await query(
      "UPDATE relation_events SET detail = NULL WHERE family = 'limit_order'",
    );
    const fill = "UPDATE state.relation_events r";
    await db.exec(
      fill + migration("0114_limit_order_detail.sql").split(fill)[1],
    );
    assert.deepEqual(await detail(), [derived]);
    assert.deepEqual(derived?.detail, {
      limit_order: [
        {
          signer: keyHex(1),
          netuid: 64,
          order_type: "LimitBuy",
          limit_price: String(LIMIT_PRICE.executed),
        },
        {
          signer: keyHex(3),
          netuid: 64,
          order_type: "LimitSell",
          limit_price: String(LIMIT_PRICE.skipped),
        },
      ],
    });
    assert.equal(
      buildSubnetLimitOrders(await loadSubnetLimitOrders(env(), 66), 66)
        .order_count,
      null,
    );
  });

  test("identity: the current row, has_identity false once read, and the cold decline", async () => {
    const served = await loadAccountIdentityState(env(), ALICE);
    assert.equal(served?.status, "served");
    const alice = AccountIdentityArtifactSchema.parse(
      served?.status === "served" ? served.data : null,
    );
    assert.equal(alice.has_identity, true);
    assert.equal(alice.name, IDENTITY_SECOND.name);
    assert.equal(alice.github, IDENTITY_SECOND.github_repo);
    assert.equal(alice.discord, IDENTITY_SECOND.discord);
    assert.equal(alice.storage_version, 2);
    assert.equal(alice.captured_at, iso(OBSERVED_MS));
    const bob = await loadAccountIdentityState(env(), BOB);
    assert.deepEqual(
      bob?.status === "served"
        ? [
            bob.data.has_identity,
            bob.data.storage_version,
            bob.data.captured_at,
          ]
        : bob,
      [false, null, null],
    );
    // An address that is not a finney key has no identity to read.
    const malformed = await loadAccountIdentityState(env(), "missing");
    assert.equal(
      malformed?.status === "served" && malformed.data.has_identity,
      false,
    );
    await unobserved("identities", async () => {
      assert.deepEqual(await loadAccountIdentityState(env(), ALICE), {
        status: "cold",
      });
      // The surfaces that answer for themselves render the cold decline as
      // the no-identity shape, exactly as when the data tier declines.
      const surface = await accountIdentityFromState(env(), ALICE);
      assert.equal(surface?.has_identity, false);
    });
    assert.equal(await loadAccountIdentityState({}, ALICE), null);
    const failing = {
      ACCOUNT_IDENTITY_STATE_STORE: {
        current: async () => {
          throw new Error("down");
        },
        all: async () => [],
        history: async () => [],
      },
    };
    assert.equal(
      (await loadAccountIdentityState(failing, ALICE))?.status,
      "failed",
    );
  });

  test("identity history: the changes newest first, hashed as the retired writer hashed, in pages", async () => {
    const first = await loadAccountIdentityHistoryState(env(), ALICE, {
      limit: 1,
    });
    assert.equal(first?.status, "served");
    const page = AccountIdentityHistoryArtifactSchema.parse(
      first?.status === "served" ? first.data : null,
    );
    assert.equal(page.entry_count, 1);
    assert.equal(page.limit, 1);
    assert.equal(page.offset, 0);
    assert.equal(page.next_cursor, `${BASE + 3}.2`);
    const newest = page.entries[0]!;
    assert.equal(newest.name, IDENTITY_SECOND.name);
    assert.equal(newest.observed_at, iso(blockMs(BASE + 3)));
    assert.equal(newest.storage_version, 2);
    // The retired writer's hash: its snapshot of the seven fields under the
    // route's names, NUL-free raw values.
    const { github_repo, ...rest } = IDENTITY_SECOND;
    assert.equal(
      newest.identity_hash,
      await identityHash({ ...rest, github: github_repo }),
    );
    const second = await loadAccountIdentityHistoryState(env(), ALICE, {
      limit: 1,
      cursor: page.next_cursor,
    });
    const older = second?.status === "served" ? second.data.entries : undefined;
    assert.deepEqual(
      older?.map((e) => [e.name, e.observed_at]),
      [[IDENTITY_FIRST.name, iso(blockMs(BASE + 1))]],
    );
    const offset = await accountIdentityHistoryFromState(env(), ALICE, {
      limit: "1",
      offset: "1",
    });
    assert.deepEqual(
      offset?.entries.map((e) => e.name),
      [IDENTITY_FIRST.name],
    );
    assert.equal(offset?.offset, 1);
    const none = await loadAccountIdentityHistoryState(env(), BOB, {});
    assert.deepEqual(
      none?.status === "served"
        ? [none.data.entry_count, none.data.limit, none.data.next_cursor]
        : none,
      [0, 100, null],
    );
    // No event coverage for the network: the cold decline.
    await query("DELETE FROM chain.coverage WHERE network_id = 'finney'");
    try {
      assert.deepEqual(
        await loadAccountIdentityHistoryState(env(), ALICE, {}),
        { status: "cold" },
      );
      const surface = await accountIdentityHistoryFromState(env(), ALICE, {
        limit: 5,
      });
      assert.deepEqual(
        [surface?.entry_count, surface?.limit, surface?.offset],
        [0, 5, 0],
      );
    } finally {
      await query(
        "INSERT INTO chain.coverage (network_id, family, complete_from, complete_through) " +
          "VALUES ('finney', 'events', ?, ?)",
        [BASE, BASE + 20],
      );
    }
  });

  test("the data tier answers identity from the state schema before any relational tier", async () => {
    const fetchJson = async (path: string) => {
      const response = await worker.fetch(
        new Request(`https://example.com/api/v1/${path}`),
        // No relational tier is bound at all: the state store answers alone.
        { ...dataApiEnv(), ...env() } as never,
        { waitUntil() {} } as never,
      );
      return { status: response.status, body: (await response.json()) as Row };
    };
    const current = await fetchJson(`accounts/${ALICE}/identity`);
    assert.equal(current.status, 200);
    assert.equal(
      AccountIdentityArtifactSchema.parse(current.body).name,
      IDENTITY_SECOND.name,
    );
    const history = await fetchJson(
      `accounts/${ALICE}/identity-history?limit=1`,
    );
    assert.equal(history.status, 200);
    assert.equal(
      AccountIdentityHistoryArtifactSchema.parse(history.body).next_cursor,
      `${BASE + 3}.2`,
    );
    assert.equal(
      (await fetchJson("accounts/%C3%A9/identity")).body.has_identity,
      false,
    );
    assert.equal((await fetchJson("accounts/%E0%A4%A/identity")).status, 502);
    await unobserved("identities", async () => {
      assert.equal((await fetchJson(`accounts/${ALICE}/identity`)).status, 503);
    });
  });

  test("each LimitOrders event is derived once, keyed by its order id", async () => {
    assert.deepEqual(
      await query(
        "SELECT '0x' || encode(item_hash, 'hex') AS order_id, count(*)::int AS events " +
          "FROM relation_events WHERE family = 'limit_order' GROUP BY 1 ORDER BY 1",
      ),
      [
        { order_id: ORDER.executed, events: 1 },
        { order_id: ORDER.cancelled, events: 2 },
        { order_id: ORDER.elsewhere, events: 1 },
        { order_id: ORDER.unplaced, events: 1 },
        { order_id: ORDER.skipped, events: 2 },
      ],
    );
  });

  test("the validator joins read every current identity by address, and degrade to none", async () => {
    const identities = createPgAccountIdentityStateStore({ state, views });
    const enrichment = createPgValidatorEnrichmentStore(state, identities);
    const map = await loadIdentityByColdkeyMap(() => enrichment.identities());
    assert.deepEqual([...map.keys()], [ALICE]);
    assert.equal(map.get(ALICE)?.name, IDENTITY_SECOND.name);
    assert.equal(map.get(ALICE)?.github, IDENTITY_SECOND.github_repo);
    assert.equal(map.get(ALICE)?.captured_at, OBSERVED_MS);
    const failing = createPgValidatorEnrichmentStore(state, {
      all: async () => {
        throw new Error("down");
      },
    });
    assert.equal(
      (await loadIdentityByColdkeyMap(() => failing.identities())).size,
      0,
    );
    await unobserved("identities", async () => {
      assert.deepEqual(await identities.all(), []);
    });
  });

  test("identity history folds a bounded window, its boundary set keeping a run whole, and widens a window a run fills", async () => {
    // ALICE's sets, oldest first: Alice (BASE+1), Alice again (BASE+2),
    // Alice Two (BASE+3).
    const asked: unknown[][] = [];
    const sqls: string[] = [];
    const counted = {
      read: {
        query: <T>(text: string, values?: unknown[]) => {
          sqls.push(text);
          asked.push(values ?? []);
          return views.read.query<T>(text, values);
        },
      },
    };
    const identity = createPgAccountIdentityStateStore(
      { state, views: counted },
      { historyWindow: 1 },
    );
    const alice = keyHex(1);
    // Before BASE+3 a window of one set reads two: BASE+2 and the boundary
    // BASE+1, which equals it, so BASE+2 starts no change. Without the
    // boundary it would be served as one; the window is full and the page
    // short, so the read widens to two sets, which hold the account's first.
    const asked0 = asked.length;
    assert.deepEqual(
      (
        await identity.history(alice, {
          limit: 1,
          offset: 0,
          before: { block: BASE + 3, index: 2 },
        })
      )?.map((row) => [row.block_number, row.name]),
      [[String(BASE + 1), "Alice"]],
    );
    const windows = asked
      .slice(asked0)
      .filter((values) => values.length === 7)
      .map((values) => values.slice(4, 6));
    assert.deepEqual(windows, [
      [2, 1],
      [3, 2],
    ]);
    // The whole history, widened as its runs need.
    assert.deepEqual(
      (
        await identity.history(alice, { limit: 10, offset: 0, before: null })
      )?.map((row) => [row.block_number, row.name]),
      [
        [String(BASE + 3), "Alice Two"],
        [String(BASE + 1), "Alice"],
      ],
    );
    // The bound is the first statement's own LIMIT, ahead of the fold.
    const sql = sqls.at(-1)!;
    const bound = sql.indexOf(
      " ORDER BY block_number DESC, event_index DESC LIMIT ?), sets AS (",
    );
    assert.ok(bound > 0 && bound < sql.indexOf("lag(identity)"), sql);
    assert.match(sql, /^WITH recent AS \(SELECT block_number, event_index, /);
  });

  test("identity history past its read bound is declined, never served short", async () => {
    const full = {
      read: {
        query: async <T>(text: string) =>
          (/relation_coverage/.test(text)
            ? [{ one: 1 }]
            : [
                {
                  window_rows: IDENTITY_HISTORY_WINDOW_CAP + 1,
                  block_number: null,
                },
              ]) as T[],
      },
    };
    const identity = createPgAccountIdentityStateStore(
      { state, views: full },
      { historyWindow: IDENTITY_HISTORY_WINDOW_CAP },
    );
    await assert.rejects(
      identity.history(keyHex(1), { limit: 1, offset: 0, before: null }),
      /deeper than its read bound/,
    );
  });
});
