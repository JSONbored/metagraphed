import { loadSweepRecord, type SweepStoreDb } from "./attribution-sweep.ts";
import { ENTITY_LABELS_ARTIFACT } from "./entity-labels.ts";
import { readStore } from "./read-store.ts";
import { ATTRIBUTION_SWEEP_TABLES } from "./read-store-tables.ts";
import { ATTRIBUTION_WINDOW_DAYS } from "./route-limits.ts";
import type { StorageReadResult } from "../workers/storage.ts";
import {
  SUBNET_WALLETS_FIELD_SOURCES,
  subnetWalletRows,
} from "./wallets-load.ts";

type Row = Record<string, unknown>;

/**
 * A subnet's declared wallets, for REST, GraphQL and MCP alike. Each caller
 * supplies its own economics row and artifact reader, so a request's cache is
 * still used.
 */
export async function answerSubnetWallets(
  env: Env,
  netuid: number,
  economics: Promise<Row | null>,
  readArtifact: (env: Env, path: string) => Promise<StorageReadResult>,
) {
  const [row, artifact, attributionSearch] = await Promise.all([
    economics,
    readArtifact(env, ENTITY_LABELS_ARTIFACT),
    // #10489-#10509: whether anyone has looked, and when. An empty wallet
    // list on its own is equally consistent with nobody having searched, and
    // a caller reporting "this subnet has no treasury" off the back of one
    // would be stating a finding nobody made.
    loadSweepRecord(
      readStore(env, ATTRIBUTION_SWEEP_TABLES) as SweepStoreDb | undefined,
      netuid,
    ),
  ]);
  const entities = artifact.ok ? (artifact.data as Row).entities : null;
  const wallets = subnetWalletRows(
    netuid,
    row,
    Array.isArray(entities) ? (entities as Row[]) : null,
    null,
  );
  return {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    netuid,
    window_days: ATTRIBUTION_WINDOW_DAYS,
    wallet_count: wallets.length,
    wallets,
    attribution_search: attributionSearch,
    field_sources: SUBNET_WALLETS_FIELD_SOURCES,
  };
}
