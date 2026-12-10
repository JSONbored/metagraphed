// Compare the public stake and balance history answers with archive storage
// at the block each answer names.
//   STAKE_PARITY_RPC_URL=<archive RPC> node scripts/check-stake-parity.ts
import { chainRpc } from "../src/chain-rpc.ts";
import { checkStakeParity } from "./lib/stake-parity.ts";

const rpcUrl = process.env.STAKE_PARITY_RPC_URL;
if (!rpcUrl) throw new Error("STAKE_PARITY_RPC_URL is required");
const apiBase = process.env.STAKE_PARITY_API ?? "https://api.metagraph.sh";
const result = await checkStakeParity({
  netuid: Number(process.env.STAKE_PARITY_NETUID ?? 1),
  rpc: (method, params) =>
    chainRpc(rpcUrl, method, params, { timeoutMs: 30_000 }),
  api: async (path) => {
    const response = await fetch(new URL(path, apiBase), {
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok)
      throw new Error(`${path} returned HTTP ${response.status}`);
    const envelope = (await response.json()) as {
      ok?: boolean;
      data?: unknown;
    };
    if (envelope?.ok !== true) throw new Error(`${path} declined the sample`);
    return envelope.data;
  },
});

console.log(
  JSON.stringify({ ...result, mismatches: result.mismatches.length }),
);
for (const mismatch of result.mismatches)
  console.error(`ALERT: ${mismatch} differs from archive storage`);
if (result.mismatches.length > 0) process.exitCode = 1;
