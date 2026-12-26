// What holds an account's balance and which proxy calls are pending: the
// builders, the store seam, the state reader against a real PostgreSQL engine
// (PGlite), and the balance and proxies answers that carry them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, test } from "vitest";
import { AccountBalanceArtifactSchema } from "../schemas-src/routes/account-balance.ts";
import { AccountProxiesArtifactSchema } from "../schemas-src/routes/account-proxies.ts";
import { loadAccountBalance } from "../src/account-balance.ts";
import {
  balanceReasons,
  loadBalanceHolds,
  loadProxyAnnouncements,
  proxyAnnouncements,
} from "../src/account-storage.ts";
import {
  selectedAccountStorageStore,
  type AccountStorageStore,
} from "../src/account-storage-store.ts";
import { createStateAccountStorageStore } from "../src/db/state-account-storage.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { MCP_TOOLS } from "../src/mcp-server.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { handleAccountProxies } from "../workers/request-handlers/entities.ts";
import { RELATION_STATE_MIGRATIONS } from "./helpers/relation-state-fixture.ts";

const BLOCK = 9_800_000;
const HEX = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const ss58 = (n: number) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(HEX(n), "hex"))) as string;
const [REAL, DELEGATE, OTHER] = [ss58(1), ss58(2), ss58(3)] as [
  string,
  string,
  string,
];
const HASH = `0x${"ab".repeat(32)}`;
const HOLDS = [{ id: { Preimage: "Preimage" }, amount: "1500000000" }];
const call = (real: string, height: unknown = 100, hash: unknown = HASH) => ({
  real,
  call_hash: hash,
  height,
});
const entry = (delegate: unknown, calls: unknown) => ({
  key: [delegate],
  value: [calls, "1000"],
});

const store = (
  overrides: Partial<AccountStorageStore> = {},
): AccountStorageStore => ({
  holds: async () => ({
    holds: { block_number: BLOCK, value: HOLDS },
    freezes: { block_number: BLOCK, value: null },
  }),
  announcements: async () => ({
    block_number: BLOCK,
    entries: [entry(DELEGATE, [call(REAL), call(OTHER, 200)])],
  }),
  ...overrides,
});

describe("balanceReasons", () => {
  const read = (value: unknown) =>
    balanceReasons({ block_number: BLOCK, value });
  test("an unread item is null, an account with no entry a measured nothing", () => {
    assert.equal(balanceReasons(null), null);
    assert.deepEqual(read(null), []);
    assert.deepEqual(read(HOLDS), [
      { pallet: "Preimage", reason: "Preimage", amount_tao: 1.5 },
    ]);
  });

  test("a list of one, stored as its only entry, reads as one reason", () => {
    assert.deepEqual(read(HOLDS[0]), read(HOLDS));
    assert.equal(read({ id: "Lending", amount: "-1" }), null);
  });

  test("a reason without a part of its own names its pallet alone", () => {
    assert.deepEqual(read([{ id: "Lending", amount: "1" }]), [
      { pallet: "Lending", reason: null, amount_tao: 1e-9 },
    ]);
    assert.equal(
      read([{ id: { Lending: { pool: 1 } }, amount: "1" }])![0]!.reason,
      null,
    );
  });

  test("one entry that does not decode makes the whole list unreadable", () => {
    for (const bad of [
      7,
      [...HOLDS, null],
      [...HOLDS, { id: {}, amount: "1" }],
      [...HOLDS, { id: 4, amount: "1" }],
      [...HOLDS, { id: "Lending", amount: "-1" }],
    ])
      assert.equal(read(bad), null);
  });
});

describe("proxyAnnouncements", () => {
  const read = (entries: Array<{ key: unknown; value: unknown }>, who = REAL) =>
    proxyAnnouncements({ block_number: BLOCK, entries }, who);
  test("the account acted for sees its own; the proxy sees all it announced", () => {
    const entries = [entry(DELEGATE, [call(REAL), call(OTHER, 200)])];
    assert.deepEqual(read(entries), [
      {
        delegate: DELEGATE,
        real: REAL,
        call_hash: HASH,
        announced_block: 100,
      },
    ]);
    // Newest first.
    assert.deepEqual(
      read(entries, DELEGATE)!.map((row) => [row.real, row.announced_block]),
      [
        [OTHER, 200],
        [REAL, 100],
      ],
    );
    assert.deepEqual(read([]), []);
  });

  test("an entry that does not decode makes the list unreadable", () => {
    for (const bad of [
      { key: "x", value: [[]] },
      { key: [7], value: [[]] },
      { key: [DELEGATE], value: null },
      entry(DELEGATE, "x"),
      entry(DELEGATE, [null]),
      entry(DELEGATE, [call(REAL, "100")]),
      entry(DELEGATE, [call(REAL, 100, 7)]),
    ])
      assert.equal(read([bad]), null);
  });
});

describe("the store seam", () => {
  const none = { holds: null, freezes: null, holds_block: null };
  const silent = { announcements: null, announcements_block: null };
  test("an absent key is no store; a wrong shape is a configuration error", () => {
    for (const env of [null, "env", {}])
      assert.equal(selectedAccountStorageStore(env), null);
    for (const wrong of [
      null,
      "store",
      {},
      { holds: async () => null },
      { announcements: async () => null },
    ])
      assert.throws(
        () => selectedAccountStorageStore({ ACCOUNT_STORAGE_STORE: wrong }),
        /Invalid native account storage store/,
      );
  });

  test("no store, no reading and a failed read are all null", async () => {
    assert.deepEqual(await loadBalanceHolds({}, REAL), none);
    assert.deepEqual(await loadProxyAnnouncements({}, REAL), silent);
    const failing = async () => {
      throw new Error("pg down");
    };
    const down = {
      ACCOUNT_STORAGE_STORE: store({ holds: failing, announcements: failing }),
    };
    assert.deepEqual(await loadBalanceHolds(down, REAL), none);
    assert.deepEqual(await loadProxyAnnouncements(down, REAL), silent);
    const unread = {
      ACCOUNT_STORAGE_STORE: store({
        holds: async () => ({ holds: null, freezes: null }),
        announcements: async () => null,
      }),
    };
    assert.deepEqual(await loadBalanceHolds(unread, REAL), none);
    assert.deepEqual(await loadProxyAnnouncements(unread, REAL), silent);
  });

  test("one item read and not the other leaves only that one null", async () => {
    const env = {
      ACCOUNT_STORAGE_STORE: store({
        holds: async () => ({
          holds: null,
          freezes: { block_number: BLOCK, value: null },
        }),
      }),
    };
    assert.deepEqual(await loadBalanceHolds(env, REAL), {
      holds: null,
      freezes: [],
      holds_block: BLOCK,
    });
  });
});

describe("the state reader", () => {
  // The two tables' migrations stand on different predecessors, so each is
  // read in a database of its own.
  const values = new PGlite();
  const entries = new PGlite();
  const readerOf = (pg: PGlite) =>
    createStateAccountStorageStore({
      query: async <T>(text: string, args: unknown[] = []) =>
        (await pg.query(toPositionalPlaceholders(text), args as never[]))
          .rows as T[],
    });
  const migrate = async (pg: PGlite, files: readonly string[]) => {
    for (const file of files)
      await pg.exec(
        readFileSync(
          new URL(`../migrations/postgres/${file}`, import.meta.url),
          "utf8",
        ),
      );
    await pg.exec("SET search_path TO state");
  };
  beforeAll(async () => {
    await migrate(values, [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0070_state_subnets_and_stake.sql",
      "0073_state_chain_census.sql",
      "0089_state_param_scopes.sql",
      "0074_market.sql",
      "0077_state_storage_values.sql",
    ]);
    await migrate(entries, RELATION_STATE_MIGRATIONS);
  });
  afterAll(async () => {
    await values.close();
    await entries.close();
  });

  test("holds are read only from a completed pass, each item on its own", async () => {
    const [pg, reader] = [values, readerOf(values)];
    assert.deepEqual(await reader.holds(REAL), { holds: null, freezes: null });
    await pg.query(
      "INSERT INTO storage_items (id, pallet, item, block_number, entries) VALUES " +
        "(1, 'Balances', 'Holds', $1, 1), (2, 'Balances', 'Freezes', $1, 0)",
      [BLOCK],
    );
    await pg.query(
      "INSERT INTO storage_values (item, key, valid_from, valid_to, accounts, key_parts, value) VALUES " +
        "(1, '\\x01', 5, 9, ARRAY[decode($1, 'hex')], '[]', '[]'), " +
        "(1, '\\x01', 9, NULL, ARRAY[decode($1, 'hex')], '[]', $2)",
      [HEX(1), JSON.stringify(HOLDS)],
    );
    // The pass has written its items and not finished.
    assert.deepEqual(await reader.holds(REAL), { holds: null, freezes: null });
    await pg.query(
      "INSERT INTO observations (family, block_number, observed_at) VALUES ('storage_values', $1, now())",
      [BLOCK],
    );
    assert.deepEqual(await reader.holds(REAL), {
      holds: { block_number: BLOCK, value: HOLDS },
      freezes: { block_number: BLOCK, value: null },
    });
    assert.deepEqual((await reader.holds(OTHER)).holds, {
      block_number: BLOCK,
      value: null,
    });
    await assert.rejects(
      reader.holds("not-an-address"),
      /Invalid native account storage identity/,
    );
  });

  test("announcements are found by their proxy and by the account acted for", async () => {
    const [pg, reader] = [entries, readerOf(entries)];
    assert.equal(await reader.announcements(REAL), null);
    await pg.query(
      "INSERT INTO storage_observations (pallet, item, block_number, observed_at, entries) " +
        "VALUES ('Proxy', 'Announcements', $1, now(), 1)",
      [BLOCK],
    );
    const pending = entry(DELEGATE, [call(REAL)]);
    await pg.query(
      "INSERT INTO storage_entries (pallet, item, key_suffix, valid_from, valid_to, key, value, digest) VALUES " +
        "('Proxy', 'Announcements', '\\x01', 1, 5, $1, $2, decode($3, 'hex')), " +
        "('Proxy', 'Announcements', '\\x01', 5, NULL, $1, $2, decode($3, 'hex'))",
      [JSON.stringify(pending.key), JSON.stringify(pending.value), HEX(9)],
    );
    for (const who of [REAL, DELEGATE])
      assert.deepEqual(await reader.announcements(who), {
        block_number: BLOCK,
        entries: [pending],
      });
    assert.deepEqual(await reader.announcements(OTHER), {
      block_number: BLOCK,
      entries: [],
    });
  });
});

test("the balance carries its holds on mainnet and none on testnet", async () => {
  const env = {
    ACCOUNT_STORAGE_STORE: store(),
    BALANCE_STORE: { current: async () => null, currentMany: async () => null },
  } as unknown as Env;
  const mainnet = await loadAccountBalance(env, REAL);
  AccountBalanceArtifactSchema.parse(mainnet);
  assert.deepEqual(mainnet.holds, [
    { pallet: "Preimage", reason: "Preimage", amount_tao: 1.5 },
  ]);
  assert.deepEqual(mainnet.freezes, []);
  assert.equal(mainnet.holds_block, BLOCK);
  assert.equal((await loadAccountBalance(env, REAL, "testnet")).holds, null);
});

test("REST, GraphQL and MCP give one account the same announcements", async () => {
  const env = { ACCOUNT_STORAGE_STORE: store() } as unknown as Env;
  const response = await handleAccountProxies(
    new Request(`https://api.metagraph.sh/api/v1/accounts/${REAL}/proxies`),
    env,
    REAL,
  );
  const rest = AccountProxiesArtifactSchema.parse(
    ((await response.json()) as { data: unknown }).data,
  );
  assert.equal(rest.announcements_block, BLOCK);
  assert.deepEqual(rest.announcements, [
    { delegate: DELEGATE, real: REAL, call_hash: HASH, announced_block: 100 },
  ]);
  const mcp = await MCP_TOOLS.find(
    (tool) => tool.name === "get_account_proxies",
  )!.handler({ ss58: REAL }, { env } as never);
  assert.deepEqual(mcp, rest);
  const result = await handleGraphQLRequest(
    new Request("https://api.metagraph.sh/api/v1/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query: `{ account_proxies(ss58:"${REAL}") { announcements { delegate real call_hash announced_block } announcements_block } }`,
      }),
    }),
    env,
  );
  const gql = (await result.json()) as {
    errors?: unknown;
    data: { account_proxies: unknown };
  };
  assert.equal(gql.errors, undefined);
  assert.deepEqual(gql.data.account_proxies, {
    announcements: rest.announcements,
    announcements_block: BLOCK,
  });
});
