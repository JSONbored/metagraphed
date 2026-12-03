import assert from "node:assert/strict";
import { test } from "vitest";
import type { AppKv } from "../src/app-kv.ts";
import { withRegistryPublications } from "../src/pg-registry-publications.ts";

const digest = "a".repeat(64);

function fixture(row: Record<string, unknown> | null, consume = true) {
  const calls: { text: string; values?: unknown[] }[] = [];
  const delegated: unknown[][] = [];
  const control = {
    async get(...args: unknown[]) {
      delegated.push(["get", ...args]);
      return "control value";
    },
    async put(...args: unknown[]) {
      delegated.push(["put", ...args]);
    },
    async delete(...args: unknown[]) {
      delegated.push(["delete", ...args]);
    },
    async list(...args: unknown[]) {
      delegated.push(["list", ...args]);
      return { keys: [], list_complete: true };
    },
    ...(consume
      ? {
          async consume(...args: unknown[]) {
            delegated.push(["consume", ...args]);
            return null;
          },
        }
      : {}),
  } as unknown as AppKv;
  const registry = {
    async first<Row>(text: string, values?: unknown[]) {
      calls.push({ text, values });
      return row as Row | null;
    },
  };
  return {
    kv: withRegistryPublications(control, registry),
    calls,
    delegated,
  };
}

test("every key outside the three published forms, and every write, is the control namespace's", async () => {
  const { kv, calls, delegated } = fixture(null);
  assert.equal(
    await kv.get("webhooks:sub:x", { type: "text" }),
    "control value",
  );
  // Near misses of the forms are not theirs.
  for (const key of [
    "metagraph:latest2",
    `registry:v1:object:${"A".repeat(64)}`,
    `registry:v1:object:${"a".repeat(63)}`,
    `registry:v1:blob:${digest}`,
  ])
    await kv.get(key);
  await kv.put(`registry:v1:object:${digest}`, "x");
  await kv.delete("metagraph:latest");
  await kv.list({ prefix: "registry:v1:" });
  await kv.consume!("pending");
  assert.deepEqual(calls, []);
  assert.deepEqual(
    delegated.map((call) => call.slice(0, 2)),
    [
      ["get", "webhooks:sub:x"],
      ["get", "metagraph:latest2"],
      ["get", `registry:v1:object:${"A".repeat(64)}`],
      ["get", `registry:v1:object:${"a".repeat(63)}`],
      ["get", `registry:v1:blob:${digest}`],
      ["put", `registry:v1:object:${digest}`],
      ["delete", "metagraph:latest"],
      ["list", { prefix: "registry:v1:" }],
      ["consume", "pending"],
    ],
  );
});

test("the pointer reads from its typed table in every representation", async () => {
  const pointer = { registry_manifest_sha256: digest };
  const { kv, calls, delegated } = fixture({
    pointer: JSON.stringify(pointer),
  });
  assert.deepEqual(await kv.get("metagraph:latest", { type: "json" }), pointer);
  assert.equal(await kv.get("metagraph:latest"), JSON.stringify(pointer));
  const buffer = await kv.get("metagraph:latest", "arrayBuffer");
  assert.equal(new TextDecoder().decode(buffer!), JSON.stringify(pointer));
  const stream = await kv.get("metagraph:latest", "stream");
  assert.equal(await new Response(stream).text(), JSON.stringify(pointer));
  assert.equal(calls.length, 4);
  assert.match(calls[0]!.text, /FROM registry\.publication_pointer/);
  assert.deepEqual(delegated, []);
});

test("an addressed object or manifest reads its own table by its digest", async () => {
  const body = new TextEncoder().encode("artifact bytes");
  const { kv, calls } = fixture({ body, size: body.byteLength });
  const bytes = await kv.get(`registry:v1:object:${digest}`, {
    type: "arrayBuffer",
  });
  assert.equal(new TextDecoder().decode(bytes!), "artifact bytes");
  assert.equal(bytes!.byteLength, body.byteLength);
  await kv.get(`registry:v1:manifest:${digest}`, "text");
  assert.match(calls[0]!.text, /FROM registry\.publication_objects WHERE/);
  assert.match(calls[1]!.text, /FROM registry\.publication_manifests WHERE/);
  assert.deepEqual(calls[0]!.values, [25 * 1024 * 1024, digest]);
});

test("an absent publication is null and an oversized one is refused", async () => {
  assert.equal(
    await fixture(null).kv.get(`registry:v1:object:${digest}`, "arrayBuffer"),
    null,
  );
  assert.equal(await fixture(null).kv.get("metagraph:latest", "json"), null);
  await assert.rejects(
    fixture({ body: null, size: 26 * 1024 * 1024 }).kv.get(
      `registry:v1:object:${digest}`,
      "arrayBuffer",
    ),
    /exceeds its budget/,
  );
  assert.throws(
    () =>
      fixture(null).kv.get("metagraph:latest", "bytes" as unknown as "text"),
    /Unsupported KV representation/,
  );
});

test("a control namespace without consume gains none", () => {
  assert.equal(fixture(null, false).kv.consume, undefined);
  assert.equal(typeof fixture(null).kv.consume, "function");
});
