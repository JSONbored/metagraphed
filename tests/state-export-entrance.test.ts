import assert from "node:assert/strict";
import { test } from "vitest";
import { handleD1StateExport } from "../src/d1-state-export.ts";
import dataWorker from "../workers/data-api.ts";
import apiWorker from "../workers/api.ts";
import { apiEnv, dataApiEnv } from "./helpers/worker-env.ts";

const payload = { table: "account_balances", kind: "schema" };
const native = {
  export: async (body: unknown) => Response.json({ native: body }),
};
const env = () => ({
  STATE_EXPORT_SECRET: "secret",
  NATIVE_STATE_EXPORT: native,
});
const req = (body: unknown, method = "POST", token = "secret") =>
  new Request("https://example.com/api/v1/internal/state-export", {
    method,
    headers: { "x-state-export-token": token },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  });

test("the entrance is provisioned, authenticated and POST-only before any export runs", async () => {
  const calls: unknown[] = [];
  const counted = {
    STATE_EXPORT_SECRET: "secret",
    NATIVE_STATE_EXPORT: {
      export: async (body: unknown) => {
        calls.push(body);
        return Response.json({});
      },
    },
  };
  for (const [request, overrides, status] of [
    [req(payload), { STATE_EXPORT_SECRET: undefined }, 503],
    [req(payload, "POST", "bad"), {}, 401],
    [req(payload, "GET"), {}, 405],
  ] as const)
    assert.equal(
      (await handleD1StateExport(request, { ...counted, ...overrides })).status,
      status,
    );
  assert.deepEqual(calls, []);
});

test("without a native export a valid request answers 503, with no D1 source to fall back on, and a malformed one 400", async () => {
  const response = await handleD1StateExport(req(payload), {
    STATE_EXPORT_SECRET: "secret",
    D1_STATE: {
      prepare() {
        throw new Error("the retired D1 export must not be read");
      },
    },
  } as never);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: "state export requires the native store",
  });
  for (const body of [null, [], { table: "api_keys", kind: "schema" }])
    assert.equal(
      (
        await handleD1StateExport(req(body), {
          STATE_EXPORT_SECRET: "secret",
        })
      ).status,
      400,
      JSON.stringify(body),
    );
});

test("main and data Workers expose only the protected internal export route", async () => {
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      void p.catch(() => {});
    },
  } as ExecutionContext;
  const data = () => Object.assign(dataApiEnv({}), env());
  const direct = await dataWorker.fetch(req(payload), data(), ctx);
  assert.equal(direct.status, 200, await direct.clone().text());
  assert.deepEqual(await direct.json(), { native: payload });
  const response = await apiWorker.fetch(
    req(payload),
    apiEnv({
      DATA_API: {
        fetch: (request: Request) => dataWorker.fetch(request, data(), ctx),
      },
    }),
    ctx,
  );
  assert.equal(response.status, 200, await response.clone().text());
  const absent = await apiWorker.fetch(req(payload), apiEnv({}), ctx);
  assert.equal(absent.status, 503);
  const bad = await apiWorker.fetch(
    req(payload),
    apiEnv({
      DATA_API: {
        async fetch() {
          throw new Error("unreadable");
        },
      },
    }),
    ctx,
  );
  assert.equal(bad.status, 503);
});
