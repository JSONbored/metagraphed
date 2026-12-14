// Do the MCP responses we SERVE match the outputSchemas we PUBLISH? (#9879)
//
// The REST half of this question has been answered out of band since #9141
// (scripts/check-response-conformance.ts, scheduled daily). The MCP half was
// not answered anywhere. `validate:mcp` runs in CI against a hermetic harness
// and reports, honestly, that it cannot finish the job:
//
//   MCP response coverage: 209/225 tools validated against a real response;
//   97 validated over empty collections, so their item shapes rely on the
//   production sweep.
//
// That sweep (the opt-in `smoke:mcp`, since retired) was never scheduled. So CI
// said "something else checks these" and nothing did -- an unexercised check
// reporting success, which is the exact failure the coverage line was written
// to avoid.
//
// WHAT THIS CATCHES THAT THE HERMETIC GATE CANNOT. A tool answering
// `{items: []}` satisfies its outputSchema completely: every declared property
// of `items[]` is vacuously fine because there are no items. Only production
// has the rows. #9884 is the worked example -- deriving MCP schemas from route
// schemas made row objects strict, and 25 tools began failing their own
// published schema the moment a caller used the `fields` parameter they
// advertise. CI stayed green throughout, because the harness serves no rows to
// project.
//
// SO THE PROJECTED PATH IS SWEPT TOO, not just the plain one. Each
// `fields`-capable tool is called twice: once whole, then again projected onto
// a field name taken off its own first response.
//
// A SCHEMA VIOLATION FAILS THIS CHECK. A SUSPECT flag never does: each
// validated answer's row set is also run through the shape triage the retired
// smoke sweep kept (scripts/mcp-row-shape.ts: EMPTY, ALL_NULL, UNIFORM), a
// deliberately noisy list that needs a person to confirm each line. "The
// response does not match the schema we publish" needs no judgement to
// confirm, so it is an error rather than a flag.
//
// THE WHOLE CATALOG, NOT THE SURFACE A CLIENT IS FIRST SHOWN. /mcp lists only
// the four discovery tools (search_tools, get_more_tools, invoke_tool,
// invoke_read_tool) to a caller that has not asked for the full catalog, and
// this check validated exactly those four on 2026-12-03 (run 47122526319) and
// reported success. It now follows get_more_tools' own instruction --
// tools/list at ?catalog=full -- checks that catalog against the count
// get_more_tools states, and calls every read tool through invoke_read_tool,
// the bridge a discovery-profile client actually uses. COVERAGE IS A FLOOR:
// every catalogued read tool is validated or named in SKIPPED_READ_TOOLS with
// its reason, and anything else fails the run by name.
import { mcpProbeRequest, prepareMcpProbe } from "./mcp-probe-request.ts";
import { BRIDGE_TOOLS, listCatalogTools, mcpRpc } from "./mcp-catalog.ts";
import { findFirstRowArray, flagRows, formatFlags } from "./mcp-row-shape.ts";
import { Ajv2020 } from "ajv/dist/2020.js";

// Live MCP JSON-RPC payloads, read for reporting. Same `Row` precedent as
// scripts/lib.ts: an unexpected shape is what
// this exists to surface, so typing each hop through `unknown` would force a
// cast at every `?.` for no real safety.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

import {
  buildToolArguments,
  projectableFieldFrom,
  projectionArgumentFor,
} from "./mcp-tool-arguments.ts";
import { addAjvFormats } from "./lib/ajv-formats.ts";

const ENDPOINT =
  process.env.MCP_CONFORMANCE_ENDPOINT || "https://api.metagraph.sh/mcp";

/**
 * Read tools this sweep deliberately does not call, each with its reason. The
 * one place a read tool may go unvalidated, so every entry is a standing
 * admission and the list is meant to shrink. Held both ways at run time: an
 * entry that no longer names a catalogued read tool fails the run as stale.
 */
export const SKIPPED_READ_TOOLS: ReadonlyMap<string, string> = new Map([
  [
    "get_more_tools",
    "declares no outputSchema; it is called directly at start-up instead, where the catalog is held to the tool count it states",
  ],
  [
    "list_surface_credentials",
    "binds to a person's account: mcpToolPermittedForClient refuses it to every client-credentials caller, which is what this probe is",
  ],
  [
    "get_webhook_subscription",
    "looks up one subscription by the id its creator holds, and there is no way to enumerate them; the probe owns none, so `not_found` is the correct answer, and making one to read back would be a write",
  ],
  [
    "get_alert_trigger",
    "needs the id and the owner_token returned when a trigger was created, and answers a wrong token as it answers a missing id; the probe owns no trigger, so the call is refused (`bad_request`), and making one would be a write",
  ],
  [
    "ask",
    "answers with a model call behind the AI layer's own rate limit, so each run would spend inference, and the call outlasts REQUEST_TIMEOUT_MS (31.6 s against 30 s on 2026-12-03)",
  ],
]);

/** Bounds: one call in flight (the endpoint rate-limits per client), each under REQUEST_TIMEOUT_MS. */
export const MAX_IN_FLIGHT = 1;
// Serial, and spaced. The endpoint rate-limits per CLIENT, not per tool: a
// first pass at concurrency 2 turned 34 healthy tools into
// `-32600 Too many MCP requests`, a parallel sweep manufacturing failures that
// read exactly like real defects (the retired smoke sweep recorded the same
// finding). ~1.6s is the measured floor.
const CALL_SPACING_MS = Number(process.env.MCP_CONFORMANCE_SPACING_MS ?? 1600);

const RATE_LIMIT_RETRIES = 4;
const RATE_LIMIT_BACKOFF_MS = 2000;
const REQUEST_TIMEOUT_MS = 30000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface ConformanceViolation {
  tool: string;
  /** "plain" or "projected" -- which of the two calls failed. */
  call: string;
  path: string;
  message: string;
}

function rpc(method: string, params: Row): Promise<Row> {
  return mcpRpc(ENDPOINT, "mcp-conformance", method, params, {
    timeoutMs: REQUEST_TIMEOUT_MS,
    rateLimitRetries: RATE_LIMIT_RETRIES,
    backoffMs: RATE_LIMIT_BACKOFF_MS,
  });
}

/**
 * Every tool in the live server's full catalog: the one listing every probe
 * shares (scripts/mcp-catalog.ts), since the bare endpoint lists only the
 * discovery tools to a client that has not asked for more.
 */
export function listLiveTools(): Promise<Row[]> {
  return listCatalogTools(ENDPOINT, "mcp-conformance", {
    timeoutMs: REQUEST_TIMEOUT_MS,
    rateLimitRetries: RATE_LIMIT_RETRIES,
    backoffMs: RATE_LIMIT_BACKOFF_MS,
    spacingMs: CALL_SPACING_MS,
  });
}

function ajv() {
  const instance = new Ajv2020({
    strict: false,
    allErrors: true,
    validateFormats: true,
  });
  // Same cast as scripts/check-response-conformance.ts: ajv-formats' CJS
  // default export has no call signature under this module resolution.
  addAjvFormats(instance);
  return instance;
}

/**
 * Validate one structured result against one outputSchema.
 *
 * Exported for the unit test: the transport is the part that needs production,
 * the comparison is not, and a comparison nobody can test offline is a
 * comparison nobody checks.
 */
export function violationsFor(
  schema: Row,
  structured: unknown,
  tool: string,
  call: string,
): ConformanceViolation[] {
  const validate = ajv().compile(schema);
  if (validate(structured)) return [];
  return (validate.errors ?? []).map((error) => ({
    tool,
    call,
    path: error.instancePath || "(root)",
    message: error.message ?? "failed validation",
  }));
}

// Keep the published examples in the sweep. These additional reads exercise
// fields that can legitimately be empty in an example. Check immutable facts
// or a structural invariant, never a moving price, rank or account balance.
const LOGGED_TX =
  "0xd7fffe6b066dd8db24d6d2e43c56197f0bc872ad1b5b717f56ec3463fdd2b8c6";

interface PositiveControl {
  args: Row;
  expectation: string;
  matches: (data: Row) => boolean;
}

export const POSITIVE_CONTROLS = new Map<string, PositiveControl>([
  [
    "get_subnet_treasury",
    {
      args: { netuid: 66 },
      expectation: "reviewed SN66 evidence with a pinned commit and payouts",
      matches: (data) =>
        data.netuid === 66 &&
        data.readings?.some(
          (row: Row) =>
            row.review_state === "reviewed" &&
            row.found === true &&
            /^[a-f0-9]{40}$/.test(row.evidence?.read_at_sha) &&
            row.miner_payouts?.epochs?.length > 0,
        ),
    },
  ],
  [
    "get_evm_transaction",
    {
      args: { hash: LOGGED_TX },
      expectation: "finalized EVM timestamp, receipt and ordered logs",
      matches: (data) =>
        data.hash === LOGGED_TX &&
        data.observed_at === 1797286536000 &&
        data.gas_used != null &&
        data.log_count === 3 &&
        data.logs?.map((log: Row) => log.event_index).join(",") ===
          "185,186,187",
    },
  ],
  [
    "get_extrinsic",
    {
      args: { ref: "9722595-9" },
      expectation: "the SN92 swap at event 344 and the full pallet event set",
      matches: (data) =>
        data.extrinsic?.block_number === 9722595 &&
        data.extrinsic.extrinsic_index === 9 &&
        data.events?.length === 6 &&
        data.chain_events_truncated === false &&
        data.chain_events?.length === 11 &&
        data.chain_events?.some(
          (event: Row) =>
            event.event_index === 344 &&
            event.pallet === "SubtensorModule" &&
            event.method === "ColdkeySwapped",
        ),
    },
  ],
  [
    "get_chain_calls",
    {
      args: { group_by: "module_function", limit: 5 },
      expectation: "populated module and function breakdown",
      matches: (data) =>
        data.group_by === "module_function" &&
        data.calls?.some(
          (row: Row) => row.call_module && row.call_function && row.count > 0,
        ),
    },
  ],
]);

export interface CallEvidence {
  tool: string;
  call: string;
  outcome:
    | "validated"
    | "control_failure"
    | "schema_violation"
    | "declined"
    | "transport_error"
    | "undocumented"
    | "no_schema";
  /** Includes the transport's inter-call throttle; not an origin latency percentile. */
  elapsedMs?: number;
  jsonBytes?: number;
  errorCode?: string;
  /**
   * A decline's own words, bounded. A decline with no code was otherwise
   * unclassifiable after the run: `list_endpoints` declined once with no code
   * and answered on every later call, and nothing said why.
   */
  message?: string;
}

const DECLINE_MESSAGE_CHARS = 240;

/** The message a declined answer carried, from either layer, bounded. */
export function declineMessage(body: Row): string | undefined {
  const content = body.result?.content;
  const text =
    body.error?.message ??
    body.result?.structuredContent?.error?.message ??
    (Array.isArray(content) ? content[0]?.text : undefined);
  if (typeof text !== "string" || text.trim() === "") return undefined;
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > DECLINE_MESSAGE_CHARS
    ? `${flat.slice(0, DECLINE_MESSAGE_CHARS)}…`
    : flat;
}

export interface ConformanceReport {
  calls: CallEvidence[];
  transportFailures: string[];
  checked: number;
  projectionChecked: number;
  projectionUnexercised: string[];
  declined: string[];
  undocumented: string[];
  violations: ConformanceViolation[];
  /** Tools the full catalog lists. */
  catalogued: number;
  /** The tool count get_more_tools states, or null when it stated none. */
  statedCount: number | null;
  /** Catalogued read tools: the floor's population, before the skip list. */
  readTools: number;
  /** Write-capable tools: listed, never called by a qualification probe. */
  writeTools: string[];
  /** Read tools skipped by SKIPPED_READ_TOOLS, with the reason. */
  skipped: string[];
  /** Read tools neither validated nor skipped, with what happened: each fails the run. */
  uncovered: string[];
  /** Catalog-level failures: a short catalog, a stale skip entry. */
  catalogFailures: string[];
  /**
   * Validated answers whose row set has a suspect shape (EMPTY, ALL_NULL,
   * UNIFORM), one line per tool. A triage list for a person to confirm: it
   * never fails the run.
   */
  suspect: string[];
}

/**
 * Exported so the tripwire pre-flight (#10789) sweeps production through the
 * SAME transport, spacing and rate-limit backoff this check uses. Two sweeps
 * with two call paths would differ on retries first and on results eventually.
 */
export async function callTool(name: string, args: Row): Promise<Row> {
  try {
    return await rpc("tools/call", { name, arguments: args });
  } finally {
    await sleep(CALL_SPACING_MS);
  }
}

/** One read tool, called the way a discovery-profile client calls it. */
export async function callReadTool(name: string, args: Row): Promise<Row> {
  return callTool("invoke_read_tool", { name, arguments: args });
}

/** The tool count get_more_tools states ("225 tools are available"), or null. */
export function statedToolCount(structured: Row | null): number | null {
  const match = /(\d+) tools are available/.exec(
    String(structured?.message ?? ""),
  );
  return match ? Number(match[1]) : null;
}

/** The tool's structured result, or null when it declined. */
export function structuredOf(body: Row): Row | null {
  if (body?.error) return null;
  if (body?.result?.isError) return null;
  const structured = body?.result?.structuredContent;
  return structured && typeof structured === "object" ? structured : null;
}

export async function run({
  listTools = () => listLiveTools(),
  call = callReadTool,
  discover = async () => structuredOf(await callTool("get_more_tools", {})),
  skip = SKIPPED_READ_TOOLS,
  onResult,
  controls = new Map<string, PositiveControl>(),
}: {
  controls?: ReadonlyMap<string, PositiveControl>;
  /** The full catalog. */
  listTools?: () => Promise<Row[]>;
  /** One read tool, through invoke_read_tool. */
  call?: (name: string, args: Row) => Promise<Row>;
  /** get_more_tools' structured answer. */
  discover?: () => Promise<Row | null>;
  skip?: ReadonlyMap<string, string>;
  onResult?: (evidence: CallEvidence) => void;
} = {}): Promise<ConformanceReport> {
  const stated = statedToolCount(await discover());
  const tools = await listTools();
  const report: ConformanceReport = {
    calls: [],
    transportFailures: [],
    checked: 0,
    projectionChecked: 0,
    projectionUnexercised: [],
    declined: [],
    undocumented: [],
    violations: [],
    catalogued: tools.length,
    statedCount: stated,
    readTools: 0,
    writeTools: [],
    skipped: [],
    uncovered: [],
    catalogFailures: [],
    suspect: [],
  };
  // A catalog shorter than the server says it holds is a sweep that cannot
  // see part of what it should check; and with no stated count there is
  // nothing to hold the catalog to, which is a failure too, never a pass.
  if (stated === null) {
    report.catalogFailures.push(
      "get_more_tools stated no tool count, so the catalog cannot be held to one",
    );
  } else if (tools.length !== stated) {
    report.catalogFailures.push(
      `the full catalog lists ${tools.length} tools but get_more_tools states ${stated}`,
    );
  }

  const record = (evidence: CallEvidence) => {
    report.calls.push(evidence);
    onResult?.(evidence);
  };
  // Each request gets its own receipt. A timeout must fail the run without
  // discarding already collected evidence or preventing later tools from running.
  const check = async (
    name: string,
    schema: Row,
    args: Row,
    mode: string,
    control?: PositiveControl,
  ) => {
    const started = Date.now();
    let body: Row;
    try {
      body = await call(name, args);
    } catch (error) {
      const errorCode = error instanceof Error ? error.name : "TransportError";
      report.transportFailures.push(`${name} [${mode}]: ${errorCode}`);
      record({
        tool: name,
        call: mode,
        outcome: "transport_error",
        elapsedMs: Date.now() - started,
        errorCode,
      });
      return null;
    }
    // Measure only the call, not local schema compilation/validation.
    const elapsedMs = Date.now() - started;
    const jsonBytes = Buffer.byteLength(JSON.stringify(body), "utf8");
    const structured = structuredOf(body);
    if (structured === null) {
      const code =
        body.error?.code ?? body.result?.structuredContent?.error?.code;
      const message =
        declineMessage(body) ??
        (body.result?.isError
          ? "Tool returned an error with no detail"
          : "No structured tool result");
      record({
        tool: name,
        call: mode,
        outcome: "declined",
        elapsedMs,
        jsonBytes,
        ...(code === undefined ? {} : { errorCode: String(code) }),
        message,
      });
      return null;
    }
    const violations = violationsFor(schema, structured, name, mode);
    report.violations.push(...violations);
    if (!violations.length && control && !control.matches(structured)) {
      record({
        tool: name,
        call: mode,
        outcome: "control_failure",
        elapsedMs,
        jsonBytes,
        message: control.expectation,
      });
      return null;
    }
    record({
      tool: name,
      call: mode,
      outcome: violations.length ? "schema_violation" : "validated",
      elapsedMs,
      jsonBytes,
    });
    return violations.length ? null : structured;
  };
  // Why a read tool was not validated, as the floor names it.
  const uncover = (name: string) => {
    const last = report.calls.filter((c) => c.tool === name).at(-1);
    report.uncovered.push(
      `${name} (${last?.outcome ?? "not called"}${last?.errorCode ? `: ${last.errorCode}` : last?.message ? `: ${last.message}` : ""})`,
    );
  };

  const readNames = new Set<string>();
  for (const tool of tools) {
    const name = String(tool.name);
    if (BRIDGE_TOOLS.has(name)) continue;
    if ((tool.annotations as Row | undefined)?.readOnlyHint !== true) {
      report.writeTools.push(name);
      continue;
    }
    readNames.add(name);
    report.readTools += 1;
    const reason = skip.get(name);
    if (reason !== undefined) {
      report.skipped.push(`${name}: ${reason}`);
      continue;
    }
    const schema = tool.outputSchema as Row | undefined;
    if (!schema) {
      record({ tool: name, call: "plain", outcome: "no_schema" });
      uncover(name);
      continue;
    }
    const { args, undocumented } = buildToolArguments(tool.inputSchema as Row);
    if (undocumented.length > 0) {
      report.undocumented.push(`${name} (${undocumented.join(", ")})`);
      record({ tool: name, call: "plain", outcome: "undocumented" });
      uncover(name);
      continue;
    }
    const structured = await check(name, schema, args, "plain");
    if (structured === null) {
      if (report.calls.at(-1)?.outcome === "declined")
        report.declined.push(name);
      uncover(name);
      continue;
    }
    report.checked += 1;
    const control = controls.get(name);
    if (control)
      await check(
        name,
        schema,
        { ...args, ...control.args },
        "control",
        control,
      );
    const rowSet = findFirstRowArray(structured);
    const flags = rowSet ? flagRows(rowSet.rows) : [];
    if (rowSet && flags.length > 0) {
      report.suspect.push(
        `${name} ${formatFlags(flags)} rows=${rowSet.rows.length} path=${rowSet.path}`,
      );
    }

    const properties = ((tool.inputSchema as Row)?.properties ?? {}) as Row;
    if (!properties.fields) continue;
    const field = projectableFieldFrom(structured);
    if (!field) {
      report.projectionUnexercised.push(name);
      continue;
    }
    const projectedStructured = await check(
      name,
      schema,
      {
        ...args,
        fields: projectionArgumentFor(tool.inputSchema as Row, field),
      },
      `projected:${field}`,
    );
    if (projectedStructured === null) {
      report.projectionUnexercised.push(
        `${name} (${report.calls.at(-1)?.outcome} when projected)`,
      );
      continue;
    }
    report.projectionChecked += 1;
  }
  for (const name of controls.keys()) {
    if (!report.calls.some((c) => c.tool === name && c.call === "control"))
      report.catalogFailures.push(`Missing positive control for ${name}`);
  }
  // The skip list held the other way: an entry for a tool the catalog no
  // longer lists as a read tool excuses nothing, and must go.
  for (const name of skip.keys()) {
    if (!readNames.has(name))
      report.catalogFailures.push(
        `SKIPPED_READ_TOOLS names ${name}, which the catalog does not list as a read tool`,
      );
  }
  return report;
}

/** Whether the report fails the run: any violation, transport failure, uncovered read tool or catalog failure. */
export function reportFails(report: ConformanceReport): boolean {
  return (
    report.calls.some(
      (c) => c.call === "control" && c.outcome !== "validated",
    ) ||
    report.violations.length > 0 ||
    report.transportFailures.length > 0 ||
    report.uncovered.length > 0 ||
    report.catalogFailures.length > 0 ||
    report.checked === 0
  );
}

export function formatReport(report: ConformanceReport): string {
  const floor = report.readTools - report.skipped.length;
  const lines = [
    `catalog: ${report.catalogued} tools listed (get_more_tools states ${report.statedCount ?? "none"}); ` +
      `${report.readTools} read, ${report.writeTools.length} write-capable (not called), ` +
      `${report.skipped.length} read skipped with a reason`,
    `coverage floor: ${report.checked}/${floor} read tools validated`,
    `tools validated against their own published outputSchema: ${report.checked}`,
    `of those, also validated under their own \`fields\` projection: ${report.projectionChecked}`,
  ];
  for (const call of report.calls) {
    if (call.call === "control")
      lines.push(
        `Positive control ${call.tool} ${call.outcome} ${call.message ?? call.errorCode ?? ""}`.trim(),
      );
  }
  if (report.projectionUnexercised.length > 0) {
    lines.push(
      `projection unexercised (served no rows): ${report.projectionUnexercised.join(", ")}`,
    );
  }
  if (report.declined.length > 0) {
    lines.push(
      `declined for their example arguments: ${report.declined.join(", ")}`,
    );
  }
  if (report.undocumented.length > 0) {
    lines.push(
      `not callable -- a required parameter declares no example: ${report.undocumented.join(", ")}`,
    );
  }
  if (report.skipped.length > 0) {
    lines.push(`skipped: ${report.skipped.join("; ")}`);
  }
  if (report.transportFailures.length > 0) {
    lines.push(`TRANSPORT FAILURE(S): ${report.transportFailures.join(", ")}`);
  }
  for (const failure of report.catalogFailures) {
    lines.push(`CATALOG FAILURE: ${failure}`);
  }
  if (report.uncovered.length > 0) {
    lines.push(
      `BELOW THE FLOOR -- ${report.uncovered.length} read tool(s) not validated: ${report.uncovered.join(", ")}`,
    );
  }
  if (report.suspect.length > 0) {
    lines.push(
      `SUSPECT -- ${report.suspect.length} answer shape(s) to confirm by hand against each tool's contract (triage, never a failure):`,
    );
    for (const line of report.suspect) lines.push(`  ${line}`);
  }
  if (report.violations.length === 0) {
    lines.push("");
    lines.push("No response violated the schema it publishes.");
    return lines.join("\n");
  }
  lines.push("");
  lines.push(`${report.violations.length} SCHEMA VIOLATION(S):`);
  for (const violation of report.violations) {
    lines.push(
      `  ${violation.tool} [${violation.call}] ${violation.path}: ${violation.message}`,
    );
  }
  return lines.join("\n");
}

// Guarded so the module can be imported by its test without sweeping
// production, matching scripts/check-response-conformance.ts.
if (
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].split("/").pop() ?? "")
) {
  await prepareMcpProbe(ENDPOINT);
  mcpProbeRequest(ENDPOINT, "mcp-conformance");
  const report = await run({
    controls: POSITIVE_CONTROLS,
    onResult: (evidence) =>
      console.log(`MCP_AUDIT ${JSON.stringify(evidence)}`),
  });
  console.log(formatReport(report));
  // A violation is a real contract defect -- the response does not match the
  // schema we publish, which needs no judgement to confirm. A read tool below
  // the floor, a short catalog and a stale skip fail too: a green run must mean
  // the whole catalog was checked. Zero validated tools means the sweep did not
  // run, never that everything passed.
  if (reportFails(report)) process.exitCode = 1;
}
