// Shared attribution and the client credential for explicitly requested
// production qualification.
//
// /mcp requires an authenticated caller (#12592). `MCP_PROBE_TOKEN` only labels
// a probe's analytics event; it never authenticated anything, so every probe
// call was the 401 sign-in challenge, which reads as `invalid_token`. The
// probe authenticates as a deployment-declared client-credentials client
// (src/oauth-client-credentials.ts): one `/oauth/token` exchange at start-up,
// then the bearer on every request. Both the client secret and the bearer go
// to the production origin only, and a redirect is an error, so neither can
// follow one to another origin.

export type McpProbe =
  | "mcp-conformance"
  | "operation-latency"
  | "cross-surface-values"
  | "adversarial-surface";

const PRODUCTION_ORIGIN = "https://api.metagraph.sh";

/** The bearer `prepareMcpProbe` obtained, for this process's requests. */
let preparedBearer: string | undefined;

type ProbeEnv = Record<string, string | undefined>;

function isProduction(target: URL): boolean {
  if (target.origin !== PRODUCTION_ORIGIN) return false;
  if (target.username || target.password) {
    throw new Error("MCP probe endpoints must not contain credentials.");
  }
  return true;
}

/** RFC 6749 2.3.1: each half form-encoded before the Basic encoding. */
function basicAuthorization(clientId: string, clientSecret: string): string {
  const form = (value: string) =>
    encodeURIComponent(value).replace(/%20/g, "+");
  return `Basic ${btoa(`${form(clientId)}:${form(clientSecret)}`)}`;
}

/**
 * Exchange the declared client's credentials for a bearer, once, before the
 * sweep makes any request. Off the production origin this does nothing: an
 * endpoint override never receives a production credential.
 *
 * Fails by name, before any probe request: a missing proof, a missing client
 * id or secret, or a token endpoint that refuses (its OAuth error code, such
 * as `invalid_client` while the client is not yet declared).
 */
export async function prepareMcpProbe(
  endpoint: string,
  env: ProbeEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  preparedBearer = undefined;
  const target = new URL(endpoint);
  if (!isProduction(target)) return;
  if (!env.MCP_PROBE_TOKEN?.trim()) {
    throw new Error(
      "MCP_PROBE_TOKEN is required for production qualification; refusing unmarked probe traffic.",
    );
  }
  const clientId = env.MCP_PROBE_CLIENT_ID?.trim();
  const clientSecret = env.MCP_PROBE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    throw new Error(
      "MCP probe credential not configured: MCP_PROBE_CLIENT_ID and MCP_PROBE_CLIENT_SECRET " +
        "(a deployment-declared client-credentials client) are required, because /mcp answers " +
        "every unauthenticated call with a 401 sign-in challenge.",
    );
  }
  const response = await fetchImpl(`${PRODUCTION_ORIGIN}/oauth/token`, {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: basicAuthorization(clientId, clientSecret),
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams({ grant_type: "client_credentials" }).toString(),
  });
  let body: Record<string, unknown> = {};
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    // A body that is not JSON is reported by status alone.
  }
  const token = body.access_token;
  if (!response.ok || typeof token !== "string" || token === "") {
    const code = typeof body.error === "string" ? body.error : "no token";
    throw new Error(
      `MCP probe token exchange refused: ${response.status} ${code} for client "${clientId}".`,
    );
  }
  preparedBearer = token;
}

/** The headers every probe request carries; the credential only to production. */
export function mcpProbeRequest(
  endpoint: string,
  probe: McpProbe,
  token = process.env.MCP_PROBE_TOKEN,
  bearer: string | undefined = preparedBearer,
): Pick<RequestInit, "headers" | "redirect"> {
  const target = new URL(endpoint);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-11-25",
    "user-agent":
      probe === "mcp-conformance"
        ? "metagraphed-conformance/1"
        : `metagraphed-${probe}/1`,
  };
  if (isProduction(target)) {
    const proof = token?.trim();
    if (!proof) {
      throw new Error(
        "MCP_PROBE_TOKEN is required for production qualification; refusing unmarked probe traffic.",
      );
    }
    if (!bearer) {
      throw new Error(
        "MCP probe credential not configured: no client-credentials bearer; " +
          "prepareMcpProbe must exchange MCP_PROBE_CLIENT_ID and MCP_PROBE_CLIENT_SECRET first.",
      );
    }
    headers["x-metagraph-probe"] = probe;
    headers["x-metagraph-probe-token"] = proof;
    headers.authorization = `Bearer ${bearer}`;
  }
  // A redirect must not forward the proof or the bearer to another origin.
  return { headers, redirect: "error" };
}
