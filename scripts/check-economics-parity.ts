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

const { summary, reasons } = await checkEconomicsParity({
  rpc: (method, params) =>
    chainRpc(rpcUrl, method, params, { timeoutMs: 30_000 }),
  api: async (path) => {
    const response = await fetch(`${apiBase}${path}`);
    if (!response.ok) return null;
    const body = (await response.json()) as { data?: Record<string, unknown> };
    return body.data ?? null;
  },
  sample: Number(process.env.ECONOMICS_PARITY_SAMPLE ?? 5),
});
console.log(JSON.stringify({ ...summary, mismatches: reasons.length }));
for (const reason of reasons) console.error(`ALERT: ${reason}`);
if (reasons.length > 0) process.exit(1);
