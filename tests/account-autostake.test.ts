// The account-autostake card: the pure builder and its declines, the native
// store seam, the state-schema store's read, and the REST handler, router
// and GraphQL/MCP mirrors.
import assert from "node:assert/strict";
import { describe, test, vi } from "vitest";
import {
  buildAccountAutostake,
  loadAccountAutostake,
} from "../src/account-autostake.ts";
import {
  AUTOSTAKE_COLDKEY_CAP,
  selectedAutostakeStore,
  type AutostakeRead,
  type AutostakeStore,
} from "../src/account-autostake-store.ts";
import { createStateAutostakeStore } from "../src/db/state-autostake.ts";
import { CHAIN_CORE_DETAIL } from "../src/chain-core-read.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { AccountAutostakeArtifactSchema } from "../schemas-src/routes/account-autostake.ts";
import { handleAccountAutostake } from "../workers/request-handlers/entities.ts";
import { handleRequest } from "../workers/api.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import type { Row } from "./row-type.ts";

const ss58 = (hex: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(hex, "hex"))) as string;
const ACCOUNT_HEX = "01".repeat(32);
const HOTKEY_HEX = "02".repeat(32);
const COLDKEY_HEX = "03".repeat(32);
const ACCOUNT = ss58(ACCOUNT_HEX);
const HOTKEY = ss58(HOTKEY_HEX);
const COLDKEY = ss58(COLDKEY_HEX);

const READ: AutostakeRead = {
  block_number: 9_646_000,
  destinations: [{ netuid: 4, hotkey: HOTKEY }],
  incoming: [{ netuid: 9, coldkeys: [COLDKEY], coldkey_count: 1 }],
};

function store(overrides: Partial<AutostakeStore> = {}): AutostakeStore {
  return { read: async () => READ, ...overrides };
}

describe("buildAccountAutostake", () => {
  test("no read is the decline: null counts, never zero", () => {
    const data = buildAccountAutostake(null, null, ACCOUNT);
    assert.equal(data.destination_count, null);
    assert.equal(data.incoming_count, null);
    assert.equal(data.observed_block, null);
    assert.deepEqual(data.destinations, []);
    assert.deepEqual(data.incoming, []);
    assert.equal(data.history, null);
    AccountAutostakeArtifactSchema.parse(data);
  });

  test("a read is served as measured, an empty one as a measured zero", () => {
    const data = buildAccountAutostake(READ, null, ACCOUNT);
    assert.equal(data.destination_count, 1);
    assert.equal(data.incoming_count, 1);
    assert.equal(data.observed_block, 9_646_000);
    AccountAutostakeArtifactSchema.parse(data);
    const none = buildAccountAutostake(
      { block_number: 1, destinations: [], incoming: [] },
      { events: [], event_count: 0, covered_since: null },
      ACCOUNT,
    );
    assert.equal(none.destination_count, 0);
    assert.equal(none.incoming_count, 0);
    AccountAutostakeArtifactSchema.parse(none);
  });
});

describe("selectedAutostakeStore and the loader", () => {
  test("an absent store and an unbound event store are both declines", async () => {
    assert.equal(selectedAutostakeStore({}), null);
    assert.deepEqual(await loadAccountAutostake({}, ACCOUNT), {
      read: null,
      history: null,
    });
  });

  test("a bound store answers; a failed read is the decline, not a thrown request", async () => {
    assert.deepEqual(
      (await loadAccountAutostake({ AUTOSTAKE_STORE: store() }, ACCOUNT)).read,
      READ,
    );
    const failing = store({
      read: async () => {
        throw new Error("pg down");
      },
    });
    assert.equal(
      (await loadAccountAutostake({ AUTOSTAKE_STORE: failing }, ACCOUNT)).read,
      null,
    );
  });

  test("a misshapen store is a configuration error", () => {
    for (const bad of [null, {}, { read: 1 }])
      assert.throws(
        () => selectedAutostakeStore({ AUTOSTAKE_STORE: bad }),
        /Invalid native autostake store/,
      );
  });
});

describe("the AutoStakeAdded history", () => {
  const OBSERVED_MS = 1_763_000_000_000;
  const eventRow = (overrides: Row = {}): Row => ({
    block_number: 6_500_000,
    event_index: 2,
    extrinsic_index: 1,
    event_kind: "AutoStakeAdded",
    hotkey: HOTKEY,
    coldkey: ACCOUNT,
    netuid: 4,
    uid: null,
    amount_tao: 0.5,
    alpha_amount: null,
    observed_at: OBSERVED_MS,
    ...overrides,
  });
  const eventsEnv = (events: Row[], floorMs: number | null) => ({
    NATIVE_CHAIN_READ_STORE: {
      store: {
        async query(sql: string) {
          if (sql === CHAIN_CORE_DETAIL.accountEventsFloor)
            return [{ floor_ms: floorMs }];
          return events;
        },
      },
    },
  });

  test("a bound event store serves the payouts over its coverage floor", async () => {
    const { history } = await loadAccountAutostake(
      eventsEnv([eventRow()], OBSERVED_MS - 86_400_000),
      ACCOUNT,
    );
    assert.ok(history);
    assert.equal(history.event_count, 1);
    assert.equal(history.events[0]!.event_kind, "AutoStakeAdded");
    assert.equal(
      history.covered_since,
      new Date(OBSERVED_MS - 86_400_000).toISOString(),
    );
  });

  test("an empty page is a measurement; an unread or zero floor is null", async () => {
    for (const floor of [null, 0]) {
      const { history } = await loadAccountAutostake(
        eventsEnv([], floor),
        ACCOUNT,
      );
      assert.deepEqual(history, {
        events: [],
        event_count: 0,
        covered_since: null,
      });
    }
  });

  test("a history read that throws is the decline alone", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const env = {
        AUTOSTAKE_STORE: store(),
        get NATIVE_CHAIN_READ_STORE(): unknown {
          throw new Error("binding exploded");
        },
      };
      const loaded = await loadAccountAutostake(env, ACCOUNT);
      assert.equal(loaded.history, null);
      assert.deepEqual(loaded.read, READ);
    } finally {
      quiet.mockRestore();
    }
  });
});

describe("createStateAutostakeStore", () => {
  function fakeState(rows: Row[]) {
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    return {
      calls,
      query: async <T>(text: string, values?: unknown[]) => {
        calls.push({ text, values });
        return rows as T[];
      },
    };
  }
  const item = (name: string, block = "9646000") => ({
    item: name,
    block,
    netuid: null,
    value: null,
  });

  test("before a pass has read both maps the read is null", async () => {
    const state = fakeState([item("AutoStakeDestination")]);
    assert.equal(await createStateAutostakeStore(state).read(ACCOUNT), null);
  });

  test("maps from different blocks do not describe a single reading", async () => {
    const state = fakeState([
      item("AutoStakeDestination"),
      item("AutoStakeDestinationColdkeys", "9645000"),
    ]);
    assert.equal(await createStateAutostakeStore(state).read(ACCOUNT), null);
  });

  test("one bounded read through the accounts index, values as SS58", async () => {
    const state = fakeState([
      {
        item: "AutoStakeDestination",
        block: "9646000",
        netuid: 4,
        value: JSON.stringify(`0x${HOTKEY_HEX}`),
      },
      {
        item: "AutoStakeDestinationColdkeys",
        block: "9646000",
        netuid: 9,
        value: JSON.stringify([`0x${COLDKEY_HEX}`]),
      },
      // The chain keeps an emptied list: no incoming there.
      {
        item: "AutoStakeDestinationColdkeys",
        block: "9646000",
        netuid: 11,
        value: "[]",
      },
    ]);
    const read = await createStateAutostakeStore(state).read(ACCOUNT);
    assert.deepEqual(read, READ);
    assert.equal(state.calls.length, 1);
    assert.deepEqual(state.calls[0]!.values, [ACCOUNT_HEX]);
    assert.match(
      state.calls[0]!.text,
      /v\.accounts @> ARRAY\[decode\(\?, 'hex'\)\]/,
    );
    assert.match(state.calls[0]!.text, /v\.valid_to IS NULL/);
    assert.match(state.calls[0]!.text, /LIMIT \d+$/);
  });

  test("a pass that read both maps and holds nothing for the account is a measured empty", async () => {
    const state = fakeState([
      item("AutoStakeDestination"),
      item("AutoStakeDestinationColdkeys"),
    ]);
    assert.deepEqual(await createStateAutostakeStore(state).read(ACCOUNT), {
      block_number: 9_646_000,
      destinations: [],
      incoming: [],
    });
  });

  test("a long incoming list is capped, with its full count", async () => {
    const many = Array.from(
      { length: AUTOSTAKE_COLDKEY_CAP + 5 },
      () => `0x${COLDKEY_HEX}`,
    );
    const state = fakeState([
      item("AutoStakeDestination"),
      {
        item: "AutoStakeDestinationColdkeys",
        block: "9646000",
        netuid: 9,
        value: JSON.stringify(many),
      },
    ]);
    const read = await createStateAutostakeStore(state).read(ACCOUNT);
    assert.equal(read!.incoming[0]!.coldkeys.length, AUTOSTAKE_COLDKEY_CAP);
    assert.equal(read!.incoming[0]!.coldkey_count, AUTOSTAKE_COLDKEY_CAP + 5);
  });

  test("a pass that read only one map is not yet a reading", async () => {
    const state = fakeState([item("AutoStakeDestinationColdkeys")]);
    assert.equal(await createStateAutostakeStore(state).read(ACCOUNT), null);
  });

  test("a list of one, stored as its only account, reads as one account", async () => {
    const state = fakeState([
      item("AutoStakeDestination"),
      {
        item: "AutoStakeDestinationColdkeys",
        block: "9646000",
        netuid: 9,
        value: JSON.stringify(`0x${COLDKEY_HEX}`),
      },
    ]);
    const read = await createStateAutostakeStore(state).read(ACCOUNT);
    assert.deepEqual(read!.incoming, READ.incoming);
  });

  test("an incoming value that names no account, or a destination that is not text, fails the read", async () => {
    for (const row of [
      {
        item: "AutoStakeDestinationColdkeys",
        block: "9646000",
        netuid: 9,
        value: "7",
      },
      {
        item: "AutoStakeDestination",
        block: "9646000",
        netuid: 4,
        value: "7",
      },
    ]) {
      const state = fakeState([
        item("AutoStakeDestination"),
        item("AutoStakeDestinationColdkeys"),
        row,
      ]);
      await assert.rejects(
        createStateAutostakeStore(state).read(ACCOUNT),
        /Invalid native autostake value/,
      );
    }
  });

  test("a value out of shape fails the read; a malformed account is refused before it", async () => {
    const state = fakeState([
      item("AutoStakeDestinationColdkeys"),
      {
        item: "AutoStakeDestination",
        block: "9646000",
        netuid: 4,
        value: JSON.stringify("0x1234"),
      },
    ]);
    await assert.rejects(
      createStateAutostakeStore(state).read(ACCOUNT),
      /Invalid native autostake value/,
    );
    const untouched = fakeState([]);
    await assert.rejects(
      createStateAutostakeStore(untouched).read("not-an-address"),
      /Invalid native autostake account/,
    );
    assert.equal(untouched.calls.length, 0);
  });
});

describe("the REST handler and router", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;

  test("no bound store is the schema-stable decline", async () => {
    const res = await handleAccountAutostake(
      new Request(
        `https://api.metagraph.sh/api/v1/accounts/${ACCOUNT}/autostake`,
      ),
      {} as unknown as Env,
      ACCOUNT,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as Row;
    assert.equal((body.data as Row).destination_count, null);
    assert.equal(
      (body.meta as Row).artifact_path,
      `/metagraph/accounts/${ACCOUNT}/autostake.json`,
    );
  });

  test("the handler refuses a malformed address itself, before any read", async () => {
    let reads = 0;
    const res = await handleAccountAutostake(
      new Request("https://api.metagraph.sh/api/v1/accounts/x/autostake"),
      {
        AUTOSTAKE_STORE: store({
          read: async () => {
            reads += 1;
            return READ;
          },
        }),
      } as unknown as Env,
      "not-an-address",
    );
    assert.equal(res.status, 400);
    assert.equal(
      (((await res.json()) as Row).error as Row).code,
      "invalid_ss58",
    );
    assert.equal(reads, 0);
  });

  test("the router serves a bound store's reading", async () => {
    const res = await handleRequest(
      new Request(
        `https://api.metagraph.sh/api/v1/accounts/${ACCOUNT}/autostake`,
      ),
      { AUTOSTAKE_STORE: store() } as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 200);
    const data = ((await res.json()) as Row).data as Row;
    assert.deepEqual(data.destinations, READ.destinations);
    assert.deepEqual(data.incoming, READ.incoming);
  });

  test("a spent data budget is a 429 before any read, and a malformed address costs none", async () => {
    let limited = 0;
    let reads = 0;
    const env = {
      AUTOSTAKE_STORE: store({
        read: async () => {
          reads += 1;
          return READ;
        },
      }),
      DATA_RATE_LIMITER: {
        limit() {
          limited += 1;
          return Promise.resolve({ success: false });
        },
      },
    } as unknown as Env;
    const get = (path: string) =>
      handleRequest(new Request(`https://api.metagraph.sh${path}`), env, ctx);
    assert.equal(
      (await get(`/api/v1/accounts/${ACCOUNT}/autostake`)).status,
      429,
    );
    assert.equal(limited, 1);
    assert.equal(reads, 0);
    const bad = `${ACCOUNT.slice(0, -1)}${ACCOUNT.endsWith("a") ? "b" : "a"}`;
    assert.equal((await get(`/api/v1/accounts/${bad}/autostake`)).status, 400);
    assert.equal(limited, 1);
  });

  test("a bad checksum is a 400, testnet has no variant, and a query parameter is refused", async () => {
    const bad = `${ACCOUNT.slice(0, -1)}${ACCOUNT.endsWith("a") ? "b" : "a"}`;
    const get = (path: string) =>
      handleRequest(
        new Request(`https://api.metagraph.sh${path}`),
        {} as unknown as Env,
        ctx,
      );
    assert.equal((await get(`/api/v1/accounts/${bad}/autostake`)).status, 400);
    assert.equal(
      (await get(`/api/v1/testnet/accounts/${ACCOUNT}/autostake`)).status,
      404,
    );
    assert.equal(
      (await get(`/api/v1/accounts/${ACCOUNT}/autostake?limit=5`)).status,
      400,
    );
  });
});

describe("the GraphQL and MCP mirrors", () => {
  const boundEnv = () => ({
    ...createLocalArtifactEnv(),
    AUTOSTAKE_STORE: store(),
  });

  test("account_autostake resolves the decline and a reading", async () => {
    const query = `{ account_autostake(ss58: "${ACCOUNT}") { destination_count destinations { netuid hotkey } incoming { netuid coldkey_count } } }`;
    const run = async (env: unknown) => {
      const res = await handleGraphQLRequest(
        new Request("https://api.metagraph.sh/api/v1/graphql", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query }),
        }),
        env as Env,
      );
      return (await res.json()) as Row;
    };
    const declined = await run({});
    assert.equal(declined.errors, undefined);
    assert.deepEqual((declined.data as Row).account_autostake, {
      destination_count: null,
      destinations: [],
      incoming: [],
    });
    const served = (await run(boundEnv())).data as Row;
    assert.deepEqual(served.account_autostake, {
      destination_count: 1,
      destinations: [{ netuid: 4, hotkey: HOTKEY }],
      incoming: [{ netuid: 9, coldkey_count: 1 }],
    });
  });

  test("account_autostake refuses a malformed address as bad input", async () => {
    const res = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: `{ account_autostake(ss58: "not-an-address") { destination_count } }`,
        }),
      }),
      boundEnv() as unknown as Env,
    );
    const body = (await res.json()) as Row;
    const errors = body.errors as Row[];
    assert.equal(errors.length, 1);
    assert.equal((errors[0]!.extensions as Row).code, "BAD_USER_INPUT");
  });

  test("get_account_autostake answers the same reading", async () => {
    const res = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "get_account_autostake",
            arguments: { ss58: ACCOUNT },
          },
        }),
      }),
      boundEnv() as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    const body = (await res.json()) as Row;
    const data = (body.result as Row).structuredContent as Row;
    assert.equal(data.destination_count, 1);
    assert.equal((data.incoming as Row[])[0].coldkey_count, 1);
  });
});
