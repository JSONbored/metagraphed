// The registry writer (#9779).
//
// WHAT WAS BROKEN. workers/registry-sync-api.ts describes itself as "the ONLY
// write path into the registry database" and nothing called it. Its callers
// were scripts/sync-registry-to-postgres.ts (merge-triggered) and
// scripts/backfill-registry-postgres.ts (scheduled), both invoked from GitHub
// Actions, and no workflow in .github/workflows/ invokes either. The measured
// consequence: surface_history frozen at 2026-08-02, and commit aac4ccd36 --
// which REMOVES endpoints, exactly what action='delete' exists to record --
// never written down. GET /api/v1/subnets/{netuid}/surface-history has been
// serving a stale latest_change_at ever since.
//
// A WORKER CRON RATHER THAN A WORKFLOW, because this repo does not run data
// lanes from GitHub Actions: a scheduled producer there races the Worker lanes
// that own the same tables, and its failures land somewhere nothing watches.
// This writes through the SAME service binding and the SAME shared-secret gate
// the scripts used, so the write path itself is unchanged.
//
// A POLL, NOT A WEBHOOK. A webhook needs repo configuration this code cannot
// assert and cannot repair; a poll is self-healing -- if a tick is missed, the
// next one still sees the same moved head. Cost is one conditional request per
// tick and nothing else: the sha is compared against KV before anything is
// fetched, so an unchanged main is a single API call.
import { RegistryRegistrationsSchema } from "../schemas-src/internal-wire.ts";
import { asJsonObject } from "../schemas-src/json-request.ts";
import { overlayDescribesRegistration } from "./registry-registration.ts";
import { recordLaneVerdict, type LaneHealthDb } from "./lane-health.ts";
import {
  buildRegistrySyncPayload,
  isEmptyPayload,
  isRegistryPath,
  isSyncableProvider,
  isSyncableSubnet,
  summaryCounts,
  type ResolvedRegistryFile,
  type Row,
} from "./registry-sync-payload.ts";
import { laneHealthStore } from "./lane-health-store.ts";

/** The two vars the registry sync lanes read (#11339). */
type RegistrySyncEnvVars = {
  GITHUB_TOKEN?: unknown;
  REGISTRY_SYNC_SECRET?: unknown;
};

/** Where the registry lives. Not configurable: this lane exists to mirror THIS
 * repo's registry, and a wrong value would silently sync someone else's. */
export const REPO = "JSONbored/metagraphed";
const KV_KEY = "registry-sync:last-synced-sha";
export const REGISTRY_SYNC_LANE = "registry-sync";
const API = "https://api.github.com";
const FETCH_TIMEOUT_MS = 10_000;

export interface RegistrySyncLaneResult {
  ok: boolean;
  reason?: string;
  detail?: string;
  head?: string;
  base?: string;
  files?: number;
  written?: Record<string, unknown>;
}

interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

interface ServiceLike {
  fetch(request: Request): Promise<Response>;
}

function githubHeaders(
  env: RegistrySyncEnvVars | null | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    // GitHub rejects API requests with no user-agent.
    "user-agent": "metagraphed-registry-sync",
    "x-github-api-version": "2022-11-28",
  };
  const token = env?.GITHUB_TOKEN;
  if (typeof token === "string" && token.trim() !== "") {
    headers.authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

// The branch ref gives us the commit without downloading the latest diff.
// Only report a status or a fixed failure class on the public health feed.
async function readRegistryHead(
  env: RegistrySyncEnvVars,
): Promise<{ head: string } | { detail: string; retry: boolean }> {
  try {
    const response = await fetch(`${API}/repos/${REPO}/git/ref/heads/main`, {
      headers: githubHeaders(env),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      return {
        detail: `HTTP ${response.status}`,
        retry:
          (response.status === 408 || response.status >= 500) &&
          !response.headers.has("retry-after"),
      };
    }
    const ref = asJsonObject(await response.json());
    const commit = asJsonObject(ref?.object);
    const head = commit?.sha;
    if (commit?.type === "commit" && typeof head === "string" && head) {
      return { head };
    }
    return { detail: "invalid branch reference", retry: false };
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { detail: "invalid JSON", retry: false };
    }
    return { detail: "transport error", retry: true };
  }
}

export async function registryHead(env: RegistrySyncEnvVars) {
  let result = await readRegistryHead(env);
  if ("retry" in result && result.retry) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    result = await readRegistryHead(env);
  }
  if ("head" in result) return result;
  return {
    ok: false as const,
    reason: "could not resolve head",
    detail: result.detail,
  };
}

export async function ghJson(
  env: RegistrySyncEnvVars | null | undefined,
  path: string,
): Promise<unknown | null> {
  try {
    const response = await fetch(`${API}${path}`, {
      headers: githubHeaders(env),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

/** Keep GitHub's REST budget for the head, comparisons and listings. These
 * public files need no API credentials. A failed read cannot prove removal. */
async function fileAt(path: string, ref: string): Promise<Row | null> {
  try {
    const file = path.split("/").map(encodeURIComponent).join("/");
    const response = await fetch(
      `https://raw.githubusercontent.com/${REPO}/${encodeURIComponent(ref)}/${file}`,
      { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
    );
    if (!response.ok) return null;
    return asJsonObject(await response.json());
  } catch {
    return null;
  }
}

const FINNEY = "registry/native/finney-subnets.json";

async function registrationsAt(head: string) {
  const snapshot = RegistryRegistrationsSchema.safeParse(
    await fileAt(FINNEY, head),
  );
  if (!snapshot.success) return null;
  const byNetuid = new Map<number, Row>();
  for (const subnet of snapshot.data.subnets) {
    if (byNetuid.has(subnet.netuid)) return null;
    byNetuid.set(subnet.netuid, subnet);
  }
  return byNetuid;
}

/** One pinned snapshot per page containing subnets. A registration can
 * span multiple teams, and competing files can be on different pages.
 * Decide against the chain snapshot, never the order of the filenames.
 * Even a removed file, read at base, must still describe the team at head
 * before it can delete that team's rows. */
export async function resolveRegistryFiles(
  paths: readonly { path: string; removedFrom?: string }[],
  head: string,
) {
  const current: ResolvedRegistryFile[] = [];
  let registrations: Map<number, Row> | null = null;
  let files = 0;
  for (const { path, removedFrom } of paths) {
    const subnet = path.startsWith("registry/subnets/");
    if (removedFrom && !subnet) continue;
    const overlay = await fileAt(path, removedFrom ?? head);
    if (
      !overlay ||
      !(subnet ? isSyncableSubnet(overlay) : isSyncableProvider(overlay))
    ) {
      return { unreadable: path, files };
    }
    files++;
    if (subnet) {
      registrations ??= await registrationsAt(head);
      if (!registrations) return { unreadable: FINNEY, files };
      const native = registrations.get(Number(overlay.netuid));
      if (!native || !overlayDescribesRegistration(overlay, native)) continue;
    }
    if (removedFrom) {
      current.push({ path, deletedNetuid: Number(overlay.netuid) });
    } else {
      current.push({ path, overlay });
    }
  }
  return { current, files };
}

/**
 * One tick.
 *
 * Returns a summary rather than throwing, matching the cron family: a tick
 * that cannot run is one missed report, not an outage.
 *
 * THE CURSOR ADVANCES ONLY ON A SUCCESSFUL POST. If the sync route rejects the
 * payload, the sha stays where it was and the next tick retries the same
 * range. Advancing first would turn one failed request into a permanent hole
 * in surface_history -- which is the exact failure this lane exists to end.
 */
export async function runRegistrySyncLane(
  env: RegistrySyncEnvVars | null | undefined,
  deps: {
    kv?: KvLike | null;
    registrySyncApi?: ServiceLike | null;
    laneHealthDb?: LaneHealthDb | null;
    now?: () => number;
  } = {},
): Promise<RegistrySyncLaneResult> {
  const result = await runRegistrySyncTick(env, deps);
  // RECORDED, ALWAYS. A lane whose outcome lives only in a returned object is
  // a lane nothing watches -- which is exactly how the thing this replaces
  // went unnoticed from 2026-08-02 until somebody read surface_history by
  // hand. The durable verdict is the point, not a nicety.
  //
  // "no new commits" is the overwhelmingly common outcome and it is `ok`: the
  // lane did its job by looking. Only a tick that could NOT do its job is
  // `stale`, which is what a watcher should act on.
  const bag = (env ?? {}) as Record<string, unknown>;
  await recordLaneVerdict(laneHealthStore(bag, deps.laneHealthDb), {
    lane: REGISTRY_SYNC_LANE,
    verdict: result.ok ? "ok" : "stale",
    age_ms: null,
    detail: laneDetail(result),
    checked_at: (deps.now ?? Date.now)(),
  });
  return result;
}

/** One line a human can act on, rather than a JSON blob in a TEXT column. */
function laneDetail(result: RegistrySyncLaneResult): string {
  if (!result.ok) {
    return result.detail
      ? `${result.reason}: ${result.detail}`
      : `${result.reason}`;
  }
  if (result.reason) return result.reason;
  // Every count the route returned. The hand-picked three this replaced named
  // `subnets_written`, `surfaces_written` and `surfaces_deleted` and omitted
  // `providers_written`, so a merge touching only registry/providers/* reported
  // "0 subnet(s), 0 surface(s)" over a pass that had written all of them
  // (caught on the resync lane's first real pass, #10236).
  return `${result.files ?? 0} file(s): ${summaryCounts(result.written)}`;
}

async function runRegistrySyncTick(
  env: RegistrySyncEnvVars | null | undefined,
  deps: {
    kv?: KvLike | null;
    registrySyncApi?: ServiceLike | null;
  },
): Promise<RegistrySyncLaneResult> {
  const bag = (env ?? {}) as Record<string, unknown>;
  const kv = deps.kv ?? (bag.METAGRAPH_CONTROL as KvLike | undefined);
  const api =
    deps.registrySyncApi ?? (bag.REGISTRY_SYNC_API as ServiceLike | undefined);
  if (!kv?.get) return { ok: false, reason: "kv unavailable" };
  if (!api?.fetch)
    return { ok: false, reason: "registry-sync binding unavailable" };
  if (typeof bag.REGISTRY_SYNC_SECRET !== "string" || !bag.REGISTRY_SYNC_SECRET)
    return { ok: false, reason: "registry sync secret not provisioned" };

  const resolvedHead = await registryHead(bag);
  if ("reason" in resolvedHead) return resolvedHead;
  const { head } = resolvedHead;

  const base = await kv.get(KV_KEY);
  if (base === head) return { ok: true, reason: "no new commits", head };

  // FIRST RUN HAS NO BASE, and must not guess one. Comparing against an
  // arbitrary point would either resync the entire registry or silently skip
  // everything before it; recording the head and syncing from the NEXT commit
  // costs one merge of latency once, and is the only option that cannot be
  // wrong. The scheduled full resync is what closes any pre-existing gap.
  if (!base) {
    await kv.put(KV_KEY, head);
    return { ok: true, reason: "cursor initialised", head };
  }

  const diff = await ghJson(bag, `/repos/${REPO}/compare/${base}...${head}`);
  const changed = (
    diff as { files?: { filename?: string; status?: string }[] } | null
  )?.files;
  if (!Array.isArray(changed))
    return { ok: false, reason: "could not resolve diff", base, head };

  // The cursor covers the entire comparison. Slicing it to the old contents
  // API request budget would lose the tail of a bulk change permanently.
  const registryFiles = changed.filter(
    (f) => typeof f.filename === "string" && isRegistryPath(f.filename),
  );
  if (registryFiles.length === 0) {
    await kv.put(KV_KEY, head);
    return { ok: true, reason: "no registry files changed", base, head };
  }

  const page = await resolveRegistryFiles(
    registryFiles.map((file) => ({
      path: file.filename!,
      removedFrom: file.status === "removed" ? base : undefined,
    })),
    head,
  );
  if ("unreadable" in page) {
    return {
      ok: false,
      reason: "could not read registry file",
      detail: page.unreadable,
      base,
      head,
    };
  }
  const payload = buildRegistrySyncPayload(page.current, head);
  if (isEmptyPayload(payload)) {
    await kv.put(KV_KEY, head);
    return {
      ok: true,
      reason: "nothing to write",
      base,
      head,
      files: page.files,
    };
  }

  const response = await api.fetch(
    new Request("https://registry-sync.internal/sync", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-registry-sync-token": bag.REGISTRY_SYNC_SECRET,
      },
      body: JSON.stringify(payload),
    }),
  );
  if (!response.ok) {
    return {
      ok: false,
      reason: "sync rejected",
      detail: `status ${response.status}`,
      base,
      head,
      files: page.files,
    };
  }
  const written = (await response.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  await kv.put(KV_KEY, head);
  return {
    ok: true,
    base,
    head,
    files: page.files,
    ...(written ? { written } : {}),
  };
}
