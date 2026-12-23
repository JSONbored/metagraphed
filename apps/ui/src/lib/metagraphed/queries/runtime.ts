/** The runtime upgrade timeline, and one version of it. */
import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { apiFetch } from "../client";
import { firstFiniteNumber, firstString, isRecord, metagraphedQueryKey } from "./shared";

export type RuntimeNotesStatus = "reviewed" | "not_described" | "not_found" | "pending";
export type RuntimeComparisonStatus = "first" | "compared" | "pending";

export interface RuntimeChangeCounts {
  added: number;
  removed: number;
  changed: number;
}

export interface RuntimeUpgrade {
  spec: number;
  block: number;
  /** Null for genesis, which carries no timestamp. */
  at: string | null;
  endedBlock: number | null;
  endedAt: string | null;
  headline: string | null;
  releaseTag: string | null;
  notesStatus: RuntimeNotesStatus;
  comparisonStatus: RuntimeComparisonStatus;
  counts: RuntimeChangeCounts | null;
  pallets: string[] | null;
}

export interface NextUpgrade {
  state: "none" | "testnet_soaking" | "released_undeployed" | "unknown";
  mainnet: number | null;
  testnet: number | null;
  release: { tag: string; spec: number; url: string | null } | null;
}

export interface RuntimeTimeline {
  /** Oldest first. */
  upgrades: RuntimeUpgrade[];
  complete: boolean;
  next: NextUpgrade;
}

export interface RuntimeLink {
  title: string;
  url: string;
}
export interface RuntimeChange {
  kind: string;
  change: string;
  pallet: string;
  name: string;
  before: string | null;
  after: string | null;
}
export interface RuntimeVersion extends RuntimeUpgrade {
  blockHash: string | null;
  activeBlocks: number | null;
  current: boolean;
  previous: number | null;
  following: number | null;
  notes: { audiences: string[]; text: string }[];
  releases: (RuntimeLink & { prerelease: boolean; publishedAt: string | null })[];
  commit: (RuntimeLink & { onMain: boolean }) | null;
  skipped: (RuntimeLink & { spec: number })[];
  references: RuntimeLink[];
  changes: RuntimeChange[] | null;
  metadataSha256: string | null;
}

const list = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);
const strings = (value: unknown) =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : null;
const text = (value: unknown) => firstString(value) ?? null;
const number = (value: unknown) => firstFiniteNumber(value) ?? null;

/** Upstream links are data. Only an https one is ever made clickable. */
export function safeUrl(value: unknown): string | null {
  const url = text(value);
  return url?.startsWith("https://") ? url : null;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.find((candidate) => candidate === value) ?? fallback;
}
const notesStatus = (value: unknown) =>
  oneOf(value, ["reviewed", "not_described", "not_found", "pending"] as const, "pending");
const comparisonStatus = (value: unknown) =>
  oneOf(value, ["first", "compared", "pending"] as const, "pending");

function counts(value: unknown): RuntimeChangeCounts | null {
  if (!isRecord(value)) return null;
  const [added, removed, changed] = [value.added, value.removed, value.changed].map(number);
  return added === null || removed === null || changed === null
    ? null
    : { added, removed, changed };
}

export function normalizeRuntimeTimeline(raw: unknown): RuntimeTimeline {
  const data = isRecord(raw) ? raw : {};
  const rows = list(data.transitions).flatMap((row) => {
    const spec = number(row.spec_version);
    const block = number(row.block_number);
    return spec === null || block === null ? [] : [{ row, spec, block, at: text(row.observed_at) }];
  });
  const current = isRecord(data.current) ? data.current : {};
  const reading = (value: unknown) => (isRecord(value) ? number(value.spec_version) : null);
  const release = isRecord(current.latest_release) ? current.latest_release : {};
  const tag = text(release.tag);
  const releaseSpec = number(release.spec_version);
  return {
    // The next upgrade ends this one, whether or not the response says so.
    upgrades: rows.map(({ row, spec, block, at }, index) => ({
      spec,
      block,
      at,
      endedBlock: rows[index + 1]?.block ?? null,
      endedAt: rows[index + 1]?.at ?? null,
      headline: text(row.headline),
      releaseTag: text(row.release_tag),
      notesStatus: notesStatus(row.notes_status),
      comparisonStatus: comparisonStatus(row.comparison_status),
      counts: counts(row.change_counts),
      pallets: strings(row.changed_pallets),
    })),
    complete: data.coverage_complete === true,
    next: {
      state: oneOf(
        current.pending_upgrade,
        ["none", "testnet_soaking", "released_undeployed", "unknown"] as const,
        "unknown",
      ),
      mainnet: reading(current.mainnet),
      testnet: reading(current.testnet),
      release:
        tag !== null && releaseSpec !== null
          ? { tag, spec: releaseSpec, url: safeUrl(release.url) }
          : null,
    },
  };
}

export function normalizeRuntimeVersion(raw: unknown): RuntimeVersion | null {
  const row = isRecord(raw) && isRecord(raw.version) ? raw.version : null;
  const spec = number(row?.spec_version);
  const block = number(row?.block_number);
  if (!row || spec === null || block === null) return null;
  const comparison = isRecord(row.comparison) ? row.comparison : {};
  const commit = isRecord(row.commit) ? row.commit : {};
  const commitUrl = safeUrl(commit.url);
  const notes = list(row.notes).flatMap((note) => {
    const body = text(note.text);
    return body ? [{ audiences: strings(note.audiences) ?? [], text: body }] : [];
  });
  const releases = list(row.releases).flatMap((release) => {
    const url = safeUrl(release.url);
    const title = text(release.tag);
    return url && title
      ? [
          {
            title,
            url,
            prerelease: release.prerelease === true,
            publishedAt: text(release.published_at),
          },
        ]
      : [];
  });
  return {
    spec,
    block,
    at: text(row.observed_at),
    endedBlock: number(row.ended_block),
    endedAt: text(row.ended_at),
    headline: notes[0]?.text ?? null,
    releaseTag: releases.at(-1)?.title ?? null,
    notesStatus: notesStatus(row.notes_status),
    comparisonStatus: comparisonStatus(comparison.status),
    counts: counts(comparison.counts),
    pallets: strings(comparison.pallets),
    blockHash: text(row.block_hash),
    activeBlocks: number(row.active_blocks),
    current: row.is_current === true,
    previous: number(row.previous_spec_version),
    following: number(row.next_spec_version),
    notes,
    releases,
    commit: commitUrl
      ? { title: text(commit.title) ?? commitUrl, url: commitUrl, onMain: commit.on_main === true }
      : null,
    skipped: list(row.skipped_versions).flatMap((other) => {
      const url = safeUrl(other.url);
      const version = number(other.spec_version);
      return url && version !== null
        ? [{ title: text(other.tag) ?? String(version), url, spec: version }]
        : [];
    }),
    references: list(row.references).flatMap((reference) => {
      const url = safeUrl(reference.url);
      return url ? [{ title: text(reference.title) ?? url, url }] : [];
    }),
    changes: Array.isArray(comparison.changes)
      ? list(comparison.changes).map((change) => ({
          kind: text(change.kind) ?? "",
          change: text(change.change) ?? "",
          pallet: text(change.pallet) ?? "",
          name: text(change.name) ?? "",
          before: text(change.before),
          after: text(change.after),
        }))
      : null,
    metadataSha256: isRecord(row.metadata) ? text(row.metadata.sha256) : null,
  };
}

/** A new version, its comparison and its notes all arrive between upgrades, so
 * a minute is as stale as the page should be. */
const STALE_MS = 60_000;

export const runtimeTimelineQuery = () =>
  queryOptions({
    queryKey: metagraphedQueryKey("runtime-timeline"),
    queryFn: async ({ signal }) =>
      normalizeRuntimeTimeline((await apiFetch<unknown>("/api/v1/runtime", { signal })).data),
    staleTime: STALE_MS,
  });

export const runtimeVersionQuery = (spec: number) =>
  queryOptions({
    queryKey: metagraphedQueryKey("runtime-version", spec),
    queryFn: async ({ signal }) =>
      normalizeRuntimeVersion(
        (await apiFetch<unknown>(`/api/v1/runtime/${spec}`, { signal })).data,
      ),
    staleTime: STALE_MS,
  });

/** What a version's page needs before it renders: its headline, null where the
 * panel has to say what failed, or that Finney never ran it. */
export async function openRuntimeVersion(
  client: QueryClient,
  spec: number,
): Promise<{ headline: string | null } | "never ran" | null> {
  try {
    const version = await client.ensureQueryData(runtimeVersionQuery(spec));
    if (version) return { headline: version.headline };
  } catch {
    // The panel shows the failure and offers a retry.
    return null;
  }
  // The API answers null both for a version that never ran and when it could
  // not read the timeline. Only a timeline that was read can say which.
  const timeline = await client.ensureQueryData(runtimeTimelineQuery()).catch(() => null);
  return timeline?.upgrades.length && !timeline.upgrades.some((row) => row.spec === spec)
    ? "never ran"
    : null;
}
