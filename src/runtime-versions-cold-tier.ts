// Runtime transitions and the current version, from the chain core's blocks
// (src/chain-core-runtime.ts), which hold every block from genesis (ADR 0033).
// No core, or a read that fails, declines instead of reviving an archive-wide
// scan.
import type { HistoryReadEnv } from "./history-readers.ts";
import { buildRuntimeVersionHistory } from "./runtime-versions.ts";
import { loadChainCoreRuntimeHistory } from "./chain-core-runtime.ts";

export async function loadRuntimeVersionHistoryColdTier(
  env: HistoryReadEnv | null | undefined,
): Promise<ReturnType<typeof buildRuntimeVersionHistory> | null> {
  return loadChainCoreRuntimeHistory(env);
}
