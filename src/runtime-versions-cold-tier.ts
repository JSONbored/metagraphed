// Runtime transitions and the current version: from the chain core's blocks
// where the native application binds them (src/chain-core-runtime.ts), else
// from verified block indexes. Missing coverage declines instead of reviving an
// archive-wide SQL scan.
import type { HistoryReadEnv } from "./history-readers.ts";
import { buildRuntimeVersionHistory } from "./runtime-versions.ts";
import { loadChainCoreRuntimeHistory } from "./chain-core-runtime.ts";
import { loadIndexedRuntimeHistory } from "./indexed-runtime-history.ts";

export async function loadRuntimeVersionHistoryColdTier(
  env: HistoryReadEnv | null | undefined,
): Promise<ReturnType<typeof buildRuntimeVersionHistory> | null> {
  return (
    (await loadChainCoreRuntimeHistory(env)) ??
    (await loadIndexedRuntimeHistory(env)) ??
    null
  );
}
