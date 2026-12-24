// The published registry against the chain (src/registry-currency.ts): the
// comparison itself, then the same answer from REST, GraphQL and MCP.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  RegistryStateSchema,
  SubnetRegistryStateSchema,
} from "../schemas-src/registry-state.ts";
import { SubnetDetailArtifactSchema } from "../schemas-src/routes/subnet-detail.ts";
import { SubnetOverviewArtifactSchema } from "../schemas-src/routes/subnet-overview.ts";
import { SubnetIndexEntrySchema } from "../schemas-src/routes/subnets.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { withRegistryState } from "../src/registry-currency.ts";
import type { SubnetRegistryRead } from "../src/subnet-state-store.ts";
import { handleRequest } from "../workers/api.ts";
import { readArtifact } from "../workers/storage.ts";
import { subnetStateStub } from "./helpers/subnet-state-stub.ts";
import type { Row } from "./row-type.ts";

const LIST = "/metagraph/subnets.json";
const T = Date.UTC(2026, 11, 22);

const built = (netuid: number, registered: number, over: Row = {}): Row => ({
  netuid,
  block: 1000,
  registered_at_block: registered,
  name: `Built ${netuid}`,
  slug: `built-${netuid}`,
  status: "active",
  website_url: "https://example.com",
  ...over,
});

const chainRead = (over: Partial<SubnetRegistryRead> = {}) => ({
  observed_block: 1500,
  observed_ms: T,
  identities_block: 1500,
  subnets: [
    { netuid: 0, registered_at_block: 0, token_symbol: "τ" },
    { netuid: 1, registered_at_block: 10, token_symbol: "α" },
    { netuid: 2, registered_at_block: 20, token_symbol: "β" },
    { netuid: 7, registered_at_block: 1200, token_symbol: "η" },
    { netuid: 142, registered_at_block: 1400, token_symbol: null },
  ],
  identities: [
    { netuid: 1, since_block: 900, name: "One" },
    { netuid: 2, since_block: 1100, name: "Renamed" },
    // Declared under the registration before this one.
    { netuid: 7, since_block: 700, name: "Previous team" },
    { netuid: 142, since_block: 1450, name: "Newborn" },
  ],
  ...over,
});

const LISTED = {
  generated_at: "2026-12-19T21:39:10.996Z",
  subnets: [
    built(0, 0),
    built(1, 10),
    built(2, 20),
    built(7, 70),
    built(9, 90),
  ],
};

const envOf = (registry?: () => Promise<SubnetRegistryRead | null>) => ({
  SUBNET_STATE_STORE: subnetStateStub(registry ? { registry } : {}),
});

const ok = (data: unknown) => ({
  ok: true as const,
  data,
  source: "r2" as const,
  storage_tier: "r2",
});
const missing = {
  ok: false as const,
  status: 404,
  code: "artifact_not_found",
  message: "gone",
};

async function serve(
  path: string,
  result: ReturnType<typeof ok> | typeof missing,
  env: unknown = envOf(async () => chainRead()),
  list: ReturnType<typeof ok> | typeof missing = ok(LISTED),
) {
  const answer: Row = {
    ...(await withRegistryState(env, path, result, async () => list)),
  };
  return answer as { ok: boolean; data: Row } & Row;
}

describe("the subnet list", () => {
  test("names what changed since the build and serves births from chain facts", async () => {
    const { data } = await serve(LIST, ok(LISTED));
    assert.deepEqual(data.registry_state, {
      status: "stale",
      built_at_block: 1000,
      checked_at_block: 1500,
      checked_at: new Date(T).toISOString(),
      pending: [142],
      replaced: [7],
      identity_changed: [2],
      removed: [9],
    });
    RegistryStateSchema.parse(data.registry_state);
    const rows = new Map<number, Row>(
      (data.subnets as Row[]).map((row) => [row.netuid as number, row]),
    );
    assert.deepEqual([...rows.keys()], [0, 1, 2, 7, 9, 142]);
    assert.equal(rows.get(1)!.registry_status, "current");
    assert.equal(rows.get(2)!.name, "Built 2");
    assert.equal(rows.get(2)!.registry_status, "identity-changed");
    assert.equal(rows.get(9)!.status, "inactive");
    // Nothing of the previous registration, its identity included.
    assert.deepEqual(rows.get(7), {
      block: 1500,
      coverage_level: "native-only",
      curation_level: "native",
      name: "Subnet 7",
      native_name: null,
      netuid: 7,
      registered_at_block: 1200,
      slug: "sn-7",
      status: "active",
      subnet_type: "application",
      surface_count: 0,
      symbol: "η",
      registry_status: "replaced",
    });
    assert.equal(rows.get(142)!.name, "Newborn");
    assert.equal(rows.get(142)!.registry_status, "pending");
    for (const id of [7, 142]) SubnetIndexEntrySchema.parse(rows.get(id));
    // The artifact other requests share is not written to.
    assert.equal("registry_status" in LISTED.subnets[1]!, false);
  });

  test("an unchanged network is current, and a listed departure is not news", async () => {
    const same = {
      subnets: [built(1, 10), built(8, 80, { status: "inactive" })],
    };
    const { data } = await serve(
      LIST,
      ok(same),
      envOf(async () =>
        chainRead({
          subnets: [{ netuid: 1, registered_at_block: 10, token_symbol: "α" }],
          identities: [],
        }),
      ),
    );
    assert.equal((data.registry_state as Row).status, "current");
    assert.deepEqual((data.registry_state as Row).removed, []);
  });

  test("a row that names no block is as old as the rest of the build", async () => {
    const rows = [built(1, 10, { block: undefined }), built(2, 20)];
    const { data } = await serve(LIST, ok({ subnets: rows }));
    assert.equal((data.registry_state as Row).built_at_block, 1000);
    assert.deepEqual(
      (data.subnets as Row[]).slice(0, 3).map((row) => row.registry_status),
      ["pending", "current", "identity-changed"],
    );
  });

  test("an older, failed or absent chain read is unknown and claims no birth", async () => {
    const older = await serve(
      LIST,
      ok(LISTED),
      envOf(async () => chainRead({ observed_block: 999 })),
    );
    assert.equal((older.data.registry_state as Row).status, "unknown");
    assert.equal((older.data.subnets as Row[]).length, 5);
    for (const registry of [
      async () => null,
      async () => {
        throw new Error("unavailable");
      },
    ]) {
      const env = envOf(registry);
      for (let i = 0; i < 2; i += 1) {
        const { data } = await serve(LIST, ok(LISTED), env);
        const state = data.registry_state as Row;
        assert.equal(state.status, "unknown");
        assert.equal(state.checked_at_block, null);
        assert.equal(state.checked_at, null);
      }
    }
    const empty = await serve(LIST, ok({}));
    assert.equal((empty.data.registry_state as Row).built_at_block, null);
  });

  test("without a store, for another path or a failed read nothing is added", async () => {
    for (const env of [{}, envOf()])
      assert.deepEqual(await serve(LIST, ok(LISTED), env), ok(LISTED));
    const other = "/metagraph/coverage.json";
    assert.deepEqual(await serve(other, ok({ a: 1 })), ok({ a: 1 }));
    assert.deepEqual(await serve(LIST, missing), missing);
    const broken = { ...missing, code: "r2_timeout" };
    assert.deepEqual(
      await serve("/metagraph/subnets/142.json", broken),
      broken,
    );
  });

  test("one chain read serves the requests that follow it", async () => {
    let reads = 0;
    const env = envOf(async () => {
      reads += 1;
      return chainRead();
    });
    await serve(LIST, ok(LISTED), env);
    await serve(LIST, ok(LISTED), env);
    assert.equal(reads, 1);
  });
});

describe("one subnet's documents", () => {
  test("a birth has a detail and an overview before any build", async () => {
    const detail = await serve("/metagraph/subnets/142.json", missing);
    assert.equal(detail.ok, true);
    assert.equal(detail.source, "chain-state");
    const parsed = SubnetDetailArtifactSchema.parse(detail.data);
    assert.equal(parsed.subnet.name, "Newborn");
    assert.deepEqual(parsed.surfaces, []);
    assert.deepEqual(parsed.registry_state, {
      status: "pending",
      registered_at_block: 1400,
      identity_changed_at_block: null,
      built_at_block: null,
      checked_at_block: 1500,
      checked_at: new Date(T).toISOString(),
    });
    const overview = await serve("/metagraph/overview/142.json", missing);
    const card = SubnetOverviewArtifactSchema.parse(overview.data);
    assert.equal(card.profile, null);
    assert.deepEqual(card.counts, { surfaces: 0, endpoints: 0, candidates: 0 });
    // A netuid the chain does not hold is still not found.
    assert.deepEqual(
      await serve("/metagraph/subnets/300.json", missing),
      missing,
    );
  });

  test("a renamed subnet keeps its record and says where the name changed", async () => {
    const { data } = await serve(
      "/metagraph/subnets/2.json",
      ok({ subnet: built(2, 20), surfaces: [] }),
    );
    assert.equal((data.subnet as Row).name, "Built 2");
    const state = SubnetRegistryStateSchema.parse(data.registry_state);
    assert.equal(state.status, "identity-changed");
    assert.equal(state.identity_changed_at_block, 1100);
    assert.equal(state.built_at_block, 1000);
    const card = await serve("/metagraph/overview/2.json", ok({ name: "x" }));
    assert.equal((card.data.registry_state as Row).status, "identity-changed");
  });

  test("a replaced registration's documents are not served as the new one's", async () => {
    const { data } = await serve(
      "/metagraph/subnets/7.json",
      ok({ subnet: built(7, 70), surfaces: [{ id: "old" }] }),
    );
    assert.deepEqual(data.surfaces, []);
    assert.equal((data.registry_state as Row).status, "replaced");
    assert.equal((data.registry_state as Row).registered_at_block, 1200);
    for (const kind of ["profiles", "surfaces", "agent-catalog"]) {
      const answer = await serve(
        `/metagraph/${kind}/7.json`,
        ok({ old: true }),
      );
      assert.equal(answer.ok, false);
      assert.equal(answer.status, 404);
      assert.match(String(answer.message), /registered again at block 1200/);
      const kept = await serve(`/metagraph/${kind}/1.json`, ok({ old: true }));
      assert.deepEqual(kept, ok({ old: true }));
    }
    // Without the list the build's registration is not known.
    assert.deepEqual(
      await serve(
        "/metagraph/profiles/7.json",
        ok({ a: 1 }),
        undefined,
        missing,
      ),
      ok({ a: 1 }),
    );
    const bare = await serve("/metagraph/subnets/1.json", ok({}));
    assert.equal((bare.data.registry_state as Row).status, "unknown");
  });

  test("a failed chain read keeps the record and says its age is unknown", async () => {
    const { data } = await serve(
      "/metagraph/subnets/1.json",
      ok({ subnet: built(1, 10), surfaces: [{ id: "kept" }] }),
      envOf(async () => null),
    );
    assert.deepEqual(data.surfaces, [{ id: "kept" }]);
    assert.deepEqual(SubnetRegistryStateSchema.parse(data.registry_state), {
      status: "unknown",
      registered_at_block: 10,
      identity_changed_at_block: null,
      built_at_block: 1000,
      checked_at_block: null,
      checked_at: null,
    });
  });
});

test("REST, GraphQL and MCP name the same birth", async () => {
  const local = createLocalArtifactEnv();
  const base = local as unknown as Env;
  const rest = async (path: string, env: Env) => {
    const response = await handleRequest(
      new Request(`https://api.metagraph.sh${path}`),
      env,
      {} as ExecutionContext,
    );
    return { status: response.status, body: (await response.json()) as Row };
  };
  const listed = ((await rest("/api/v1/subnets", base)).body.data as Row)
    .subnets as Row[];
  const head = Math.max(...listed.map((row) => Number(row.block ?? 0))) + 100;
  const env = {
    ...local,
    ...envOf(async () => ({
      observed_block: head,
      observed_ms: T,
      identities_block: head,
      subnets: [
        ...listed
          .filter((row) => row.status === "active")
          .map((row) => ({
            netuid: Number(row.netuid),
            registered_at_block: Number(row.registered_at_block),
            token_symbol: null,
          })),
        { netuid: 9999, registered_at_block: head - 5, token_symbol: null },
      ],
      identities: [],
    })),
  } as unknown as Env;

  const list = await rest("/api/v1/subnets", env);
  const state = (list.body.data as Row).registry_state as Row;
  assert.deepEqual(state.pending, [9999]);
  const detail = await rest("/api/v1/subnets/9999", env);
  assert.equal(detail.status, 200);
  const detailState = (detail.body.data as Row).registry_state as Row;
  assert.equal(detailState.status, "pending");
  assert.equal((await rest("/api/v1/subnets/9998", env)).status, 404);
  // The registry's standing survives a section projection.
  const section = await rest("/api/v1/subnets/9999?sections=subnet", env);
  assert.deepEqual((section.body.data as Row).registry_state, detailState);

  const graph = await handleGraphQLRequest(
    new Request("https://api.metagraph.sh/api/v1/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query: `{ subnets(netuid: 9999) {
          registry_state { status pending checked_at_block }
          items { netuid registered_at_block registry_status }
        } }`,
      }),
    }),
    env,
  );
  const graphBody = (await graph.json()) as Row;
  assert.equal(graphBody.errors, undefined);
  assert.deepEqual((graphBody.data as Row).subnets, {
    registry_state: {
      status: state.status,
      pending: [9999],
      checked_at_block: head,
    },
    items: [
      {
        netuid: 9999,
        registered_at_block: head - 5,
        registry_status: "pending",
      },
    ],
  });

  const call = async (name: string, args: Row) => {
    const response = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
      // As production runs it: a reply its published schema refuses is an error.
      { ...env, METAGRAPH_VALIDATE_RESPONSES: "true" } as never,
      { readArtifact, waitUntil() {} } as never,
    );
    const body = (await response.json()) as { result: Row };
    return body.result.structuredContent as Row;
  };
  const listedByTool = await call("list_subnets", { q: "sn-9999" });
  assert.deepEqual(listedByTool.registry_state, state);
  assert.deepEqual(
    (listedByTool.subnets as Row[]).map((row) => row.registry_status),
    ["pending"],
  );
  assert.deepEqual(
    (await call("get_subnet_detail", { netuid: 9999 })).registry_state,
    detailState,
  );
  assert.equal(
    ((await call("get_subnet", { netuid: 9999 })).registry_state as Row).status,
    "pending",
  );

  // A built overview names no block of its own: both read it off the list.
  const known = listed.find(
    (row) =>
      row.status === "active" &&
      Number.isInteger(row.block) &&
      Number.isInteger(row.registered_at_block),
  )!;
  const overview = await rest(`/api/v1/subnets/${known.netuid}/overview`, env);
  assert.equal(overview.status, 200);
  const overviewState = (overview.body.data as Row).registry_state as Row;
  assert.equal(overviewState.status, "current");
  assert.equal(overviewState.built_at_block, known.block);
  assert.deepEqual(
    (await call("get_subnet", { netuid: known.netuid })).registry_state,
    overviewState,
  );
});

test("one GraphQL document reads the built list once for all its subnets", async () => {
  const reads: string[] = [];
  const env = {
    ...envOf(async () => chainRead()),
    METAGRAPH_R2_LATEST_PREFIX: "latest/",
    METAGRAPH_ARCHIVE: {
      async get(key: string) {
        reads.push(key);
        const body = key.endsWith("/subnets.json")
          ? LISTED
          : { schema_version: 1, name: key };
        return { json: async () => body, text: async () => "" };
      },
    },
  } as unknown as Env;
  const response = await handleGraphQLRequest(
    new Request("https://api.metagraph.sh/api/v1/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query: `{
          a: subnet_overview(netuid: 0)
          b: subnet_overview(netuid: 1)
          c: subnet_overview(netuid: 2)
        }`,
      }),
    }),
    env,
  );
  const body = (await response.json()) as Row;
  assert.equal(body.errors, undefined);
  const data = body.data as Record<string, Row>;
  assert.deepEqual(
    ["a", "b", "c"].map((alias) => (data[alias]!.registry_state as Row).status),
    ["current", "current", "identity-changed"],
  );
  assert.equal(reads.filter((key) => key.endsWith("/subnets.json")).length, 1);
  assert.equal(reads.filter((key) => key.includes("/overview/")).length, 3);
});
