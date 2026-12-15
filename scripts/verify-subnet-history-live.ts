import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { mcpRpc } from "./mcp-catalog.ts";
import { prepareMcpProbe } from "./mcp-probe-request.ts";

const origin = "https://api.metagraph.sh";
const endpoint = `${origin}/mcp`;
const phase = process.argv[2];
assert(phase === "sampled" || phase === "exact");
const exactFrom = phase === "exact" ? 0 : null;
const context = "Verify the MET-8019 subnet history and basket replay in production";

async function rest(path: string) {
  const request = () => fetch(`${origin}/api/v1${path}`, {
    signal: AbortSignal.timeout(15000),
  });
  let response = await request();
  if (response.status === 429) {
    const retrySeconds = Number(response.headers.get("retry-after"));
    await delay((retrySeconds > 0 ? Math.min(retrySeconds, 60) : 30) * 1000);
    response = await request();
  }
  assert(response.ok, `${path} returned HTTP ${response.status}`);
  const { data } = await response.json();
  assert(data, `${path} returned no data`);
  return data;
}

async function mcp(name: string, args: Record<string, number | string>) {
  await delay(1650);
  const response = await mcpRpc(endpoint, "mcp-conformance", "tools/call", {
    name: "invoke_read_tool",
    arguments: { name, context, arguments: args },
  });
  assert(!response.error, `${name}: ${response.error?.message}`);
  assert(!response.result?.isError, `${name}: ${response.result?.content?.[0]?.text}`);
  const data = response.result?.structuredContent;
  assert(data, `${name} returned no structured content`);
  return data;
}

await prepareMcpProbe(endpoint);

const witnesses = exactFrom === 0 ? [7, 18, 72, 137, 138, 139] : [7, 18, 72, 137];
const netuids: number[] = exactFrom === 0
  ? (await rest("/subnets")).subnets.map((subnet: { netuid: number }) => subnet.netuid)
  : witnesses;
assert(witnesses.every((netuid) => netuids.includes(netuid)));
assert.equal(new Set(netuids).size, netuids.length);
for (const netuid of netuids) {
  await delay(1650);
  const api = await rest(`/subnets/${netuid}/timeline`);
  const coverage = { walked: true, complete_from: 0, exact_from: exactFrom };
  for (const [field, expected] of Object.entries(coverage)) {
    assert.equal(api[field], expected, `SN${netuid} REST ${field}`);
  }
  if (!witnesses.includes(netuid)) continue;
  const tool = await mcp("get_subnet_timeline", { netuid });
  for (const [field, expected] of Object.entries(coverage)) {
    assert.equal(tool[field], expected, `SN${netuid} MCP ${field}`);
  }
  assert.deepEqual(tool.entries, api.entries, `SN${netuid} timeline entries`);
  if (netuid === 139) {
    for (const height of [9728335,9728373]) {
      assert(api.entries.some((e: any) => e.block_number === height && e.block_exact));
    }
  }
  console.log(JSON.stringify({ netuid, ...coverage, entries: tool.entries.length }));
}
console.log(JSON.stringify({ rest_timelines_verified: netuids.length, authenticated_timelines_verified: witnesses.length }));

const lifecycle = await mcp("query_graphql", {
  query: "{ subnet_lifecycle(netuid: 7, limit: 100) { entries { event block_number } } }",
});
const registrations = lifecycle.data?.subnet_lifecycle?.entries
  ?.filter((row: { event: string }) => row.event === "registered")
  .map((row: { block_number: number }) => row.block_number);
assert([1470064, 2627691, 9568319].every((block) => registrations?.includes(block)));
console.log(JSON.stringify({ netuid: 7, authenticated_graphql_registrations: registrations }));

const pair = await rest("/chain/baskets/returns?block_start=9637500&block_end=9637800");
assert.equal(pair.benchmark.start_block, "9637500");
assert.equal(pair.benchmark.end_block, "9637800");
assert.equal(pair.benchmark.status, "served");
assert(pair.fund_count > 0);
for (const block of [9637500, 9637800]) {
  const tool = await mcp("get_basket_returns", { window: "1d", block_end: block });
  assert.equal(tool.benchmark.end_block, String(block));
  console.log(JSON.stringify({ block, mcp_end_block: tool.benchmark.end_block, fund_count: tool.fund_count }));
}
console.log(JSON.stringify({ basket_pair: [9637500, 9637800], funds: pair.fund_count, ranked_returns: pair.ranked_count }));
