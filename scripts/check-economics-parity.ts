// Hold the sampled economics answers against chain storage at the block each
// one names (src/economics-parity-check.ts).
//
//     ECONOMICS_PARITY_RPC_URL=<archive node> node scripts/check-economics-parity.ts
//
// The node must hold state at the answers' blocks: the head's recent past for
// the live samples, an archive for history. ECONOMICS_PARITY_API names the API
// (the public one by default) and ECONOMICS_PARITY_SAMPLE how many subnets and
// spend totals to sample (5). Prints a summary line; each mismatch is an ALERT
// line and a non-zero exit.
//
// ECONOMICS_PARITY_RECORD=<path.json.gz> records the run instead of only
// judging it: every rpc exchange and API answer, the summary and the
// mismatches, gzipped, with the subnets and totals picked first-first so a
// replay picks the same ones. tests/economics-parity-fixture.test.ts replays
// tests/fixtures/economics-parity/finney.json.gz, a run recorded this way, so
// CI holds the capture's readers against real chain bytes with no network.

import { writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { chainRpc } from "../src/chain-rpc.ts";
import { checkEconomicsParity } from "../src/economics-parity-check.ts";

const rpcUrl = process.env.ECONOMICS_PARITY_RPC_URL;
if (!rpcUrl) {
  console.error(
    "ECONOMICS_PARITY_RPC_URL is required: a node holding state at the answers' blocks.",
  );
  process.exit(1);
}
const apiBase = process.env.ECONOMICS_PARITY_API ?? "https://api.metagraph.sh";
const recordTo = process.env.ECONOMICS_PARITY_RECORD;
const rpcCalls: Record<string, unknown> = {};
const answers: Record<string, unknown> = {};
const sample = Number(process.env.ECONOMICS_PARITY_SAMPLE ?? 5);

const { summary, reasons } = await checkEconomicsParity({
  rpc: async (method, params) => {
    const result = await chainRpc(rpcUrl, method, params, {
      timeoutMs: 30_000,
    });
    rpcCalls[JSON.stringify([method, params])] = result;
    return result;
  },
  api: async (path) => {
    const response = await fetch(`${apiBase}${path}`);
    const body = response.ok
      ? ((await response.json()) as { data?: Record<string, unknown> })
      : {};
    answers[path] = body.data ?? null;
    return body.data ?? null;
  },
  sample,
  ...(recordTo ? { random: () => 0 } : {}),
});
console.log(JSON.stringify({ ...summary, mismatches: reasons.length }));
for (const reason of reasons) console.error(`ALERT: ${reason}`);
if (recordTo)
  writeFileSync(
    recordTo,
    gzipSync(
      JSON.stringify({ sample, summary, reasons, rpc: rpcCalls, api: answers }),
      { level: 9 },
    ),
  );
if (reasons.length > 0) process.exit(1);
