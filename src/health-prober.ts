import type { AppExecutionContext } from "../workers/runtime-context.ts";
import { selectedGeneratedArtifactStore } from "./generated-artifact-store.ts";
import { latestPointer } from "../workers/storage.ts";
import { readRegistryKv } from "./registry-kv.ts";
// Live operational-health cron prober.
//
// Runs in the Worker on a 15-minute Cron Trigger (workers/api.ts `scheduled()`):
// loads the operational-surfaces list (the hourly cron's D1 store first, the
// committed copy as the cold-start seed — see loadOperationalSurfaces), probes each surface with
// the shared isomorphic core (src/health-probe-core.ts) under bounded
// concurrency, then writes:
//   - Postgres surface_checks (append-only time-series → /health/trends)
//   - Postgres surface_status (upserted latest row + circuit-breaker counter,
//     via the same sync call as surface_checks -- D1's copies of both tables
//     are retired, 2026-07-16, D1 fully eliminated from this module)
//   - KV health:current  (global + per-subnet operational rollup + 58 rows)
//   - KV health:rpc-pool (live RPC/WSS endpoint eligibility for the proxy)
//   - KV health:meta     (last_run_at + counts → freshness + self-monitoring)
//
// Everything is injected (kv, loadSurfaces, probe, now) so the whole run is
// unit-testable without a live runtime. Decoupled from the data build: a stale
// structural snapshot can never freeze health again.

import {
  asJsonObject,
  JsonObjectArraySchema,
} from "../schemas-src/json-request.ts";

import { botSignerFromEnv } from "./web-bot-auth.ts";
import { laneHealthStore } from "./lane-health-store.ts";
import {
  isUnsafePublicUrl,
  mapLimit,
  normalizeProbeStatus,
  okLatencyMs,
  probeSurface as coreProbeSurface,
  probeSlotDeadlineMs,
  rollupSubnetStatus,
  withProbeDeadline,
  type ProbeSurface,
} from "./health-probe-core.ts";
import { ipv6EmbeddedIpv4 } from "./ip-safety.ts";
import { OPERATIONAL_SURFACES_R2_KEY } from "./operational-surfaces-sync.ts";
import {
  persistProbesToNeon,
  pruneChecksNeon,
  rollupFailureReasonsToNeon,
  rollupUptimeDailyToNeon,
  upsertSubnetSnapshotsToNeon,
  selectedObservationsStore,
  type ObservationsSql,
} from "./observations-neon.ts";
import { observationsReadDb } from "./observations-read-runner.ts";
import { createPgSql } from "./pg-sql.ts";
import { recordExceptionEvent } from "./usage-telemetry.ts";
import { recordLaneVerdict, type LaneHealthDb } from "./lane-health.ts";
import { recordSubnetIdentityChanges } from "./subnet-identity-history.ts";
import {
  KV_HEALTH_CURRENT,
  KV_HEALTH_META,
  KV_HEALTH_RPC_POOL,
} from "./kv-keys.ts";
import {
  diffChangedSubnetNetuids,
  notifySubnetStatusChanged,
} from "./subnet-status-subscribe.ts";

// Re-export so existing importers (workers/api.ts, mcp-server, discovery) keep
// resolving the KV health keys through the prober; the names now live in kv-keys.
export { KV_HEALTH_CURRENT, KV_HEALTH_META, KV_HEALTH_RPC_POOL };
import {
  loadEndpointReliability,
  type EndpointReliability,
} from "./endpoint-reliability.ts";
import { emptyStatusCounts } from "./endpoint-score.ts";
import { readLiveSurfaceStatus } from "./health-status-live.ts";
import { LIVE_CRON_PROBER } from "./field-provenance.ts";
import {
  inspectTlsHosts,
  nodeTlsInspector,
  tlsHostKey,
  type TlsInspector,
  type TlsState,
} from "./tls-inspect.ts";
import {
  hyperdriveConnectionString,
  recordOrNull,
  recordsOrEmpty,
} from "./read-store.ts";
import type { ArtifactEnv, StorageReadResult } from "../workers/storage.ts";
export const OPERATIONAL_SURFACES_PATH = "/metagraph/operational-surfaces.json";

type Row = Record<string, unknown>;

const PROBE_CONCURRENCY = 8;
// Warn when a sweep nears the 15-minute Cron Trigger ceiling (~8 min = generous
// headroom). Early signal to raise concurrency or shard before runs overlap.
const PROBE_WALLTIME_WARN_MS = 8 * 60 * 1000;
/** 30 days. EXPORTED because Neon's prune (#9891) must use the same window --
 * a copy of this number there would be a second source of truth for one
 * retention, and the failure when they drift is silent: the stores keep
 * different amounts of history and parity reports a gap nobody can explain. */
export const HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const RPC_KINDS = new Set(["subtensor-rpc", "subtensor-wss", "archive"]);
const DNS_JSON_ENDPOINT = "https://cloudflare-dns.com/dns-query";
const DNS_RECORD_TYPES = ["A", "AAAA"];
const DNS_TIMEOUT_MS = 4000;
const RPC_BLOCK_PLAUSIBILITY_TOLERANCE = 10;

// #1757: epoch-zero is a "never" sentinel, not a real probe time — `iso(0)`
// would otherwise emit the "1970-01-01T00:00:00.000Z" placeholder onto a served
// last_ok for a surface that has never probed OK. Treat any falsy/zero ms as
// null at the source so consumers don't each need a pre-2000 sentinel guard. A
// real timestamp (run time, last OK) is always a large positive ms.
const iso = (ms: unknown): string | null => {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  // A finite but out-of-range epoch (|ms| > 8.64e15, the JS Date limit) makes
  // new Date(ms).toISOString() throw a RangeError, which would tear down the whole
  // prober run on a single corrupt checked_at_ms/last_ok_ms cell. Drop it to null,
  // mirroring the getTime() range guard chain-stake-flow.ts added in #3016.
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
};

function safeRpcBlockNumber(value: unknown): number | null {
  if (value == null) return null;
  const block = Number(value);
  return Number.isSafeInteger(block) && block > 0 ? block : null;
}

function rpcBlockMedianFloor(blocks: number[]): number | null {
  if (!blocks.length) return null;
  const sorted = [...blocks].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

function sanitizeRpcLatestBlocks(rows: Row[]): void {
  const rpcRows = rows.filter((row) => RPC_KINDS.has(row.kind as string));
  const blocks = rpcRows
    .map((row) => safeRpcBlockNumber(row.latest_block))
    .filter((block): block is number => block != null);
  const median = rpcBlockMedianFloor(blocks);
  for (const row of rpcRows) {
    const block = safeRpcBlockNumber(row.latest_block);
    row.latest_block =
      block != null &&
      (median == null || block <= median + RPC_BLOCK_PLAUSIBILITY_TOLERANCE)
        ? block
        : null;
  }
}

// --- DNS-aware SSRF guard for the Worker prober (codex #255) -------------------
// The literal `isUnsafePublicUrl` guard can't see DNS rebinding (a public-looking
// hostname that resolves to a private IP). Workers have no node:dns, so we verify
// answers via Cloudflare DNS-over-HTTPS immediately before the probe. Policy:
// block on a DETECTED private answer (real rebinding), but fail OPEN on a DoH
// timeout/error/no-answer — operational surfaces are a curated, public_safe,
// PR-reviewed allowlist that already passed the literal guard, so a DoH blip must
// never falsely mark all health unsafe.
function normalizedHostname(value: unknown): string {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/\.$/, "");
}

/**
 * The resource a probe contends for — the remote host, not the surface (#9904).
 *
 * Shares `normalizedHostname` with the SSRF guard above so one url can never be
 * two hosts: a trailing-dot FQDN or a bracketed IPv6 literal has to land in the
 * same scheduling group as its bare form, or the grouping silently stops
 * serializing them. An unparseable url is its own key rather than a shared
 * empty one, so malformed entries cannot collapse into a single serial group.
 */
export function probeHostKey(url: unknown): string {
  try {
    return normalizedHostname(new URL(String(url)).hostname);
  } catch {
    return String(url ?? "");
  }
}

function ipv4Octets(value: unknown): number[] | null {
  const parts = String(value || "").split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    return Number.isInteger(n) && n >= 0 && n <= 255 ? n : null;
  });
  return octets.every((n) => n !== null) ? (octets as number[]) : null;
}

function isUnsafeIpv4(octets: number[]): boolean {
  const [a, b, c, d] = octets;
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224 ||
    (a === 255 && b === 255 && c === 255 && d === 255)
  );
}

function isUnsafeIpAddress(value: unknown): boolean {
  const host = normalizedHostname(value);
  const v4 = ipv4Octets(host);
  if (v4) return isUnsafeIpv4(v4);
  // IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d), 6to4 (2002::/16),
  // and NAT64 (64:ff9b::/96) tunnel a v4 address that the prefix checks below
  // can't see — re-check the embedded v4 against the same private ranges.
  const embedded = ipv6EmbeddedIpv4(host);
  if (embedded && isUnsafeIpv4(embedded)) return true;
  return (
    host === "::" ||
    host === "::1" ||
    host.startsWith("100:") ||
    host.startsWith("64:ff9b:1:") ||
    host.startsWith("fc") ||
    host.startsWith("fd") ||
    // fe80::/10 link-local + fec0::/10 deprecated site-local (RFC 3879): the whole
    // fe80::–feff: reserved range, matching the webhook guard (issue #1538).
    /^fe[89a-f][0-9a-f]:/i.test(host) ||
    host.startsWith("ff")
  );
}

function dnsAddressAnswers(body: unknown): string[] {
  if (
    !body ||
    typeof body !== "object" ||
    !Array.isArray((body as Row).Answer)
  ) {
    return [];
  }
  return ((body as Row).Answer as Row[])
    .map((answer) => String(answer?.data || "").trim())
    .filter(
      (data) => ipv4Octets(data) || normalizedHostname(data).includes(":"),
    );
}

async function resolveDnsJson(
  host: string,
  recordType: string,
  fetchImpl: typeof fetch,
  endpoint: string,
): Promise<string[]> {
  const query = new URL(endpoint);
  query.searchParams.set("name", host);
  query.searchParams.set("type", recordType);
  const response = await fetchImpl(query.toString(), {
    headers: { accept: "application/dns-json" },
    signal: AbortSignal.timeout(DNS_TIMEOUT_MS),
  });
  if (!response?.ok) {
    return [];
  }
  return dnsAddressAnswers(await response.json());
}

export function workerResolvedUrlSafetyGuard({
  fetchImpl = fetch,
  dnsJsonEndpoint = DNS_JSON_ENDPOINT,
}: { fetchImpl?: typeof fetch; dnsJsonEndpoint?: string } = {}): (
  value: string,
) => Promise<boolean> {
  return async function isUnsafeWorkerResolvedUrl(value: string) {
    if (isUnsafePublicUrl(value)) {
      return true;
    }
    let host: string;
    try {
      host = normalizedHostname(new URL(value).hostname);
    } catch {
      return true;
    }
    if (ipv4Octets(host) || host.includes(":")) {
      return isUnsafeIpAddress(host);
    }
    const lookups = await Promise.allSettled(
      DNS_RECORD_TYPES.map((type) =>
        resolveDnsJson(host, type, fetchImpl, dnsJsonEndpoint),
      ),
    );
    const answers = lookups.flatMap((lookup) =>
      lookup.status === "fulfilled" ? lookup.value : [],
    );
    // Block on any confirmed private answer (rebinding), even if another RR
    // lookup failed. No confirmed private answer / DoH failure → fail open.
    return answers.some(isUnsafeIpAddress);
  };
}

interface WsCall {
  key: string;
  method: string;
  params: unknown;
}

interface WsCallResult {
  ok: boolean;
  result: unknown;
  rpc_error: unknown;
}

// Worker outbound-WebSocket connector for the WSS subtensor probe. Workers open
// client sockets via fetch(Upgrade: websocket) → response.webSocket, NOT the
// `new WebSocket()` constructor (which the Node build uses). Resolves a
// Map<callKey, {ok, result, rpc_error}> matching the core's expectation.
export function workerWebSocketConnector(
  fetchImpl: typeof fetch = fetch,
): (
  url: string,
  calls: WsCall[],
  timeoutMs: number,
) => Promise<Map<string, WsCallResult>> {
  return (url, calls, timeoutMs) =>
    new Promise((resolve, reject) => {
      const httpUrl = url.replace(/^ws/i, "http");
      let settled = false;
      let socket: WebSocket | null = null;
      const byId = new Map(calls.map((call, index) => [index + 1, call.key]));
      const results = new Map<string, WsCallResult>();
      const timer = setTimeout(
        () => finish(new Error("WSS RPC probe timed out"), "TimeoutError"),
        timeoutMs,
      );

      function finish(error: Error | null, name?: string) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          socket?.close();
        } catch {
          // ignore close failures
        }
        if (error) {
          if (name) error.name = name;
          reject(error);
        } else {
          resolve(results);
        }
      }

      fetchImpl(httpUrl, { headers: { Upgrade: "websocket" } })
        .then((response) => {
          socket = (response as Response & { webSocket: WebSocket | null })
            .webSocket;
          if (!socket) {
            finish(new Error("server did not accept the WebSocket upgrade"));
            return;
          }
          socket.accept();
          socket.addEventListener("message", (event: MessageEvent) => {
            try {
              const raw =
                typeof event.data === "string"
                  ? event.data
                  : new TextDecoder().decode(event.data as ArrayBuffer);
              const body = JSON.parse(raw);
              const key = byId.get(body.id);
              if (!key) return;
              results.set(key, {
                ok: !body.error,
                result: body.result,
                rpc_error: body.error || null,
              });
              if (results.size === calls.length) finish(null);
            } catch (error) {
              finish(error as Error);
            }
          });
          socket.addEventListener("error", () =>
            finish(new Error("WebSocket RPC connection failed")),
          );
          socket.addEventListener("close", () => {
            if (results.size < calls.length) {
              finish(new Error("WebSocket closed before all responses"));
            }
          });
          for (const [index, call] of calls.entries()) {
            socket.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: index + 1,
                method: call.method,
                params: call.params,
              }),
            );
          }
        })
        .catch((error) => finish(error));
    });
}

// Prefer the hourly D1 snapshot, then the committed ASSETS cold-start seed,
// then the published artifact. Failed or empty snapshot reads must not remove
// the prober's input list; failure of every tier yields an empty no-op sweep.
export async function loadOperationalSurfaces(env: Env): Promise<Row[]> {
  // Cron store first (freshest; independent of the artifact publish).
  const generated = asJsonObject(
    await selectedGeneratedArtifactStore(env)?.get(OPERATIONAL_SURFACES_R2_KEY),
  );
  if (Array.isArray(generated?.surfaces) && generated.surfaces.length) {
    return generated.surfaces as Row[];
  }
  // ASSETS next (committed, always present in the deployed Worker).
  try {
    if (env.ASSETS?.fetch) {
      const response = await env.ASSETS.fetch(
        new Request(`https://assets.local${OPERATIONAL_SURFACES_PATH}`),
      );
      if (response.ok) {
        const body = asJsonObject(await response.json());
        const surfaces = JsonObjectArraySchema.safeParse(body?.surfaces);
        if (surfaces.success) return surfaces.data;
      }
    }
  } catch {
    // fall through to the published registry
  }
  try {
    if (env.METAGRAPH_CONTROL) {
      const pointer = await latestPointer(env);
      if (!pointer?.registry_manifest_sha256) return [];
      const result = await readRegistryKv(
        env.METAGRAPH_CONTROL,
        pointer,
        OPERATIONAL_SURFACES_PATH,
      );
      if (result.ok) {
        const body = asJsonObject(await result.object.json());
        if (Array.isArray(body?.surfaces)) return body.surfaces as Row[];
      }
    }
  } catch {
    // fall through to empty
  }
  return [];
}

/** `{ name }` when any surface in the group carries one, `{}` otherwise. */
function nameOf(rows: Row[]): Row {
  const named = rows.find(
    (row) => typeof row.subnet_name === "string" && row.subnet_name,
  );
  return named ? { name: named.subnet_name as string } : {};
}

function summarizeGroup(rows: Row[]): Row {
  const counts = emptyStatusCounts();
  let lastChecked = 0;
  let lastOk = 0;
  const latencies: number[] = [];
  for (const row of rows) {
    counts[normalizeProbeStatus(row.status) as keyof typeof counts] += 1;
    const checkedAtMs = row.checked_at_ms as number;
    if (checkedAtMs > lastChecked) lastChecked = checkedAtMs;
    const lastOkMs = row.last_ok_ms as number;
    if (lastOkMs && lastOkMs > lastOk) lastOk = lastOkMs;
    if (Number.isFinite(row.latency_ms))
      latencies.push(row.latency_ms as number);
  }
  return {
    status: rollupSubnetStatus({ ...counts, total: rows.length }),
    surface_count: rows.length,
    ok_count: counts.ok,
    degraded_count: counts.degraded,
    failed_count: counts.failed,
    unknown_count: counts.unknown,
    // Guard the 0 sentinel before iso(): iso(0) is the truthy epoch string
    // "1970-01-01T00:00:00.000Z", so `iso(0) || null` would report a fake last_ok
    // for a subnet whose surfaces have never probed OK. (last_checked is always
    // set from runAt, but guard it the same way for symmetry.)
    last_checked: lastChecked ? iso(lastChecked) : null,
    last_ok: lastOk ? iso(lastOk) : null,
    avg_latency_ms: latencies.length
      ? Math.round(latencies.reduce((s, v) => s + v, 0) / latencies.length)
      : null,
    // How many surfaces backed the mean (a 1-reading mean vs a 300-reading one).
    latency_sample_count: latencies.length,
  };
}

interface RunHealthProberOverrides {
  now?: () => number;
  kv?: KVNamespace;
  loadSurfaces?: () => Promise<Row[]>;
  probeSurface?: (surface: ProbeSurface, options: Row) => Promise<Row>;
  probeOptions?: Row;
  isUnsafeUrl?: (url: string) => boolean | Promise<boolean>;
  safetyFetch?: typeof fetch;
  connect?: ReturnType<typeof workerWebSocketConnector>;
  concurrency?: number;
  /** The per-surface slot deadline, injected so a test can prove a stuck probe
   * releases its slot without waiting the real ceiling (metagraphed#9769). */
  probeDeadlineMs?: (surface: ProbeSurface) => number;
  /** The TLS handshake reader (#11069). Defaults to a real handshake only when
   * the probe is real too: a run with a substituted probe dials no real host,
   * so it dials none for TLS either. */
  inspectTls?: TlsInspector | null;
}

/**
 * The Postgres runner for the observation family, or null to stay on the store.
 *
 * ALL FIVE TABLES OR NONE (#10069). Two of this family's writes aggregate
 * INSIDE the store, so a half-listed group would leave a rollup selecting from
 * a store surface_checks that nothing fills any more -- and that failure is a
 * schema-stable empty, not an error.
 *
 * `ctx` is a precondition, not a nicety: createPgSql hands the connection back
 * to Hyperdrive through ctx.waitUntil, and without one every sweep would leak a
 * connection. Absent ctx therefore keeps the whole family on the store rather than
 * writing to Neon by another route.
 */
function observationsRunner(
  env: Env,
  ctx?: AppExecutionContext,
): ObservationsSql | null {
  const native = selectedObservationsStore(env);
  if (native) return native;
  if (!ctx) return null;
  // ONE check, not two. `neonOwnsObservations` is now literally
  // `hyperdriveConnectionString(env) !== null`, so asking both left the
  // compiler unable to see that the string was already proven -- which is what
  // the `env.HYPERDRIVE as unknown as HyperdriveLike` cast here was covering
  // for (#11339).
  const connectionString = hyperdriveConnectionString(env);
  if (!connectionString) return null;
  return createPgSql({ connectionString }, ctx);
}

// Run one full probe sweep and persist results. Returns a small summary object.
export async function runHealthProber(
  env: Env,
  ctx: AppExecutionContext,
  overrides: RunHealthProberOverrides = {},
): Promise<Row> {
  const now = overrides.now || (() => Date.now());
  const kv = overrides.kv || env.METAGRAPH_CONTROL;
  const loadSurfaces =
    overrides.loadSurfaces || (() => loadOperationalSurfaces(env));
  const probe = overrides.probeSurface || coreProbeSurface;
  const slotDeadlineMs = overrides.probeDeadlineMs || probeSlotDeadlineMs;
  const probeOptions =
    overrides.probeOptions ||
    ({
      // DNS-aware SSRF guard (resolves via DoH; fail-open on DoH error). Falls back
      // to the isomorphic literal guard when an override is supplied (tests).
      isUnsafeUrl:
        overrides.isUnsafeUrl ||
        workerResolvedUrlSafetyGuard({ fetchImpl: overrides.safetyFetch }),
      connect: overrides.connect || workerWebSocketConnector(),
      // Web Bot Auth: resolved once per sweep, absent unless the signing
      // secret is configured -- see src/web-bot-auth.ts's header.
      signRequest: (await botSignerFromEnv(env))?.sign,
    } as Row);
  const concurrency = overrides.concurrency || PROBE_CONCURRENCY;

  const runAt = now();
  const surfaces = await loadSurfaces();
  if (!surfaces.length) {
    return { ok: false, reason: "no-operational-surfaces", probed: 0 };
  }

  // Prior status (last_ok + consecutive_failures) for continuity + the breaker.
  // since=0 so it returns every tracked surface regardless of freshness — this
  // read needs the LAST known row per surface for continuity even if it's
  // stale, unlike the serving fallback which deliberately filters to fresh
  // rows only.
  //
  // #9522: this went through tryDataApiTier until the route it asks for was
  // actually implemented AND the flag gate stopped swallowing it. Both halves
  // were broken — see src/health-status-live.ts for why the fix is a direct
  // service-binding call rather than a wider flag. While it resolved to null,
  // every line below that reads `prior` silently took its absent branch: any
  // surface not ok THIS run had last_ok rewritten to null, and the failure
  // streak restarted at 1, holding it under the pool breaker's threshold.
  const priorStatus = new Map<unknown, Row>();
  for (const row of await readLiveSurfaceStatus(env, 0)) {
    priorStatus.set(row.surface_key || row.surface_id, row);
  }

  const probeOne = async (surface: Row) => {
    const input: ProbeSurface = {
      id: surface.surface_id,
      netuid: surface.netuid,
      kind: surface.kind as string,
      url: surface.url as string,
      provider: surface.provider,
      authority: surface.authority,
      auth_required: surface.auth_required,
      public_safe: surface.public_safe,
      subnet_slug: surface.subnet_slug,
      subnet_name: surface.subnet_name,
      probe: (surface.probe as ProbeSurface["probe"]) || {
        method: "GET",
        expect: "any",
      },
    };
    let base: Row;
    try {
      // BOUNDED BY THE SLOT, not just by the request (metagraphed#9769). Every
      // probe aborts its own fetch, but nothing bounded how long one surface may
      // hold one of the eight worker slots -- and a subtensor endpoint that
      // accepts connections and then stalls costs FIVE sequential timeouts, a
      // minute in a slot, on a 615-surface sweep driven by a 15-minute cron.
      //
      // A timed-out probe is `failed`, exactly like a thrown one: it did not
      // answer. Recording it as anything softer would let a permanently stuck
      // endpoint read as healthy-but-slow forever.
      const deadlineMs = slotDeadlineMs(input);
      base = await withProbeDeadline(
        probe(input, probeOptions),
        deadlineMs,
        () => ({
          status: "failed",
          classification: "unsupported",
          latency_ms: null,
          status_code: null,
          error: `probe exceeded its ${deadlineMs}ms slot deadline`,
        }),
      );
    } catch (error) {
      base = {
        status: "failed",
        classification: "unsupported",
        latency_ms: null,
        status_code: null,
        error: (error as Error)?.message || "probe threw",
      };
    }
    const ok = base.status === "ok";
    const stableLookupKey = surface.surface_key || surface.surface_id;
    const prior = priorStatus.get(stableLookupKey);
    const lastOkMs = ok ? runAt : ((prior?.last_ok as number) ?? null);
    // The sustained-down breaker protects the public RPC pool from repeatedly
    // routing to unusable endpoints. For base-layer RPC surfaces, any non-ok
    // prober run counts toward that eviction threshold because `degraded`
    // includes auth-required, rate-limited, transient, and timeout outcomes that
    // are not necessarily usable by the proxy. Both base-layer kinds — HTTP
    // (`subtensor-rpc`) and WebSocket (`subtensor-wss`) — are proxy-routable and
    // pooled, so both must count; only matching `subtensor-rpc` let a
    // persistently-degraded WSS endpoint reset its streak every run and stay
    // pool_eligible forever. Non-RPC degraded runs remain soft signals and reset
    // the hard-failure streak.
    const isBaseLayerRpc =
      surface.kind === "subtensor-rpc" || surface.kind === "subtensor-wss";
    const countsTowardBreaker =
      base.status === "failed" || (isBaseLayerRpc && base.status !== "ok");
    const consecutiveFailures = countsTowardBreaker
      ? ((prior?.consecutive_failures as number) ?? 0) + 1
      : 0;
    return {
      surface_id: surface.surface_id,
      // #1005: stable key re-keyed onto D1 history; null for pre-#1005 artifacts.
      surface_key: surface.surface_key ?? null,
      netuid: surface.netuid,
      // #9715: carried through so the per-netuid rollup below can name the
      // subnet. It was already on the ProbeSurface input (see subnet_name
      // above) and dropped here, which left /api/v1/health advertising
      // `sort=name` over rows that had no name -- sortRows does a flat
      // row[key] lookup, so every row sank and the list came back untouched
      // while meta.pagination.sort echoed the field back.
      subnet_name: surface.subnet_name ?? null,
      kind: surface.kind,
      provider: surface.provider || null,
      url: surface.url,
      status: base.status,
      classification: base.classification || null,
      // Success-only: failures store null latency (counted in uptime, not latency).
      latency_ms: okLatencyMs(base.status, base.latency_ms),
      status_code: Number.isInteger(base.status_code) ? base.status_code : null,
      archive_support: base.archive_support ?? null,
      latest_block: safeRpcBlockNumber(base.latest_block),
      checked_at_ms: runAt,
      last_ok_ms: lastOkMs,
      consecutive_failures: consecutiveFailures,
      // #9538: the probe core has produced this since #255 (unsafe URL, unsafe
      // redirect target, transport throw) and this row dropped it, so the only
      // `error` a served endpoint could ever show was whatever a local build's
      // probe cache baked -- absent in CI, hence null on every row in
      // production even mid-outage. Not persisted: surface_checks and
      // surface_status have no error column, and KV is the live serving path
      // for the RPC pool, so carrying it here and through the pool row is the
      // whole fix. persistProbesToStore binds explicit columns, so the extra
      // field on this object is inert for that writer.
      error: base.error ?? null,
      // #11069: filled per host after the sweep, below; null until then.
      tls: null as TlsState | null,
    };
  };

  // Grouped by host (#9904): a flat pool decides what runs together purely from
  // list order, and operational-surfaces.json is sorted (netuid, surface_id) --
  // so a subnet's surfaces sit adjacent and went out together. Every
  // rate-limited verdict in production came from that, on two hosts.
  const probed = await mapLimit(surfaces, concurrency, probeOne, {
    groupKey: (surface) => probeHostKey(surface.url),
  });

  sanitizeRpcLatestBlocks(probed);

  const priorCurrent = await readHealthCurrentSnapshot(kv);

  // TLS certificate state per HTTPS host (#11069), reusing the last sweep's
  // reading while it is younger than TLS_RECHECK_MS. Best-effort: a failed or
  // skipped handshake is `tls: null` on the row, never a failed sweep.
  const inspectTls =
    overrides.inspectTls !== undefined
      ? overrides.inspectTls
      : overrides.probeSurface
        ? null
        : nodeTlsInspector({ now });
  if (inspectTls) {
    const priorTls = new Map<string, TlsState>();
    for (const row of (priorCurrent?.surfaces as Row[] | undefined) ?? []) {
      const key = tlsHostKey(row.url);
      if (key && row.tls && typeof row.tls === "object")
        priorTls.set(key, row.tls as TlsState);
    }
    const tlsByHost = await inspectTlsHosts(
      probed.map((row) => row.url),
      {
        prior: priorTls,
        inspect: inspectTls,
        isUnsafe: probeOptions.isUnsafeUrl as
          ((url: string) => boolean | Promise<boolean>) | undefined,
        now: runAt,
      },
    );
    for (const row of probed) {
      const key = tlsHostKey(row.url);
      row.tls = key ? (tlsByHost.get(key) ?? null) : null;
    }
  }
  // One D1 read per run (#9357). The pool used to break ties on a single probe's
  // latency, which -- when every candidate is `ok`, the normal case -- WAS the ranking,
  // taken against an 87-byte response. Measured, that preferred the slowest upstream in
  // the pool by ~9x on real traffic. This ranks on 30 days of observed behaviour from a
  // rollup we already keep. A failed read yields {} and the comparator falls back to
  // the single-probe latency it used before.
  // Whichever store owns the family (#10086) -- the rollup this ranks on is
  // written by the same sweep, so reading it from the other store would rank on
  // whatever that store last happened to hold.
  const reliability = await loadEndpointReliability(
    observationsReadDb(env, ctx),
    runAt,
  );
  const nextCurrent = await persistToKv(kv, probed, runAt, reliability);
  const changedNetuids = diffChangedSubnetNetuids(priorCurrent, nextCurrent);
  // Best-effort: never fail the probe sweep because a status subscriber
  // notify couldn't land (#6034).
  if (changedNetuids.length > 0) {
    await notifySubnetStatusChanged(env, changedNetuids);
  }
  const probeSql = observationsRunner(env, ctx);
  if (probeSql) {
    await persistProbesToNeon(
      probeSql,
      // A real conversion, not an assertion: these are plain objects at
      // runtime, and `recordsOrEmpty` is what says so (#11339).
      recordsOrEmpty(probed),
      runAt,
    );
  }

  const counts = emptyStatusCounts();
  for (const row of probed)
    counts[normalizeProbeStatus(row.status) as keyof typeof counts] += 1;
  const durationMs = now() - runAt;
  // Wall-time guard: the prober runs on a 15-minute Cron Trigger, a hard CF
  // ceiling. As the autonomous flywheel grows surfaces, a sweep that creeps past
  // this threshold is the early signal to raise PROBE_CONCURRENCY or shard
  // surfaces across firings before runs start overlapping / getting killed.
  if (durationMs > PROBE_WALLTIME_WARN_MS) {
    console.warn(
      `prober wall-time ${durationMs}ms for ${probed.length} surfaces exceeds the ${PROBE_WALLTIME_WARN_MS}ms warn threshold (15-min cron limit) — raise PROBE_CONCURRENCY or shard surfaces.`,
    );
  }
  return {
    ok: true,
    probed: probed.length,
    counts,
    run_at: iso(runAt),
    duration_ms: durationMs,
  };
}

async function readHealthCurrentSnapshot(
  kv: KVNamespace | undefined,
): Promise<Row | null> {
  if (!kv?.get) return null;
  try {
    const raw = await kv.get(KV_HEALTH_CURRENT);
    if (!raw) return null;
    return typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
}

async function persistToKv(
  kv: KVNamespace | undefined,
  probed: Row[],
  runAt: number,
  reliability: Record<string, EndpointReliability> = {},
): Promise<Row | null> {
  if (!kv?.put) return null;
  const counts = emptyStatusCounts();
  for (const row of probed)
    counts[normalizeProbeStatus(row.status) as keyof typeof counts] += 1;

  const surfaceRows = probed.map((row) => ({
    surface_id: row.surface_id,
    surface_key: row.surface_key,
    netuid: row.netuid,
    kind: row.kind,
    provider: row.provider,
    url: row.url,
    status: row.status,
    classification: row.classification,
    latency_ms: row.latency_ms,
    status_code: row.status_code,
    last_checked: iso(row.checked_at_ms),
    last_ok: iso(row.last_ok_ms),
    tls: (row.tls as TlsState | null | undefined) ?? null,
  }));

  const byNetuid = new Map<unknown, Row[]>();
  for (const row of probed) {
    const group = byNetuid.get(row.netuid) || [];
    group.push(row);
    byNetuid.set(row.netuid, group);
  }
  const subnets = [...byNetuid.entries()]
    .map(([netuid, rows]) => ({
      netuid,
      // Every surface in a group belongs to the same subnet, so any row that
      // carries the name answers for the group; the find rather than [0] is
      // because a surface may have been registered without one.
      //
      // OMITTED rather than null when nothing carries it: the contract has
      // always declared `name: z.string().optional()` on this row, so the
      // shape it promises is "a string or absent", and a null would fail the
      // .strict() schema that has been describing this payload all along.
      ...nameOf(rows),
      ...summarizeGroup(rows),
    }))
    .sort((a, b) => (a.netuid as number) - (b.netuid as number));

  const current: Row = {
    schema_version: 1,
    generated_at: iso(runAt),
    last_run_at: iso(runAt),
    source: LIVE_CRON_PROBER,
    summary: { surface_count: probed.length, status_counts: counts },
    subnets,
    surfaces: surfaceRows,
  };

  const rpcRows = probed
    .filter((row) => RPC_KINDS.has(row.kind as string))
    .map((row) => ({
      id: row.surface_id,
      url: row.url,
      kind: row.kind,
      provider: row.provider,
      status: row.status,
      classification: row.classification,
      latency_ms: row.latency_ms,
      // Fresh tip height (from chain_getHeader) so the proxy can prefer the
      // most-synced node and demote laggards. Null when the probe couldn't read.
      latest_block: row.latest_block ?? null,
      archive_support: row.archive_support,
      last_ok: iso(row.last_ok_ms),
      consecutive_failures: row.consecutive_failures,
      // #9538: carried so the serving overlay has something to show. Null on a
      // healthy endpoint, which is the honest value -- what it must never be is
      // null on a failing one purely because the pool row could not express it.
      error: (row.error as string | null) ?? null,
      pool_eligible: row.status === "ok",
      // Null when the window holds no samples for this surface -- a new endpoint has
      // no record, and inventing a neutral score for it would let it tie a proven one.
      reliability_score:
        reliability[String(row.surface_key ?? row.surface_id)]?.score ?? null,
      reliability_grade:
        reliability[String(row.surface_key ?? row.surface_id)]?.grade ?? null,
    }))
    .sort((a, b) => (a.id as string).localeCompare(b.id as string));
  const rpcPool: Row = {
    schema_version: 1,
    generated_at: iso(runAt),
    last_run_at: iso(runAt),
    source: LIVE_CRON_PROBER,
    endpoint_count: rpcRows.length,
    eligible_count: rpcRows.filter((r) => r.pool_eligible).length,
    endpoints: rpcRows,
  };

  const meta: Row = {
    schema_version: 1,
    last_run_at: iso(runAt),
    probed_count: probed.length,
    status_counts: counts,
    rpc_endpoint_count: rpcRows.length,
    rpc_eligible_count: rpcPool.eligible_count,
  };

  await Promise.all([
    putHealthSnapshot(kv, KV_HEALTH_CURRENT, JSON.stringify(current)),
    putHealthSnapshot(kv, KV_HEALTH_RPC_POOL, JSON.stringify(rpcPool)),
    putHealthSnapshot(kv, KV_HEALTH_META, JSON.stringify(meta)),
  ]);
  return current;
}

/** Reuse the measured snapshot when a KV write has a transient server error.
 * Successful keys and external probes are never repeated. Waiting at least a
 * second also respects KV's per-key write interval after an uncertain result. */
async function putHealthSnapshot(
  kv: KVNamespace,
  key: string,
  value: string,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await kv.put(key, value);
      return;
    } catch (error) {
      if (
        attempt >= 2 ||
        !(error instanceof Error) ||
        !/^KV PUT failed: (?:500|502|503|504)\b/.test(error.message)
      )
        throw error;
      await new Promise((resolve) => setTimeout(resolve, (attempt + 1) * 1000));
    }
  }
}

// UTC day bounds for a given epoch-ms instant: { date: "YYYY-MM-DD", start, end }.
function utcDayBounds(ms: number): {
  date: string;
  start: number;
  end: number;
} {
  const d = new Date(ms);
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return {
    date: new Date(start).toISOString().slice(0, 10),
    start,
    end: start + 24 * 60 * 60 * 1000,
  };
}

// Durable daily uptime rollup (PR3). Aggregates the raw 15-minute surface_checks
// for a UTC day into ONE row per (surface, day) in surface_uptime_daily —
// retained indefinitely for long-term uptime analytics. MUST run before
// pruneHealthHistory: the raw surface_checks window is the only recovery
// source if a rollup were ever silently broken for a stretch, so it is never
// pruned out from under a day that hasn't durably rolled up yet --
// pruneHealthHistory's caller (workers/api.ts) gates the raw prune on
// `checks_rolled` from THIS tick.
//
// rollupUptimeDailyToStore is the sole writer (#9193 retired the D1 mirror,
// 2026-07-16). `rolled` reflects whether the store sync itself succeeded --
// rolls up today + yesterday each hour (the post-midnight fire finalizes the
// prior day; the store's own upsert, data-api.ts's
// handleHealthUptimeRollupSync, keeps this idempotent).
export async function rollupDailyUptime(
  env: Env,
  overrides: { now?: () => number; ctx?: AppExecutionContext } = {},
): Promise<Row> {
  const now = overrides.now || (() => Date.now());
  const runAt = now();
  const days = [utcDayBounds(runAt), utcDayBounds(runAt - 24 * 60 * 60 * 1000)];
  // Dual rollup (box decommission): D1 computes its own rollup from its own
  // surface_checks via the resurrected rank-CTE SQL, exactly as it did before
  // the 2026-07-16 retirement; Postgres computes its own from ITS copy, as it
  // has since #4832. Independently best-effort in both directions. The caller's
  // rolled-before-prune contract is satisfied when EITHER store rolled: each
  // prune below is likewise per-store, and blocking the prune on a dead
  // Postgres (or vice versa) would freeze the surviving store's retention.
  // Both rollups take the same store as the raw checks they read: they are
  // INSERT ... SELECT FROM surface_checks, so aggregating in the store that no
  // longer receives probes would roll up an empty window and report success.
  const rollupSql = observationsRunner(env, overrides.ctx);
  const uptimeRollup = rollupSql
    ? await rollupUptimeDailyToNeon(rollupSql, days, runAt).then((r) => ({
        rolled: r.ok,
        ...(r.reason ? { error: r.reason } : {}),
      }))
    : { rolled: false, error: "no store bound" };
  // #9622: the reason rollup runs beside the uptime one and is folded into
  // `checks_rolled` below.
  const failureRollup = rollupSql
    ? await rollupFailureReasonsToNeon(rollupSql, days, runAt).then((r) => ({
        rolled: r.ok,
        ...(r.reason ? { error: r.reason } : {}),
      }))
    : { rolled: false, error: "no store bound" };
  if (!uptimeRollup.rolled) {
    return { rolled: false, reason: uptimeRollup.error ?? "rollup_failed" };
  }
  return {
    rolled: true,
    days: days.map((d) => d.date),
    // BOTH halves, because this is what gates the raw prune below. Reporting
    // the day as rolled while only the uptime half landed would let
    // pruneHealthHistory delete the raw checks whose classifications never made
    // it anywhere durable.
    checks_rolled: uptimeRollup.rolled && failureRollup.rolled,
    failures_rolled: failureRollup.rolled,
  };
}

// Hourly maintenance cron: prune time-series rows older than the retention
// window so the hot table stays lean.
// D1 retirement: this used to prune D1's own surface_checks/rpc_proxy_events
// tables alongside their Postgres mirrors. Both D1 writes are gone (see
// the retired Postgres mirrors' own header
// comments), so the store's copies are frozen and nothing reads them anymore --
// pruning a table nobody reads is pointless upkeep on a store being retired
// wholesale. Only the Postgres-side prune remains.
export async function pruneHealthHistory(
  env: Env,
  overrides: {
    now?: () => number;
    retentionMs?: number;
    // The raw-checks prune is gated on the surface_checks rollup having
    // succeeded THIS tick -- the caller passes rollupDailyUptime's
    // `checks_rolled` through. The combined `rolled` flag is not enough: it
    // can be true off the daily-uptime aggregate alone, and deleting the raw
    // window without its own aggregate landed would orphan the day.
    pruneRawChecks?: boolean;
    ctx?: AppExecutionContext;
  } = {},
): Promise<Row> {
  const now = overrides.now || (() => Date.now());
  const cutoff = now() - (overrides.retentionMs || HISTORY_RETENTION_MS);
  if (overrides.pruneRawChecks === true) {
    // The prune follows the rows: deleting the store's raw window while Neon holds
    // the checks would drop nothing that matters, but deleting Neon's while D1
    // holds them would orphan the aggregate the gate above just wrote.
    const pruneSql = observationsRunner(env, overrides.ctx);
    if (pruneSql) await pruneChecksNeon(pruneSql, cutoff);
  }
  return { pruned: true, cutoff };
}

// The eight v440 pipeline inputs #8743 captures. A row is "pipeline-bearing"
// when ANY of them is present -- not all eight -- because zero and false are
// real readings on several of them and a subnet legitimately reads 0 on both
// TAO channels (netuid 8 does, on every block sampled for #8744). Requiring
// all eight would drop exactly the rows that make the disabled-vs-gated
// distinction visible.
const PIPELINE_INPUT_KEYS = [
  "tao_in_emission_tao",
  "excess_tao",
  "alpha_in_emission",
  "alpha_out_emission",
  "miner_burned_fraction",
  "emission_enabled",
  "subtoken_enabled",
  "first_emission_block",
] as const;

/**
 * Stamp #8744 provenance onto a snapshot row, or nothing at all.
 *
 * Returns an empty object rather than `{ pipeline_block: null }` when there is
 * nothing to stamp: the ingest's COALESCE(existing, excluded) backfill would
 * otherwise let a later degraded fire overwrite an earlier good height with a
 * null -- the same trap #8743 hit with `||` on the boolean columns.
 */
export function pipelineProvenance(
  economics: Row | null | undefined,
  chainState: Row | null | undefined,
): Row {
  if (!chainState) return {};
  const block = chainState.block;
  const hash = chainState.block_hash;
  if (!Number.isInteger(block) || typeof hash !== "string") return {};
  const bearing =
    economics != null &&
    PIPELINE_INPUT_KEYS.some(
      (key) => economics[key] !== undefined && economics[key] !== null,
    );
  if (!bearing) return {};
  return { pipeline_block: block, pipeline_block_hash: hash };
}

// Build one hourly batch of subnet_snapshots rows and write them to the store.
//
// IT USED TO DO TWO WRITES, AND THE SECOND ONE COULD ONLY FAIL. The Postgres
// mirror this was named for (#4832) POSTed to
// /api/v1/internal/subnet-snapshot-sync, which #9193 retired to its auth gate
// when the box was destroyed. The D1 write above it kept succeeding -- the
// table is healthy, 50,891 rows through 2026-08-07, and /api/v1/economics/trends
// serves the current day off it -- and then this function reported
// `{ synced: false, reason: "status_503" }` anyway, so writeSubnetSnapshot took
// its decline branch and recorded `subnet-snapshot: stale` on every hourly tick.
//
// 49 stale verdicts in the five days before this was fixed, and ZERO `ok`
// ones, about a lane whose data was never late. That is worse than a silent
// failure: it is a permanently-lit alarm on a working lane, which is how the
// #9301 rule says an alarm stops being read.
//
// The name went with the mirror. This is the one place the snapshot rows exist
// fully built, so it is the snapshot write boundary -- for one store now.
export async function writeSubnetSnapshotRows(
  env: Env,
  {
    profiles,
    economicsByNetuid,
    chainState,
    date,
    capturedAt,
    ctx,
  }: {
    ctx?: AppExecutionContext;
    profiles?: Row[];
    economicsByNetuid?: Map<unknown, Row>;
    /**
     * The artifact's top-level pinned-read provenance (#8744). Network-wide,
     * so it is stamped onto every row rather than looked up per subnet.
     */
    chainState?: Row | null;
    date?: string;
    capturedAt?: number;
  } = {},
): Promise<Row> {
  // The binding this actually needs, now that the Postgres POST is gone. The
  // old guard read DATA_API and SUBNET_SNAPSHOT_SYNC_SECRET -- neither of which
  // this function touches any more -- so on a deployment with the store binding
  // and no sync secret it would have declined with the write sitting right
  // there, ready to run.
  // Gated on a store, not on a binding (#10158). The write below goes through
  // observationsRunner, so this asks the same question the write does.
  if (!observationsRunner(env, ctx)) {
    return { synced: false, reason: "unavailable" };
  }
  if (!Array.isArray(profiles) || profiles.length === 0) {
    return { synced: false, reason: "no_profiles" };
  }
  const rows = profiles
    .filter((profile) => Number.isInteger(profile.netuid))
    .map((profile) => {
      const econ = economicsByNetuid?.get(profile.netuid) || {};
      return {
        netuid: profile.netuid,
        snapshot_date: date,
        completeness_score: profile.completeness_score ?? null,
        surface_count: profile.surface_count ?? null,
        endpoint_count: profile.endpoint_count ?? null,
        monitored_count: profile.monitored_endpoint_count ?? null,
        candidate_count: profile.candidate_count ?? null,
        validator_count: econ.validator_count ?? null,
        miner_count: econ.miner_count ?? null,
        // DB COLUMN, not a wire field: this row is written into
        // subnet_snapshots, whose column is still total_stake_tao (#8945
        // renames the published field, never the column). The READ moves
        // because the economics artifact now publishes total_stake_alpha.
        total_stake_tao: econ.total_stake_alpha ?? null,
        alpha_price_tao: econ.alpha_price_tao ?? null,
        emission_share: econ.emission_share ?? null,
        tao_in_pool_tao: econ.tao_in_pool_tao ?? null,
        alpha_in_pool: econ.alpha_in_pool ?? null,
        alpha_out_pool: econ.alpha_out_pool ?? null,
        subnet_volume_tao: econ.subnet_volume_tao ?? null,
        // #8743 v440 pipeline inputs. `?? null` rather than `|| null`
        // throughout: zero is a real measurement on both TAO channels (a
        // disabled subnet genuinely receives nothing) and `false` is a real
        // value for both flags, so `||` would erase the very rows worth
        // recording.
        tao_in_emission_tao: econ.tao_in_emission_tao ?? null,
        excess_tao: econ.excess_tao ?? null,
        alpha_in_emission: econ.alpha_in_emission ?? null,
        alpha_out_emission: econ.alpha_out_emission ?? null,
        miner_burned_fraction: econ.miner_burned_fraction ?? null,
        emission_enabled: econ.emission_enabled ?? null,
        subtoken_enabled: econ.subtoken_enabled ?? null,
        first_emission_block: econ.first_emission_block ?? null,
        // #8744 provenance. Stamped only where the row actually carries a
        // pipeline reading, which keeps the column's meaning exact: non-null
        // iff there is a pinned read behind this row's pipeline values. A
        // degraded refresh that captured some subnets and not others stays
        // self-describing row by row, and no row ever claims a height for
        // values that were never read.
        ...pipelineProvenance(econ, chainState),
        captured_at: capturedAt,
      };
    });
  if (!rows.length) return { synced: false, reason: "no_rows" };
  const snapshotSql = observationsRunner(env, ctx);
  if (!snapshotSql) return { synced: false, reason: "unavailable" };
  const write = upsertSubnetSnapshotsToNeon(
    snapshotSql,
    recordsOrEmpty(rows),
  ).then((r) => ({ ok: r.ok, reason: r.reason }));
  return write.then((result) =>
    // The write's own verdict is the lane's verdict, rather than being
    // discarded in favour of a second store's.
    result.ok
      ? { synced: true, rows: rows.length }
      : { synced: false, reason: String(result.reason ?? "write_failed") },
  );
}

interface WriteSubnetSnapshotOverrides {
  now?: () => number;
  /**
   * Declared as the real reader returns, not as `Promise<Row>`.
   *
   * `Row` has an index signature, so `.ok` and `.data` resolved to `unknown`
   * and every consumer added its own `as Row` on the way out -- while the
   * caller in workers/api.ts asserted the whole function on the way in
   * (#11339). `StorageReadResult` is a discriminated union, so `.ok` narrows
   * `.data` on its own.
   */
  readArtifact?: (env: ArtifactEnv, path: string) => Promise<StorageReadResult>;
  /** #9452 seams: the outcome reporting is the behaviour under test, so both
   * of its channels are injectable rather than reachable only against a real
   * D1 and a real PostHog token. */
  laneHealthDb?: LaneHealthDb;
  recordExceptionEvent?: typeof recordExceptionEvent;
  /** Needed to reach Neon: createPgSql returns the pooled connection through
   * ctx.waitUntil, so without one this lane has no store. */
  ctx?: AppExecutionContext;
}

// Daily growth snapshot (AI-4). Captures each subnet's structural maturity into
// subnet_snapshots, keyed on (netuid, UTC date). Fired from the hourly cron.
// `overrides.readArtifact` is injected from the Worker; the store binding this
// needs is reached through writeSubnetSnapshotRows below, which is the one
// place the snapshot rows exist fully built and therefore the write boundary.
/** This writer's lane name in `lane_health`, and on the self-health card. */
const SUBNET_SNAPSHOT_LANE = "subnet-snapshot";

/**
 * Report the outcome of one snapshot write (#9452).
 *
 * THE BUG THIS CLOSES: every decline below used to be a bare
 * `return { ok: false, reason }`, and the value was returned into the void --
 * `workers/api.entry.ts` discards what `scheduled` returns. So "the economics
 * source gave us nothing, and today's history was never written" and
 * "everything is fine" produced byte-identical telemetry: silence. A whole day
 * of `subnet_snapshots` went missing on 2026-08-01 -- all 129 subnets -- and
 * was found four days later by reading the table by hand.
 *
 * Two channels, for the reason src/lane-health.ts documents: PostHog is the
 * NOTIFICATION and can be dropped by someone else's quota, so the `lane_health`
 * row is the RECORD. The row is written on every run, healthy or not, because
 * a healthy snapshot lane's output is silence and silence is exactly what a
 * stopped one produces.
 *
 * `stale` rather than a bespoke verdict on failure: a day whose row never
 * landed genuinely leaves this lane behind, which is what the self-health
 * card's readers understand a non-ok lane to mean.
 *
 * Never throws -- see recordLaneVerdict, and the capture is caught here.
 */
async function reportSnapshotOutcome(
  env: Env,
  outcome: { ok: boolean; reason?: string; rows?: number },
  deps: WriteSubnetSnapshotOverrides,
): Promise<void> {
  const now = deps.now || (() => Date.now());
  await recordLaneVerdict(laneHealthStore(env, deps.laneHealthDb), {
    lane: SUBNET_SNAPSHOT_LANE,
    verdict: outcome.ok ? "ok" : "stale",
    // The write either happened for this run or it did not; there is no
    // meaningful "how far behind" to report from inside a single run, and
    // inventing one would put a fabricated number in the column triage reads.
    age_ms: null,
    detail: outcome.ok ? null : (outcome.reason ?? "unknown"),
    checked_at: now(),
  });
  if (outcome.ok) return;
  const record = deps.recordExceptionEvent ?? recordExceptionEvent;
  await record(env, {
    error: new Error(
      `subnet snapshot write declined: ${outcome.reason ?? "unknown"} -- ` +
        "today's row was not written, so the daily series has a hole",
    ),
    route: "subnet-snapshot-write",
    errorCode: "stale_lane",
  }).catch(() => false);
}

export async function writeSubnetSnapshot(
  env: Env,
  overrides: WriteSubnetSnapshotOverrides = {},
): Promise<Row> {
  // Every `return { ok: false, ... }` below routes through here first, so a
  // decline cannot be added later that forgets to report itself.
  const decline = async (reason: string, extra: Row = {}): Promise<Row> => {
    await reportSnapshotOutcome(env, { ok: false, reason }, overrides);
    return { ok: false, reason, ...extra };
  };
  const now = overrides.now || (() => Date.now());
  const readArtifact = overrides.readArtifact;
  if (typeof readArtifact !== "function") {
    return decline("unavailable");
  }
  const profilesResult = await readArtifact(env, "/metagraph/profiles.json");
  if (!profilesResult?.ok) return decline("profiles_unavailable");
  const profiles: Row[] = Array.isArray(
    recordOrNull(profilesResult.data)?.profiles,
  )
    ? recordsOrEmpty(recordOrNull(profilesResult.data)?.profiles)
    : [];
  if (!profiles.length) return decline("no_profiles");

  const capturedAt = now();
  const identityArgs = { profiles, now: capturedAt };
  const identityHistory = await recordSubnetIdentityChanges(env, identityArgs);
  // Per-subnet economics for the time series (#1307). Best-effort: a missing
  // economics artifact just leaves those columns null (structural trajectory
  // still records).
  let economicsResult: StorageReadResult | null;
  try {
    economicsResult = await readArtifact(env, "/metagraph/economics.json");
  } catch {
    economicsResult = null;
  }
  const economics = economicsResult?.ok
    ? recordOrNull(economicsResult.data)
    : null;
  const economicsByNetuid = new Map<unknown, Row>(
    recordsOrEmpty(economics?.subnets).map((row) => [row.netuid, row]),
  );

  const date = new Date(capturedAt).toISOString().slice(0, 10);
  // D1 write retired (2026-07-16, item 2 of the D1->Postgres cleanup):
  // writeSubnetSnapshotRows (called unconditionally, right above) is the sole
  // writer -- METAGRAPH_SUBNET_SNAPSHOTS_SOURCE flipped
  // to "postgres" in wrangler.jsonc confirms Postgres already holds the full
  // history (see that flag's own header comment for the verification
  // writeup). Postgres's own handleSubnetSnapshotSync
  // (workers/data-api.ts) replicates the exact same COALESCE(existing,
  // excluded) backfill semantics the retired D1 upsert used to apply here --
  // the structural columns + captured_at stay owned by the first same-day
  // fire, and NULL economics columns backfill on a later fire without a
  // later NULL ever wiping an earlier fire's good value.
  const syncResult = await writeSubnetSnapshotRows(env, {
    profiles,
    economicsByNetuid,
    // #8744: top-level on the artifact, not per subnet -- one
    // state_queryStorageAt produced every row, so they cannot disagree.
    chainState: recordOrNull(economics?.chain_state),
    date,
    capturedAt,
    ctx: overrides.ctx,
  });
  const rows = profiles.filter((profile) =>
    Number.isInteger(profile.netuid),
  ).length;
  if (!rows) {
    return decline("no_rows", { identity_history: identityHistory });
  }
  if (!syncResult.synced) {
    return decline(String(syncResult.reason ?? "sync_declined"), {
      identity_history: identityHistory,
    });
  }
  await reportSnapshotOutcome(env, { ok: true, rows }, overrides);
  return {
    ok: true,
    date,
    rows,
    identity_history: identityHistory,
  };
}
