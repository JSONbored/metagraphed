/**
 * Shared attribution and the account credential for explicitly requested
 * production qualification. Both go to the production origin only, and a
 * redirect is an error, so neither can follow one to another origin.
 */
export function mcpProbeRequest(
  endpoint: string,
  probe:
    | "mcp-conformance"
    | "operation-latency"
    | "cross-surface-values"
    | "adversarial-surface",
  token = process.env.MCP_PROBE_TOKEN,
  apiKey = process.env.MCP_PROBE_API_KEY,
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
  // Endpoint overrides must never receive the production probe credential.
  if (target.origin === "https://api.metagraph.sh") {
    if (target.username || target.password) {
      throw new Error("MCP probe endpoints must not contain credentials.");
    }
    const proof = token?.trim();
    if (!proof) {
      throw new Error(
        "MCP_PROBE_TOKEN is required for production qualification; refusing unmarked probe traffic.",
      );
    }
    // /mcp requires an account (#12592): the probe token only labels the
    // analytics event, so without an account credential every call is the
    // 401 sign-in challenge, which reads as an invalid token rather than as
    // a probe that was never given one.
    const key = apiKey?.trim();
    if (!key) {
      throw new Error(
        "MCP probe credential not configured: MCP_PROBE_API_KEY (an mg_ API key) is required, " +
          "because /mcp answers every unauthenticated call with a 401 sign-in challenge.",
      );
    }
    headers["x-metagraph-probe"] = probe;
    headers["x-metagraph-probe-token"] = proof;
    headers.authorization = `Bearer ${key}`;
  }
  // A redirect must not forward the proof to another origin.
  return { headers, redirect: "error" };
}
