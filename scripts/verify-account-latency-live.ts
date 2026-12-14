import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { mcpRpc } from "./mcp-catalog.ts";
import { prepareMcpProbe } from "./mcp-probe-request.ts";

const origin = "https://api.metagraph.sh";
const signedAccount = "5GU1uKZK54pXyH6orC9duovejm5TMoAmTH2wNUJQ2gZDxzEa";
const paths = [
  "/api/v1/accounts",
  `/api/v1/accounts/${signedAccount}/extrinsics`,
  "/api/v1/sudo",
];
const samples = new Map(paths.map((path) => [path, [] as number[]]));

for (let cycle = 0; cycle < 20; cycle += 1) {
  for (const [path, durations] of samples) {
    const started = performance.now();
    const response = await fetch(origin + path, { signal: AbortSignal.timeout(15000) });
    const body = await response.text();
    durations.push(Math.round(performance.now() - started));
    assert(response.ok, `${path} returned HTTP ${response.status}`);
    assert(JSON.parse(body).data != null, `${path} returned no data`);
    await delay(1650);
  }
}

const overBudget: string[] = [];
for (const [path, durations] of samples) {
  const sorted = durations.toSorted((left, right) => left - right);
  const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
  console.log(JSON.stringify({ path, samples_ms: durations, p95_ms: p95, budget_ms: 1000 }));
  if (p95 >= 1000) overBudget.push(path);
}
assert.deepEqual(overBudget, [], "Routes above the MET-7754 one-second p95 objective");

const blockEnd = 9695241;
const limit = 5;
const rest = await fetch(`${origin}/api/v1/sudo?block_end=${blockEnd}&limit=${limit}`, {
  signal: AbortSignal.timeout(15000),
});
assert(rest.ok, `Sudo REST returned HTTP ${rest.status}`);
const { data: sudo } = await rest.json();
const fields = [
  "block_number", "extrinsic_index", "extrinsic_hash", "signer", "call_module",
  "call_function", "success", "fee_tao", "tip_tao",
];
const graphql = await fetch(`${origin}/api/v1/graphql`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  signal: AbortSignal.timeout(15000),
  body: JSON.stringify({
    query: `{ sudo(block_end: ${blockEnd}, limit: ${limit}) { total next_cursor items { ${fields.join(" ")} } } }`,
  }),
});
assert(graphql.ok, `Sudo GraphQL returned HTTP ${graphql.status}`);
const gql = await graphql.json();
assert(!gql.errors, JSON.stringify(gql.errors));
const endpoint = `${origin}/mcp`;
await prepareMcpProbe(endpoint);
const mcp = await mcpRpc(endpoint, "mcp-conformance", "tools/call", {
  name: "invoke_read_tool",
  arguments: {
    name: "get_sudo",
    context: "Verify the finalized root call feed after its read-path change",
    arguments: { limit, block_end: blockEnd },
  },
});
assert(!mcp.error && !mcp.result?.isError, "Sudo MCP read failed");
assert.deepEqual(mcp.result.structuredContent, sudo);
assert.equal(sudo.extrinsic_count, limit);
assert.equal(sudo.extrinsics[0].block_number, blockEnd);
assert(sudo.extrinsics.every((row: Record<string, unknown>) =>
  typeof row.extrinsic_hash === "string" && typeof row.fee_tao === "number" && typeof row.tip_tao === "number",
));
assert.deepEqual(gql.data.sudo, {
  total: sudo.extrinsic_count,
  next_cursor: sudo.next_cursor,
  items: sudo.extrinsics.map((row: Record<string, unknown>) => Object.fromEntries(
    fields.map((field) => [field, row[field]]),
  )),
});
console.log(JSON.stringify({ sudo_surfaces_match: true, block_end: blockEnd, rows: limit }));
