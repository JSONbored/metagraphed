// The authorization-server metadata's `agent_auth` block, the JWT grants and
// the JWKS location, published only while the flow can complete a claim.
import {
  AGENT_AUTH_CLAIM_GRANT,
  AGENT_AUTH_ISSUER,
  AGENT_AUTH_JWT_GRANT,
  isAgentAuthReady,
  type AgentAuthEnv,
} from "./agent-auth.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";

// Discovery may briefly lag a readiness change; credential issuance still
// checks the live bindings and private schema on every request.
//
// The metadata document is also the platform's health check, so no request
// waits on the store for long: a request waits at most PROBE_WAIT_MS for a
// probe, then answers with the last known readiness (false before the
// first), and the one probe in flight goes on in the background. A probe
// that has not answered by PROBE_DEADLINE_MS counts as unready, and its late
// answer is dropped. A ttl counts from the probe's completion, never from its
// start, so a slow probe cannot leave every later request waiting on it.
const READY_TTL_MS = 30_000;
const UNREADY_TTL_MS = 5_000;
const PROBE_WAIT_MS = 1_000;
const PROBE_DEADLINE_MS = 10_000;
const READINESS_CONFIGURATION = [
  "AGENT_AUTH_STORE",
  "AUTHMD_SIGNING_JWK",
  "AUTHMD_SIGNING_SEED",
  "AGENT_AUTH_RATE_LIMITER",
  "GITHUB_OAUTH_CLIENT_ID",
  "GITHUB_OAUTH_CLIENT_SECRET",
  "DATA_API",
  "API_KEY_LOOKUP_INTERNAL_TOKEN",
] as const satisfies readonly (keyof AgentAuthEnv)[];
type ReadinessConfiguration = Pick<
  AgentAuthEnv,
  (typeof READINESS_CONFIGURATION)[number]
>;
type ReadinessEntry = {
  configuration: ReadinessConfiguration;
  /** The last probe's answer; undefined until one completes. */
  ready: boolean | undefined;
  /** When `ready` goes stale: its probe's completion plus its ttl. */
  expiresAt: number;
  /** The one probe in flight for this configuration, if any, and when it
   * started. */
  probe: Promise<boolean> | undefined;
  probeStartedAt: number;
};
let readinessCache: ReadinessEntry | undefined;
registerModuleStateReset("src/agent-auth-discovery.ts", () => {
  readinessCache = undefined;
});

/** `promise`, or `fallback` once `ms` pass first. */
function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([promise, bound]).finally(() => clearTimeout(timer));
}

/** Start the configuration's probe; only that probe's completion, and only
 * while it is still the entry's, records an answer. */
function startProbe(entry: ReadinessEntry, env: AgentAuthEnv) {
  // isAgentAuthReady answers false for every failure; it never rejects.
  const probe: Promise<boolean> = within(
    isAgentAuthReady(env),
    PROBE_DEADLINE_MS,
    false,
  ).then((ready) => {
    if (entry.probe === probe) {
      entry.ready = ready;
      entry.expiresAt = Date.now() + (ready ? READY_TTL_MS : UNREADY_TTL_MS);
      entry.probe = undefined;
    }
    return ready;
  });
  entry.probe = probe;
  entry.probeStartedAt = Date.now();
  return probe;
}

/** One bounded entry coalesces probes without retaining old configurations. */
async function discoveryReady(env: AgentAuthEnv): Promise<boolean> {
  const previous = readinessCache;
  let entry: ReadinessEntry;
  if (
    previous &&
    READINESS_CONFIGURATION.every(
      (key) => previous.configuration[key] === env[key],
    )
  ) {
    entry = previous;
  } else {
    // A new configuration keeps nothing of the old one's answer.
    entry = {
      configuration: Object.fromEntries(
        READINESS_CONFIGURATION.map((key) => [key, env[key]]),
      ) as ReadinessConfiguration,
      ready: undefined,
      expiresAt: 0,
      probe: undefined,
      probeStartedAt: 0,
    };
    readinessCache = entry;
  }
  if (entry.ready !== undefined && Date.now() < entry.expiresAt) {
    return entry.ready;
  }
  // A probe past its deadline is dropped here too, not only by its own
  // timer: a runtime that never resumes a request's leftover promise would
  // otherwise leave it in flight, and the answer stale, for good.
  if (entry.probe && Date.now() - entry.probeStartedAt >= PROBE_DEADLINE_MS) {
    entry.probe = undefined;
  }
  const known = entry.ready ?? false;
  return within(entry.probe ?? startProbe(entry, env), PROBE_WAIT_MS, known);
}

/** Publish registration only after the key and private migration are usable. */
export async function augmentAgentAuthDiscovery(
  request: Request,
  response: Response,
  env: AgentAuthEnv,
): Promise<Response> {
  if (
    request.method !== "GET" ||
    response.status !== 200 ||
    !(await discoveryReady(env))
  ) {
    return response;
  }
  const metadata: unknown = await response
    .clone()
    .json()
    .catch(() => null);
  if (
    !metadata ||
    typeof metadata !== "object" ||
    Array.isArray(metadata) ||
    (metadata as Record<string, unknown>).issuer !== AGENT_AUTH_ISSUER
  ) {
    return response;
  }
  const document = metadata as Record<string, unknown>;
  const grants = Array.isArray(document.grant_types_supported)
    ? document.grant_types_supported.filter(
        (grant): grant is string => typeof grant === "string",
      )
    : [];
  const endpoint = (path: string) => `${AGENT_AUTH_ISSUER}${path}`;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("etag");
  headers.set("cache-control", "no-store");
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(
    JSON.stringify({
      ...document,
      jwks_uri: endpoint("/oauth/jwks"),
      grant_types_supported: [
        ...new Set([...grants, AGENT_AUTH_CLAIM_GRANT, AGENT_AUTH_JWT_GRANT]),
      ],
      agent_auth: {
        skill: endpoint("/auth.md"),
        identity_endpoint: endpoint("/agent/register"),
        claim_endpoint: endpoint("/agent/claim"),
        // register_uri is the discovery alias used by older Auth.md scanners.
        register_uri: endpoint("/agent/register"),
        identity_types_supported: ["service_auth"],
        service_auth: {
          claim_required: true,
          post_claim_scopes: ["profile"],
        },
      },
    }),
    { status: response.status, headers },
  );
}
