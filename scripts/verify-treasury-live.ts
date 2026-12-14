import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { mcpRpc } from "./mcp-catalog.ts";
import { prepareMcpProbe } from "./mcp-probe-request.ts";

const origin = "https://api.metagraph.sh";
const endpoint = `${origin}/mcp`;
const website = "https://metagraph.sh";
const selection = `
  netuid repos_read reviewed_count pending_review_count
  declared_share observed_share declared_matches_observed
  readings {
    review_state found declared_share applies_to treasury_address
    evidence { source_url read_at_sha evidence_path observed_at first_seen }
    weight_policy { recipient_uid fallback_share unallocated_weight_returns_to_treasury policy_path fallback_path }
    miner_payouts { recipient_uid recipient_alpha_raw total_miner_alpha_raw share epochs { block_number block_hash event_index } }
  }
`;

async function fetchPage(url: string, init?: RequestInit) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000), ...init });
  assert(response.ok, `${url} returned HTTP ${response.status}`);
  return response;
}

function commonFields({ field_sources, schema_version, ...data }: Record<string, unknown>) {
  return data;
}

await prepareMcpProbe(endpoint);

for (const netuid of [66, 7]) {
  const rest = await (await fetchPage(`${origin}/api/v1/subnets/${netuid}/treasury`)).json();
  const gql = await (await fetchPage(`${origin}/api/v1/graphql`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: `{ subnet_treasury(netuid: ${netuid}) { ${selection} } }` }),
  })).json();
  assert(!gql.errors, JSON.stringify(gql.errors));
  await delay(1650);
  const mcp = await mcpRpc(endpoint, "mcp-conformance", "tools/call", {
    name: "invoke_read_tool",
    arguments: {
      name: "get_subnet_treasury",
      context: "Verify the reviewed SN66 pilot and the unread SN7 control in production",
      arguments: { netuid },
    },
  });
  assert(!mcp.error && !mcp.result?.isError, `SN${netuid} MCP read failed`);
  assert.deepEqual(rest.data, mcp.result.structuredContent);
  assert.deepEqual(commonFields(rest.data), gql.data.subnet_treasury);
  assert.equal(rest.data.declared_matches_observed, null);
  assert.equal(rest.data.declared_share, null);
  assert.equal(rest.data.observed_share, null);
  if (netuid === 66) {
    assert.equal(rest.data.reviewed_count, 1);
    const [reading] = rest.data.readings;
    assert.equal(reading.review_state, "reviewed");
    assert.equal(reading.applies_to, "validator-weight");
    assert.equal(reading.declared_share, 0.8);
    assert.equal(reading.evidence.read_at_sha, "122006919778163895802615208441b9333bbdd9");
    assert.equal(reading.weight_policy.recipient_uid, 121);
    assert.equal(reading.weight_policy.fallback_share, 1);
    assert.equal(reading.weight_policy.unallocated_weight_returns_to_treasury, true);
    const payouts = reading.miner_payouts;
    assert.equal(payouts.recipient_uid, 121);
    assert.equal(payouts.share, 1);
    assert.equal(payouts.recipient_alpha_raw, payouts.total_miner_alpha_raw);
    assert(BigInt(payouts.total_miner_alpha_raw) > 0n);
    const blocks = payouts.epochs.map((epoch: { block_number: number }) => epoch.block_number);
    assert.deepEqual(blocks, [9713921, 9714281, 9714641, 9715001, 9715361, 9715721, 9716081]);
    console.log(JSON.stringify({ netuid, reviewed: 1, surfaces_match: true, source_weight: 0.8, miner_payout_share: 1, epoch_blocks: blocks, agreement: null }));
  } else {
    assert.equal(rest.data.repos_read, 0);
    assert.equal(rest.data.reviewed_count, 0);
    assert.deepEqual(rest.data.readings, []);
    console.log(JSON.stringify({ netuid, reviewed: 0, surfaces_match: true, agreement: null }));
  }
}

const page = await (await fetchPage(`${website}/subnets/66`)).text();
assert.match(page, /Treasury policy and payouts/);
const assets = [...new Set([...page.matchAll(/\/assets\/subnets\._netuid-[A-Za-z0-9_-]+\.js/g)].map((match) => match[0]))];
assert(assets.length > 0);
const bundle = (await Promise.all(assets.map(async (asset) => (await fetchPage(website + asset)).text()))).join("\n");
assert.match(bundle, /Declared validator weight/);
assert.match(bundle, /Observed miner incentive payouts/);
assert.match(bundle, /Reviewed policy and miner payout evidence is unavailable/);
console.log(JSON.stringify({ website: `${website}/subnets/66`, disclosure_present: true, separate_labels_present: true }));
