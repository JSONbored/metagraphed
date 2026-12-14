import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { mcpRpc } from "./mcp-catalog.ts";
import { prepareMcpProbe } from "./mcp-probe-request.ts";

const origin = "https://api.metagraph.sh";
const endpoint = origin + "/mcp";
const ss58 = "5F4tQyWrhfGVcNhoqeiNsR6KjD4wMZ2kfhLj4oHYuyHbZAc3";
const block_end = 9_695_241;
const live = process.argv[2] === "transfer-pages";
const digest = createHash("sha256");
if (live) await prepareMcpProbe(endpoint);
type Args = Record<string, string | number>;
type Row = Record<string, string | number | null>;

async function readJson(url: string, query?: string) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(30000),
    ...(query ? {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    } : {}),
  });
  assert.ok(res.ok, `HTTP ${res.status}`);
  assert.equal(res.headers.get("x-metagraph-degraded"), null);
  const body = await res.json();
  assert.ok(!body.errors, JSON.stringify(body.errors));
  assert.ok(body.data);
  return body.data;
}

async function compare(label: string, inputs: Args) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(inputs)) params.set(k, String(v));
  const url = `${origin}/api/v1/accounts/${ss58}/transfers`;
  const args = { ss58, ...inputs };
  const start = performance.now();
  const rest = await readJson(params.size ? url + "?" + params : url);
  const restMs = Math.round(performance.now() - start);
  const rows: Row[] = rest.transfers;
  assert.equal(rest.ss58, ss58);
  assert.ok(rows.length > 0);
  assert.equal(rest.transfer_count, rows.length);
  const seen = new Set(rows.map((row) => [row.block_number, row.event_index].join("-")));
  assert.equal(seen.size, rows.length);
  for (const row of rows) {
    if (inputs.direction) assert.equal(row.direction, inputs.direction);
    if (inputs.block_end) assert.ok(Number(row.block_number) <= Number(inputs.block_end));
    if (inputs.block_start) assert.ok(Number(row.block_number) >= Number(inputs.block_start));
  }
  if (inputs.block_end) {
    const keys = [...Object.keys(rest), ...Object.keys(rows[0]!)].sort();
    digest.update(JSON.stringify(rest, keys));
  }
  const timings = [restMs];
  if (live) {
    await delay(1650);
    const fields = Object.entries(args).map(([k, v]) => k + ": " + JSON.stringify(v));
    const startedGql = performance.now();
    const gql = await readJson(origin + "/api/v1/graphql", `{
      account_transfers(${fields.join(", ")}) {
        schema_version ss58 transfer_count limit offset next_cursor
        transfers { block_number event_index from to amount_tao direction observed_at }
      }
    }`);
    timings.push(Math.round(performance.now() - startedGql));
    assert.deepEqual(gql.account_transfers, rest);
    await delay(1650);
    const startedMcp = performance.now();
    const reply = await mcpRpc(endpoint, "mcp-conformance", "tools/call", {
      name: "invoke_read_tool",
      arguments: {
        name: "get_account_transfers",
        context: "Verify complete ordered transfer pages and cursor parity",
        arguments: args,
      },
    });
    timings.push(Math.round(performance.now() - startedMcp));
    assert.ok(!reply.error && !reply.result?.isError);
    assert.deepEqual(reply.result.structuredContent, rest);
  }
  console.log(JSON.stringify({ label, count: rows.length, rest_graphql_mcp_ms: timings }));
  await delay(1650);
  return { rows, cursor: rest.next_cursor, timings };
}

const outgoing = { direction: "sent", block_end };
const sent = await compare("sent", outgoing);
assert.equal(sent.rows.length, 57);
assert.equal(sent.rows[0]!.block_number, 8_810_877);
assert.equal(sent.rows.at(-1)!.block_number, 258_604);
const first = await compare("first", { ...outgoing, limit: 30 });
assert.ok(first.cursor);
const next = await compare("cursor", { ...outgoing, limit: 30, cursor: first.cursor });
const offset = await compare("offset", { ...outgoing, limit: 30, offset: 30 });
assert.deepEqual(next.rows, offset.rows);
assert.deepEqual([...first.rows, ...next.rows], sent.rows);
await compare("received", { block_end, direction: "received", limit: 50 });
await compare("inclusive", { block_start: 258_604, block_end: 8_810_877, limit: 100 });
console.log(JSON.stringify({ block_end, frozen_pages_sha256: digest.digest("hex") }));

if (live) {
  const draws = [];
  for (let i = 0; i < 3; i += 1) draws.push((await compare("default", {})).timings);
  const median = [0, 1, 2].map((i) => draws.map((row) => row[i]).sort((a, b) => a - b)[1]);
  console.log(JSON.stringify({ default_median_rest_graphql_mcp_ms: median, budget_ms: 5000 }));
  assert.ok(median.every((ms) => ms < 5000));
}
