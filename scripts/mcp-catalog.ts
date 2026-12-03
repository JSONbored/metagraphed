// The server's whole tool catalog, listed once for every live MCP probe.
//
// The bare /mcp is the discovery profile: tools/list there names only the four
// discovery tools (search_tools, get_more_tools, invoke_tool, invoke_read_tool),
// and get_more_tools tells a caller to ask `?catalog=full` for the rest
// (src/mcp-server.ts `mcpProfileForUrl`). A probe that lists the bare endpoint
// therefore sees four tools and reports on four, which is how the conformance
// run and the latency sweep each came to cover only the discovery tools while
// staying green. Profiles filter listing only, never dispatch, so a tool listed here
// can be called on either URL.
import { mcpProbeRequest, type McpProbe } from "./mcp-probe-request.ts";

// Live MCP JSON-RPC payloads. Same `Row` precedent as scripts/lib.ts: an
// unexpected shape is what a probe exists to surface.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

/** The same server's full catalog, as get_more_tools instructs a caller to ask for it. */
export function catalogEndpoint(endpoint: string): string {
  const url = new URL(endpoint);
  url.searchParams.set("catalog", "full");
  return url.toString();
}

/** The two bridges: they invoke targets, and are not targets themselves. */
export const BRIDGE_TOOLS: ReadonlySet<string> = new Set([
  "invoke_tool",
  "invoke_read_tool",
]);

/**
 * A tool a probe may call unprompted: annotated read-only, and not a bridge.
 * Anything not marked `readOnlyHint: true` is a write as far as a probe is
 * concerned, so a missing annotation keeps a tool out rather than in.
 */
export function isCallableReadTool(tool: Row): boolean {
  if (BRIDGE_TOOLS.has(String(tool.name))) return false;
  return (tool.annotations as Row | undefined)?.readOnlyHint === true;
}

/**
 * Who is asking: a probe name, whose headers and credential
 * `mcpProbeRequest` sets, or the caller's own request headers (the live
 * smoke's API key). Either way the bearer never follows a redirect.
 */
export type McpRequester =
  McpProbe | ((url: string) => Pick<RequestInit, "headers" | "redirect">);

function requestFor(
  url: string,
  requester: McpRequester,
): Pick<RequestInit, "headers" | "redirect"> {
  if (typeof requester === "string") return mcpProbeRequest(url, requester);
  return { ...requester(url), redirect: "error" };
}

export interface McpRpcOptions {
  fetchImpl?: typeof fetch;
  /** Per request; the abort is the probe's timeout. */
  timeoutMs?: number;
  /** Rate-limited answers retried with linear backoff before one is returned. */
  rateLimitRetries?: number;
  backoffMs?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let rpcId = 0;

/**
 * Whether an answer says "asked too fast" rather than anything about the tool.
 *
 * Two layers say it. The endpoint refuses the request itself (`Too many MCP
 * requests`), and a tool behind it can refuse on its own budget with a coded
 * tool error -- `data_rate_limited` (the data tier), `rate_limited` (the
 * runtime-API reads), `graphql_rate_limited`. The 2026-12-03 sweep reported
 * get_subnet_lease_history as declined on `data_rate_limited`: the second
 * layer, read as a verdict on the tool because only the first was retried.
 */
export function rateLimitedAnswer(body: Row | null | undefined): boolean {
  if (/Too many MCP requests/i.test(String(body?.error?.message ?? "")))
    return true;
  const code = body?.result?.isError
    ? body.result.structuredContent?.error?.code
    : undefined;
  return typeof code === "string" && /(^|_)rate_limited$/.test(code);
}

/** One JSON-RPC request under the probe's headers, timeout and rate-limit backoff. */
export async function mcpRpc(
  url: string,
  requester: McpRequester,
  method: string,
  params: Row,
  {
    fetchImpl = fetch,
    timeoutMs = 30000,
    rateLimitRetries = 4,
    backoffMs = 2000,
  }: McpRpcOptions = {},
): Promise<Row> {
  for (let attempt = 0; ; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let body: Row;
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        ...requestFor(url, requester),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: (rpcId += 1),
          method,
          params,
        }),
        signal: controller.signal,
      });
      body = (await res.json()) as Row;
    } finally {
      clearTimeout(timer);
    }
    // A rate-limited call is not a result. Retrying rather than reporting it is
    // what keeps "this tool is broken" out of the same bucket as "we asked too
    // fast" -- the one distinction a probe's report must not lose.
    if (rateLimitedAnswer(body) && attempt < rateLimitRetries) {
      await sleep(backoffMs * (attempt + 1));
      continue;
    }
    return body;
  }
}

/**
 * Every tool in the full catalog of the server at `endpoint`, following
 * tools/list pagination. `endpoint` is the server's MCP URL as configured;
 * the catalog parameter is added here, so no caller can list the bare
 * discovery profile by forgetting it.
 */
export async function listCatalogTools(
  endpoint: string,
  requester: McpRequester,
  { spacingMs = 0, ...options }: McpRpcOptions & { spacingMs?: number } = {},
): Promise<Row[]> {
  const url = catalogEndpoint(endpoint);
  const tools: Row[] = [];
  let cursor: string | undefined;
  do {
    const body = await mcpRpc(
      url,
      requester,
      "tools/list",
      cursor ? { cursor } : {},
      options,
    );
    if (body?.error) {
      throw new Error(`tools/list failed: ${JSON.stringify(body.error)}`);
    }
    for (const tool of (body?.result?.tools ?? []) as Row[]) tools.push(tool);
    cursor = body?.result?.nextCursor ?? undefined;
    if (cursor) await sleep(spacingMs);
  } while (cursor);
  return tools;
}
