// One netuid's timeline (src/subnet-timeline.ts): the builder over a read
// holding two registrations of a netuid and a third, its owners, tokens and
// identities, the subnet state store's read of it on a real engine (PGlite)
// after a history walk, and the REST and MCP surfaces.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test } from "vitest";
import { SubnetTimelineArtifactSchema } from "../schemas-src/routes/subnet-timeline.ts";
import { StateSyncSchema } from "../schemas-src/state-sync.ts";
import { createPgStateSyncStore } from "../src/db/state-sync.ts";
import { createPgSubnetStateStore } from "../src/db/subnet-state.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import type {
  SubnetStateStore,
  SubnetTimelineRead,
} from "../src/subnet-state-store.ts";
import {
  buildSubnetTimeline,
  completeFrom,
  loadSubnetTimeline,
  TIMELINE_ENTRY_CAP,
  timelineEntries,
} from "../src/subnet-timeline.ts";
import { handleRequest } from "../workers/api.ts";
import { handleSubnetTimeline } from "../workers/request-handlers/entities.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { withRegistrations } from "./helpers/registration-events.ts";
import { subnetStateStub } from "./helpers/subnet-state-stub.ts";
import type { Row } from "./row-type.ts";

test("GraphQL preserves registration boundaries, exact blocks and identity changes", async () => {
  const query = async (netuid: number, read: SubnetTimelineRead | null) => {
    const res = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: `{ subnet_timeline(netuid: ${netuid}) {
            schema_version netuid observed_block captured_at complete_from
            exact_from walked entry_count entries {
              kind first_observed_block event_method event_index
              extrinsic_index block_number
              observed_at block_exact predates_capture registered_at_block
              cause owner_coldkey owner_hotkey previous_owner_coldkey
              previous_owner_hotkey token_symbol previous_token_symbol
              changes { field from to }
            }
          } }`,
        }),
      }),
      {
        ...createLocalArtifactEnv(),
        SUBNET_STATE_STORE: subnetStateStub({ timeline: async () => read }),
      } as unknown as Env,
    );
    return (await res.json()) as Row;
  };
  const confirmed = {
    ...READ,
    confirmations: new Map([
      [
        "owner_changed:300",
        {
          block_number: 299,
          first_observed_block: 300,
          event_method: "SubnetOwnerChanged",
          event_index: 0,
        },
      ],
    ]),
  };
  const empty = { ...READ, subnets: [], identities: [] };
  for (const read of [confirmed, empty, null]) {
    const answer = await query(7, read);
    assert.equal(answer.errors, undefined);
    const expected = buildSubnetTimeline(read, 7);
    assert.deepEqual((answer.data as Row).subnet_timeline, {
      ...expected,
      entries: (expected.entries as Row[]).map((entry) => ({
        first_observed_block: null,
        event_method: null,
        event_index: null,
        extrinsic_index: null,
        ...entry,
      })),
    });
  }
  const [error] = (await query(-1, READ)).errors as Row[];
  assert.equal((error!.extensions as Row).code, "BAD_USER_INPUT");
});

const T = Date.UTC(2026, 11, 1, 0, 0, 0);
const iso = (block: number) => new Date(T + block).toISOString();

const subnetRow = (
  valid_from: number,
  valid_to: number | null,
  registered_at_block: number,
  owner_coldkey: string,
  owner_hotkey: string | null,
  token_symbol: string | null,
) => ({
  valid_from,
  valid_to,
  registered_at_block,
  owner_coldkey,
  owner_hotkey,
  token_symbol,
});

const identityRow = (
  valid_from: number,
  valid_to: number | null,
  fields: Record<string, string | null>,
) => ({ valid_from, valid_to, fields });

/** Netuid 7: registered at 10 by A, transferred to B at 300, pruned by C's
 * registration at 500; C's hotkey and token moved at 2000, gone at 3000;
 * registered by D at 4000. The walk holds everything before block 1000. */
const READ: SubnetTimelineRead = {
  observed_block: 5000,
  observed_ms: T + 5000,
  walk: {
    complete_from: 0,
    exact_from: 400,
    subnets_floor: 1000,
    identities_floor: 1000,
  },
  subnets: [
    subnetRow(10, 300, 10, "A", null, "α"),
    subnetRow(300, 500, 10, "B", null, "α"),
    subnetRow(500, 1000, 500, "C", "H1", "β"),
    subnetRow(1000, 2000, 500, "C", "H1", "β"),
    subnetRow(2000, 3000, 500, "C", "H2", "γ"),
    subnetRow(4000, null, 4000, "D", "H3", null),
  ],
  identities: [
    identityRow(20, 300, { subnet_name: "first", subnet_contact: "x" }),
    identityRow(300, 450, { subnet_name: "first", description: "d" }),
    identityRow(600, 1000, { subnet_name: "second" }),
    identityRow(1000, 3200, { subnet_name: "second" }),
    // Only fields the timeline does not serve: no entry either way.
    identityRow(3400, 3600, { subnet_contact: "only" }),
    identityRow(4100, null, { subnet_name: "third" }),
  ],
  times: { 10: T + 10, 500: T + 500, 4000: T + 4000 },
};

const BLANK = {
  observed_at: null,
  predates_capture: false,
  cause: null,
  owner_coldkey: null,
  owner_hotkey: null,
  previous_owner_coldkey: null,
  previous_owner_hotkey: null,
  token_symbol: null,
  previous_token_symbol: null,
  changes: [],
};

describe("timelineEntries", () => {
  test("every registration, its end and each change, oldest first", () => {
    assert.deepEqual(timelineEntries(READ), [
      {
        ...BLANK,
        kind: "registered",
        block_number: 10,
        observed_at: iso(10),
        block_exact: true,
        registered_at_block: 10,
        owner_coldkey: "A",
        token_symbol: "α",
      },
      {
        ...BLANK,
        kind: "identity_changed",
        block_number: 20,
        block_exact: true,
        registered_at_block: 10,
        changes: [{ field: "subnet_name", from: null, to: "first" }],
      },
      {
        ...BLANK,
        kind: "owner_changed",
        block_number: 300,
        block_exact: true,
        registered_at_block: 10,
        cause: "unmatched",
        owner_coldkey: "B",
        previous_owner_coldkey: "A",
      },
      {
        ...BLANK,
        kind: "identity_changed",
        block_number: 300,
        block_exact: true,
        registered_at_block: 10,
        changes: [{ field: "description", from: null, to: "d" }],
      },
      {
        ...BLANK,
        kind: "identity_changed",
        block_number: 450,
        block_exact: true,
        registered_at_block: 10,
        changes: [
          { field: "subnet_name", from: "first", to: null },
          { field: "description", from: "d", to: null },
        ],
      },
      // Pruned by the next registration, at its block.
      {
        ...BLANK,
        kind: "deregistered",
        block_number: 500,
        observed_at: iso(500),
        block_exact: true,
        registered_at_block: 10,
        owner_coldkey: "B",
      },
      {
        ...BLANK,
        kind: "registered",
        block_number: 500,
        observed_at: iso(500),
        block_exact: true,
        registered_at_block: 500,
        owner_coldkey: "C",
        owner_hotkey: "H1",
        token_symbol: "β",
      },
      {
        ...BLANK,
        kind: "owner_changed",
        block_number: 500,
        observed_at: iso(500),
        block_exact: true,
        registered_at_block: 500,
        cause: "registration",
        owner_coldkey: "C",
        owner_hotkey: "H1",
        previous_owner_coldkey: "B",
      },
      {
        ...BLANK,
        kind: "token_changed",
        block_number: 500,
        observed_at: iso(500),
        block_exact: true,
        registered_at_block: 500,
        cause: "registration",
        token_symbol: "β",
        previous_token_symbol: "α",
      },
      {
        ...BLANK,
        kind: "identity_changed",
        block_number: 600,
        block_exact: true,
        registered_at_block: 500,
        changes: [{ field: "subnet_name", from: null, to: "second" }],
      },
      // After the floor a block is the pass that first saw the change.
      {
        ...BLANK,
        kind: "owner_changed",
        block_number: 2000,
        block_exact: false,
        registered_at_block: 500,
        cause: "unmatched",
        owner_coldkey: "C",
        owner_hotkey: "H2",
        previous_owner_coldkey: "C",
        previous_owner_hotkey: "H1",
      },
      {
        ...BLANK,
        kind: "token_changed",
        block_number: 2000,
        block_exact: false,
        registered_at_block: 500,
        cause: "unmatched",
        token_symbol: "γ",
        previous_token_symbol: "β",
      },
      {
        ...BLANK,
        kind: "deregistered",
        block_number: 3000,
        block_exact: false,
        registered_at_block: 500,
        owner_coldkey: "C",
        owner_hotkey: "H2",
      },
      // Removed while the netuid was not registered.
      {
        ...BLANK,
        kind: "identity_changed",
        block_number: 3200,
        block_exact: false,
        registered_at_block: null,
        changes: [{ field: "subnet_name", from: "second", to: null }],
      },
      {
        ...BLANK,
        kind: "registered",
        block_number: 4000,
        observed_at: iso(4000),
        block_exact: true,
        registered_at_block: 4000,
        owner_coldkey: "D",
        owner_hotkey: "H3",
      },
      {
        ...BLANK,
        kind: "owner_changed",
        block_number: 4000,
        observed_at: iso(4000),
        block_exact: true,
        registered_at_block: 4000,
        cause: "registration",
        owner_coldkey: "D",
        owner_hotkey: "H3",
        previous_owner_coldkey: "C",
        previous_owner_hotkey: "H2",
      },
      {
        ...BLANK,
        kind: "identity_changed",
        block_number: 4100,
        block_exact: false,
        registered_at_block: 4000,
        changes: [{ field: "subnet_name", from: null, to: "third" }],
      },
    ]);
  });

  test("without a walk the record starts at the lanes' first row", () => {
    const read: SubnetTimelineRead = {
      ...READ,
      walk: null,
      subnets: [
        subnetRow(1000, 1500, 500, "A", "H", "α"),
        subnetRow(1500, null, 500, "B", "H", "α"),
      ],
      identities: [],
      times: {},
    };
    assert.equal(completeFrom(read), 1000);
    assert.deepEqual(
      timelineEntries(read).map((entry) => [
        entry.kind,
        entry.block_number,
        entry.block_exact,
        entry.predates_capture,
      ]),
      [
        // Registered before the lanes first saw it.
        ["registered", 500, true, true],
        ["owner_changed", 1500, false, false],
      ],
    );
  });

  test("an identity alone starts the record, and nothing at all is no start", () => {
    const identityOnly: SubnetTimelineRead = {
      ...READ,
      walk: null,
      subnets: [],
      identities: [identityRow(50, null, { subnet_name: "x" })],
    };
    assert.equal(completeFrom(identityOnly), 50);
    assert.equal(timelineEntries(identityOnly)[0]!.registered_at_block, null);
    assert.equal(completeFrom({ ...identityOnly, identities: [] }), null);
  });
});

describe("buildSubnetTimeline", () => {
  test("no read is the decline: a null count and nothing listed", () => {
    const body = buildSubnetTimeline(null, 7);
    assert.deepEqual(body, {
      schema_version: 1,
      netuid: 7,
      observed_block: null,
      captured_at: null,
      complete_from: null,
      exact_from: null,
      walked: null,
      entry_count: null,
      entries: [],
    });
    assert.equal(SubnetTimelineArtifactSchema.safeParse(body).success, true);
  });

  test("a read is the schema's, with the walk's completeness", () => {
    const body = buildSubnetTimeline(READ, 7);
    assert.equal(body.entry_count, 17);
    assert.equal(body.complete_from, 0);
    assert.equal(body.exact_from, 400);
    assert.equal(body.walked, true);
    assert.equal(body.captured_at, iso(5000));
    assert.equal(SubnetTimelineArtifactSchema.safeParse(body).success, true);
    const unwalked = buildSubnetTimeline({ ...READ, walk: null }, 7);
    assert.equal(unwalked.walked, false);
    assert.equal(unwalked.exact_from, null);
  });

  test("the list is capped and the count is not", () => {
    const many: SubnetTimelineRead = {
      ...READ,
      walk: null,
      identities: [],
      subnets: Array.from({ length: TIMELINE_ENTRY_CAP + 5 }, (_, n) =>
        subnetRow(n + 1, n + 2, n + 1, `K${n}`, null, null),
      ),
    };
    const body = buildSubnetTimeline(many, 7);
    assert.ok((body.entry_count as number) > TIMELINE_ENTRY_CAP);
    assert.equal((body.entries as Row[]).length, TIMELINE_ENTRY_CAP);
  });
});

describe("loadSubnetTimeline", () => {
  const env = (store: SubnetStateStore | unknown) => ({
    SUBNET_STATE_STORE: store,
  });

  test("a bound store answers; an absent, older or failing one declines", async () => {
    assert.equal(await loadSubnetTimeline({}, 7), null);
    assert.equal(await loadSubnetTimeline(env(subnetStateStub()), 7), null);
    assert.equal(
      await loadSubnetTimeline(
        env(subnetStateStub({ timeline: async () => null })),
        7,
      ),
      null,
    );
    assert.deepEqual(
      await loadSubnetTimeline(
        env(subnetStateStub({ timeline: async () => READ })),
        7,
      ),
      READ,
    );
    assert.equal(
      await loadSubnetTimeline(
        env(
          subnetStateStub({
            timeline: async () => {
              throw new Error("pg down");
            },
          }),
        ),
        7,
      ),
      null,
    );
    // A misshapen store declines here rather than failing the request.
    assert.equal(await loadSubnetTimeline(env({}), 7), null);
  });
});

describe("the state store's read (PGlite)", () => {
  let db: PGlite;
  const run =
    (runner: PGlite | { query: PGlite["query"] }) =>
    async <T>(text: string, values: unknown[] = []) =>
      (await runner.query(toPositionalPlaceholders(text), values)).rows as T[];
  const k = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
  const ss58 = (n: number) =>
    encodeAccountId32(Uint8Array.from(Buffer.from(k(n).slice(2), "hex")));
  const HASH = `0x${"ab".repeat(32)}`;
  const read = (block: number) => ({
    block_number: block,
    block_hash: HASH,
    block_time: T,
    chunk: { index: 0, count: 1 },
  });
  const whole = { from: null, to: null };
  const subnet = (netuid: number, registered: number, owner: number) => ({
    netuid,
    registered_at_block: registered,
    owner_hotkey: k(owner),
    owner_coldkey: k(owner + 100),
    token_name: null,
    token_symbol: "α",
  });
  const identity = (netuid: number, name: string) => ({
    netuid,
    subnet_name: name,
    github_repo: null,
    subnet_contact: null,
    subnet_url: null,
    discord: null,
    description: null,
    logo_url: null,
    additional: null,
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
      withRegistrations({ query: async <T>() => [] as T[] }, [[1, 500]]),
    ).write(StateSyncSchema.parse(body));
  const store = () =>
    createPgSubnetStateStore(
      { query: run(db) },
      { query: async <T>() => [] as T[] },
    );

  beforeEach(async () => {
    db = new PGlite();
    for (const name of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0070_state_subnets_and_stake.sql",
      "0073_state_chain_census.sql",
      "0089_state_param_scopes.sql",
      "0128_state_subnet_history.sql",
      "0145_state_history.sql",
      "0148_state_registration_rewrites.sql",
    ])
      await db.exec(
        readFileSync(
          new URL(`../migrations/postgres/${name}`, import.meta.url),
          "utf8",
        ),
      );
    await db.exec("SET search_path TO state");
  });

  test("before the subnets family is observed the read declines", async () => {
    assert.equal(await store().timeline!(1), null);
  });

  test("the walk's rows and the forward rows, with the walk's record and its block times", async () => {
    await write({
      family: "subnets",
      ...read(1000),
      range: whole,
      rows: [subnet(1, 500, 6)],
    });
    await write({
      family: "subnet-identities",
      ...read(1000),
      range: whole,
      rows: [identity(1, "second team")],
    });
    // Before a walk lands the netuid has no walk record.
    assert.equal((await store().timeline!(1))?.walk, null);
    await write({
      family: "subnet-history",
      ...read(2500),
      range: whole,
      complete_from: 0,
      exact_from: null,
      subnets: [
        {
          ...subnet(1, 10, 5),
          owner_hotkey: null,
          valid_from: 10,
          valid_to: 500,
        },
        { ...subnet(1, 500, 6), valid_from: 500, valid_to: null },
      ],
      identities: [
        { ...identity(1, "first team"), valid_from: 20, valid_to: 500 },
      ],
      block_times: [
        { block_number: 10, block_time: T + 10 },
        { block_number: 500, block_time: T + 500 },
      ],
    });
    const timeline = await store().timeline!(1);
    assert.deepEqual(timeline?.walk, {
      complete_from: 0,
      exact_from: null,
      subnets_floor: 1000,
      identities_floor: 1000,
    });
    assert.deepEqual(timeline?.subnets, [
      {
        valid_from: 10,
        valid_to: 500,
        registered_at_block: 10,
        owner_coldkey: ss58(105),
        owner_hotkey: null,
        token_symbol: "α",
      },
      {
        valid_from: 500,
        valid_to: 1000,
        registered_at_block: 500,
        owner_coldkey: ss58(106),
        owner_hotkey: ss58(6),
        token_symbol: "α",
      },
      {
        valid_from: 1000,
        valid_to: null,
        registered_at_block: 500,
        owner_coldkey: ss58(106),
        owner_hotkey: ss58(6),
        token_symbol: "α",
      },
    ]);
    assert.deepEqual(
      timeline?.identities.map((row) => [
        row.valid_from,
        row.valid_to,
        row.fields.subnet_name,
        row.fields.github_repo,
      ]),
      [
        [20, 500, "first team", null],
        [1000, null, "second team", null],
      ],
    );
    assert.deepEqual(timeline?.times, { 10: T + 10, 500: T + 500 });
    // The owner a re-registration installed, at its registration.
    const body = buildSubnetTimeline(timeline!, 1);
    assert.deepEqual(
      (body.entries as Row[])
        .filter((entry) => entry.kind === "owner_changed")
        .map((entry) => [entry.block_number, entry.cause, entry.owner_coldkey]),
      [[500, "registration", ss58(106)]],
    );
  });
});

describe("the REST handler, router and MCP mirror", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  const bound = () => ({
    SUBNET_STATE_STORE: subnetStateStub({ timeline: async () => READ }),
  });

  test("no bound store is the schema-stable decline", async () => {
    const res = await handleSubnetTimeline(
      new Request("https://api.metagraph.sh/api/v1/subnets/7/timeline"),
      {} as unknown as Env,
      7,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as Row;
    assert.equal((body.data as Row).entry_count, null);
    assert.equal(
      (body.meta as Row).artifact_path,
      "/metagraph/subnets/7/timeline.json",
    );
  });

  test("the router dispatches the path to a bound store", async () => {
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/subnets/7/timeline"),
      bound() as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 200);
    const data = ((await res.json()) as Row).data as Row;
    assert.equal(data.entry_count, 17);
    assert.equal(data.complete_from, 0);
  });

  test("a spent data budget is a 429 before any read", async () => {
    let reads = 0;
    const env = {
      SUBNET_STATE_STORE: subnetStateStub({
        timeline: async () => {
          reads += 1;
          return READ;
        },
      }),
      DATA_RATE_LIMITER: {
        limit() {
          return Promise.resolve({ success: false });
        },
      },
    } as unknown as Env;
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/subnets/7/timeline"),
      env,
      ctx,
    );
    assert.equal(res.status, 429);
    assert.equal(reads, 0);
  });

  test("testnet has no variant (the subnet state has no network column)", async () => {
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/testnet/subnets/7/timeline"),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 404);
  });

  test("rejects a query parameter: the route takes none", async () => {
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/subnets/7/timeline?limit=5"),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 400);
  });

  test("get_subnet_timeline answers the same reading", async () => {
    const res = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_subnet_timeline", arguments: { netuid: 7 } },
        }),
      }),
      { ...createLocalArtifactEnv(), ...bound() } as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    const body = (await res.json()) as Row;
    const data = (body.result as Row).structuredContent as Row;
    assert.equal(data.entry_count, 17);
    assert.equal((data.entries as Row[])[0]!.kind, "registered");
  });
});
