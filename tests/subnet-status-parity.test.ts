import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, test } from "vitest";
import { loadSubnetStatus } from "../src/subnet-status-read.ts";
import { handleSubnetHyperparams } from "../workers/request-handlers/entities.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { MCP_TOOLS } from "../src/mcp-server.ts";
import { buildSubnetHyperparams } from "../src/subnet-hyperparams.ts";
import {
  createProducerStore,
  type ProducerStore,
} from "../src/producer-store.ts";

const pg = new PGlite({
  parsers: {
    // The production pool's INT8 parser (src/pg-sql.ts).
    20: (value: string) => {
      const asNumber = Number(value);
      return Number.isSafeInteger(asNumber) ? asNumber : value;
    },
  },
});
const createStore = (): ProducerStore =>
  createProducerStore("postgresql://example/db", {
    clientFactory: () => ({
      connect: async () => {},
      end: async () => {},
      query: async (text, values = []) => {
        const result = await pg.query(text, values);
        return { rows: result.rows, rowCount: result.affectedRows ?? 0 };
      },
    }),
  });
const at = 1_790_000_000_000;
beforeAll(async () => {
  await pg.exec(
    readFileSync(
      new URL(
        "../migrations/postgres/0012_economic_history.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  await pg.exec("SET search_path TO app");
});
afterAll(() => pg.close());
function env(extra: Record<string, unknown> = {}) {
  return {
    // The native application's read binding, over the PostgreSQL table:
    // the invalidation predicate is chosen by this selection.
    NATIVE_READ_STORE: {
      tables: ["subnet_lifecycle"],
      store: createStore(),
    },
    METAGRAPH_SUBNET_HYPERPARAMS_SOURCE: "data-api",
    DATA_API: {
      fetch: async () => Response.json(buildSubnetHyperparams(null, 19)),
    },
    ...extra,
  } as unknown as Env;
}
async function cards(e: Env) {
  const response = await handleSubnetHyperparams(
    new Request("https://api.metagraph.sh/api/v1/subnets/19/hyperparameters"),
    e,
    19,
  );
  const rest = ((await response.json()) as { data: Record<string, unknown> })
    .data;
  const mcp = (await MCP_TOOLS.find(
    (t) => t.name === "get_subnet_hyperparams",
  )!.handler({ netuid: 19 }, { env: e } as never)) as Record<string, unknown>;
  const result = await handleGraphQLRequest(
    new Request("https://api.metagraph.sh/api/v1/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query: "{ subnet_hyperparameters(netuid:19) { netuid subnet_status } }",
      }),
    }),
    e,
  );
  const gql = (await result.json()) as {
    errors?: unknown;
    data: { subnet_hyperparameters: Record<string, unknown> };
  };
  assert.equal(gql.errors, undefined);
  assert.equal(rest.subnet_status, mcp.subnet_status);
  assert.equal(
    rest.subnet_status,
    gql.data.subnet_hyperparameters.subnet_status,
  );
  return rest.subnet_status;
}
test("REST, GraphQL and MCP share the latest valid lifecycle status", async () => {
  assert.equal(await cards(env()), null);
  await pg.query(
    "INSERT INTO subnet_lifecycle (id,netuid,event,block_number,observed_at,predates_capture) VALUES (1,19,'registered',NULL,$1,true)",
    [at + 100],
  );
  assert.equal(await cards(env()), "live");
  await pg.query(
    "INSERT INTO subnet_lifecycle (id,netuid,event,block_number,observed_at,predates_capture) VALUES (2,19,'deregistered',99,$1,false)",
    [at + 200],
  );
  assert.equal(await cards(env()), "deregistered");
  await pg.query("UPDATE subnet_lifecycle SET _invalidated_at=$1 WHERE id=2", [
    at + 300,
  ]);
  assert.equal(await cards(env()), "live");
});
test("missing or failed lifecycle ownership remains explicitly unknown on every surface", async () => {
  assert.equal(await cards(env({ NATIVE_READ_STORE: undefined })), null);
  assert.equal(
    await cards(
      env({ NATIVE_READ_STORE: { tables: [], store: createStore() } }),
    ),
    null,
  );
  assert.equal(await loadSubnetStatus(null, 19), null);
});
