import { chainRpc, chainRpcBatch } from "./chain-rpc.ts";
import { chainBlockHash, chainHeaderNumber } from "./chain-rpc-read.ts";
import { withEmissionFailover } from "./emission-rpc.ts";
import { finneyRuntimeVersions } from "./finney-runtime.ts";
import { recordLaneVerdict, type LaneHealthDb } from "./lane-health.ts";

export async function runFinneyRuntimeWatchdog(
  db: LaneHealthDb | undefined,
  urls: readonly string[],
  fetchImpl: typeof fetch = fetch,
) {
  if (!db?.insert) throw new Error("Runtime verdict store unavailable");
  const options = { timeoutMs: 5_000, fetchImpl };
  const observe = async (url: string) => {
    const method = "chain_getFinalizedHead";
    const head = await chainRpc(url, method, [], options);
    const hash = chainBlockHash(head, method);
    const [header, runtime] = await chainRpcBatch(
      url,
      [
        { method: "chain_getHeader", params: [hash] },
        { method: "state_getRuntimeVersion", params: [hash] },
      ],
      options,
    );
    if (!header.ok || !runtime.ok) throw new Error("Missing runtime evidence");
    const block = chainHeaderNumber(header.result);
    const pair = finneyRuntimeVersions(runtime.result);
    // A changed pair is a complete observation. Switching endpoints here
    // could hide an activation behind a lagging node.
    const detail = `Finalized Finney ${block} (${hash}) spec ${pair.specVersion}, transaction ${pair.transactionVersion}`;
    return pair.reviewed
      ? { verdict: "ok" as const, detail }
      : { verdict: "stale" as const, detail: `${detail}. Review required.` };
  };
  const result = await withEmissionFailover(
    { urls },
    observe,
    "Finney runtime",
  ).catch(() => ({
    verdict: "unknown" as const,
    detail: "Finalized Finney runtime unavailable",
  }));
  const recorded = await recordLaneVerdict(
    db,
    {
      lane: "finney-runtime",
      checked_at: Date.now(),
      age_ms: null,
      ...result,
    },
    { confirm: true },
  );
  if (!recorded) throw new Error("Runtime verdict was not acknowledged");
  return result;
}
