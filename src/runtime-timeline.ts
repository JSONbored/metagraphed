// The upgrade timeline a reader sees: each transition with its reviewed notes
// and how much it changed, and one version in full.
//
// Three sources, joined by spec version and block: the chain core's own
// transitions (src/chain-core-runtime.ts), the reviewed notes
// (src/runtime-notes.ts), and the comparisons and releases migration 0149
// stores. The transitions are the answer; the other two only add to it, so a
// failed read of the store leaves a version "pending", never missing.

import type {
  RuntimeVersionArtifact,
  RuntimeVersionDetail,
} from "../schemas-src/routes/runtime-versions.ts";
import type { GithubRelease } from "../schemas-src/shared.ts";
import { chainViewsStore } from "./chain-core-read.ts";
import type { HistoryReadEnv } from "./history-readers.ts";
import {
  RUNTIME_CHANGES_SQL,
  RUNTIME_RELEASES_SQL,
  STORED_RUNTIMES_SQL,
  UPGRADE_BLOCKS_SQL,
  type StoredRuntime,
} from "./chain-core-runtime-metadata.ts";
import { runtimeNotes } from "./runtime-notes.ts";
import { loadRuntimeVersionHistoryColdTier } from "./runtime-versions-cold-tier.ts";
import {
  buildRuntimeVersionHistory,
  type RuntimeTransition,
  type RuntimeVersionHistory,
} from "./runtime-versions.ts";

const NETWORK = "finney";

/** A chain.runtime_releases row; `published_at` is epoch milliseconds. */
interface SeenRelease {
  tag: string;
  spec_version: number;
  name: string | null;
  url: string;
  published_at: number | string;
  prerelease: boolean;
}

/** What the store adds to the timeline. */
export interface RuntimeStoreRows {
  stored: readonly StoredRuntime[];
  releases: readonly SeenRelease[];
}

async function storeRows(env: unknown): Promise<RuntimeStoreRows> {
  const store = chainViewsStore(env);
  if (!store) return { stored: [], releases: [] };
  const [stored, releases] = await Promise.all([
    store.query<StoredRuntime>(STORED_RUNTIMES_SQL, [NETWORK]).catch(() => []),
    store.query<SeenRelease>(RUNTIME_RELEASES_SQL).catch(() => []),
  ]);
  return { stored, releases };
}

/** The releases of one spec version. A reviewed version's were each checked
 * against the source at their tag (one tag names 372 and holds 371), so only a
 * version nobody has reviewed yet takes the release watcher's word for it. */
function releasesFor(
  specVersion: number,
  seen: readonly SeenRelease[],
): GithubRelease[] {
  return (
    runtimeNotes(specVersion)?.releases ??
    seen
      .filter((release) => release.spec_version === specVersion)
      .map(({ tag, name, url, published_at, prerelease }) => ({
        tag,
        name,
        published_at: new Date(Number(published_at)).toISOString(),
        url,
        prerelease,
      }))
  );
}

function notesStatus(
  specVersion: number,
): RuntimeVersionDetail["notes_status"] {
  const entry = runtimeNotes(specVersion);
  if (!entry) return "pending";
  if (entry.points.length > 0) return "reviewed";
  return entry.releases.length > 0 ? "not_described" : "not_found";
}

/** The stored comparison of `transitions[index]`, only when it was made with
 * the version the timeline puts immediately before it. */
function comparisonOf(
  transitions: readonly RuntimeTransition[],
  index: number,
  stored: readonly StoredRuntime[],
) {
  const { block_number, spec_version } = transitions[index];
  const row =
    stored.find(
      (r) => r.block_number === block_number && r.spec_version === spec_version,
    ) ?? null;
  if (index === 0) return { row, status: "first" as const, summary: null };
  const compared = row?.compared_block === transitions[index - 1].block_number;
  return compared && row.summary
    ? { row, status: "compared" as const, summary: row.summary }
    : { row, status: "pending" as const, summary: null };
}

/** Add to each transition what the timeline shows for it. */
export function describeTransitions(
  transitions: readonly RuntimeTransition[],
  { stored, releases }: RuntimeStoreRows,
) {
  return transitions.map((transition, index) => {
    const next = transitions[index + 1];
    const { spec_version } = transition;
    const { status, summary } = comparisonOf(transitions, index, stored);
    return {
      ...transition,
      ended_block: next?.block_number ?? null,
      ended_at: next?.observed_at ?? null,
      headline: runtimeNotes(spec_version)?.points[0]?.text ?? null,
      release_tag: releasesFor(spec_version, releases).at(-1)?.tag ?? null,
      notes_status: notesStatus(spec_version),
      comparison_status: status,
      change_counts: summary?.counts ?? null,
      changed_pallets: summary?.pallets ?? null,
    };
  });
}

export type RuntimeTimeline = Omit<RuntimeVersionHistory, "transitions"> & {
  transitions: ReturnType<typeof describeTransitions>;
};

/** GET /api/v1/runtime's timeline, without the live radar beside it. */
export async function loadRuntimeTimeline(
  env: HistoryReadEnv | null | undefined,
): Promise<RuntimeTimeline> {
  const history =
    (await loadRuntimeVersionHistoryColdTier(env)) ??
    buildRuntimeVersionHistory([]);
  if (history.transitions.length === 0) return { ...history, transitions: [] };
  return {
    ...history,
    transitions: describeTransitions(history.transitions, await storeRows(env)),
  };
}

/** GET /api/v1/runtime/{spec_version}. */
export async function loadRuntimeVersion(
  env: HistoryReadEnv | null | undefined,
  specVersion: number,
): Promise<RuntimeVersionArtifact> {
  const none = { schema_version: 1, spec_version: specVersion, version: null };
  const history = await loadRuntimeVersionHistoryColdTier(env);
  const transitions = history?.transitions ?? [];
  const index = transitions.findIndex((t) => t.spec_version === specVersion);
  const store = chainViewsStore(env);
  if (index < 0 || !store) return none;
  const transition = transitions[index];
  const { block_number } = transition;
  const [{ stored, releases }, identity, changed] = await Promise.all([
    storeRows(env),
    store
      .query<{ block_hash: string }>(UPGRADE_BLOCKS_SQL, [
        NETWORK,
        String(block_number),
      ])
      .catch(() => []),
    store
      .query<{
        changes: RuntimeVersionDetail["comparison"]["changes"];
      }>(RUNTIME_CHANGES_SQL, [NETWORK, block_number])
      .catch(() => []),
  ]);
  const { row, status, summary } = comparisonOf(transitions, index, stored);
  const next = transitions[index + 1];
  const previous = transitions[index - 1];
  const entry = runtimeNotes(specVersion);
  return {
    ...none,
    version: {
      ...transition,
      block_hash: identity[0]?.block_hash ?? null,
      ended_block: next?.block_number ?? null,
      ended_at: next?.observed_at ?? null,
      active_blocks: next ? next.block_number - block_number : null,
      is_current: !next,
      previous_spec_version: previous?.spec_version ?? null,
      next_spec_version: next?.spec_version ?? null,
      notes_status: notesStatus(specVersion),
      notes: entry?.points ?? [],
      releases: releasesFor(specVersion, releases),
      commit: entry?.commit ?? null,
      skipped_versions: entry?.skipped ?? [],
      references: entry?.references ?? [],
      comparison: {
        status,
        compared_with: previous?.spec_version ?? null,
        counts: summary?.counts ?? null,
        pallets: summary?.pallets ?? null,
        changes: summary ? (changed[0]?.changes ?? null) : null,
      },
      metadata: row && {
        sha256: row.metadata_sha256,
        bytes: row.metadata_bytes,
      },
    },
  };
}
