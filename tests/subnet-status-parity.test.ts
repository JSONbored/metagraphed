import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, test } from "vitest";
import { loadSubnetStatus } from "../src/subnet-status-read.ts";
import { handleSubnetHyperparams } from "../workers/request-handlers/entities.ts";
import { MCP_TOOLS } from "../src/mcp-server.ts";
import { buildSubnetHyperparams } from "../src/subnet-hyperparams.ts";
import { pgliteRuntime } from "./helpers/pglite-runtime.ts";

const pg = new PGlite({
  parsers: {
    // The production pool's INT8 parser (src/pg-sql.ts).
    20: (value: string) => {
      const asNumber = Number(value);
      return Number.isSafeInteger(asNumber) ? asNumber : value;
    },
  },
});
const createStore = () => pgliteRuntime(pg).store;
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
