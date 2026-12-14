// The MCP production conformance check (#9879).
//
// The TRANSPORT needs production; the two decisions it makes do not, and a
// decision nobody can test offline is a decision nobody checks. So the
// argument-building rules and the schema comparison are exercised here, and
// only the sweep loop itself is left to the scheduled workflow.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "vitest";
import {
  buildToolArguments,
  declaredExample,
  projectableFieldFrom,
  projectionArgumentFor,
  requiredArgumentNames,
} from "../scripts/mcp-tool-arguments.ts";
import { BRIDGE_TOOLS, catalogEndpoint } from "../scripts/mcp-catalog.ts";
import {
  POSITIVE_CONTROLS,
  SKIPPED_READ_TOOLS,
  declineMessage,
  formatReport,
  reportFails,
  run,
  statedToolCount,
  violationsFor,
  type ConformanceReport,
} from "../scripts/check-mcp-conformance.ts";
import {
  AUTH_REQUIRED_TOOL_NAMES,
  MCP_DISCOVERY_TOOL_NAMES,
  listToolDefinitions,
} from "../src/mcp-server.ts";
import type { Row } from "./row-type.ts";

describe("argument building is shared with validate:mcp (#9879)", () => {
  test("a presence-only oneOf contributes one side of the choice", () => {
    // get_neuron's real shape: EITHER uid OR hotkey, so neither can sit in
    // `required` -- and a sweep reading only `required` would call it with no
    // identifier and read its correct rejection as a broken contract.
    const schema = {
      required: ["netuid"],
      oneOf: [{ required: ["uid"] }, { required: ["hotkey"] }],
    };
    assert.deepEqual(requiredArgumentNames(schema), ["netuid", "uid"]);
  });

  test("a VALUE-conditional branch is left alone", () => {
    // get_feed's real shape. Following it produced `{kind: "registry",
    // netuid: 64}`, which the server rightly refuses -- resolving the choice
    // needs the condition, not just the requirement.
    const schema = {
      required: ["kind"],
      anyOf: [
        {
          properties: { kind: { const: "subnet" } },
          required: ["kind", "netuid"],
        },
        {
          properties: { kind: { enum: ["registry", "incidents"] } },
          not: { required: ["netuid"] },
        },
      ],
    };
    assert.deepEqual(requiredArgumentNames(schema), ["kind"]);
  });

  test("an example is found through anyOf, and its absence is reported not thrown", () => {
    assert.deepEqual(
      declaredExample({ anyOf: [{ type: "null" }, { examples: [7] }] }),
      { found: true, value: 7 },
    );
    const { args, undocumented } = buildToolArguments({
      required: ["netuid", "slug"],
      properties: { netuid: { examples: [64] }, slug: { type: "string" } },
    });
    assert.deepEqual(args, { netuid: 64 });
    assert.deepEqual(undocumented, ["slug"]);
  });
});

describe("the `fields` projection argument matches each tool's own shape", () => {
  test("array-typed tools get an array, string-typed tools get a string", () => {
    assert.deepEqual(
      projectionArgumentFor(
        { properties: { fields: { type: "array" } } },
        "uid",
      ),
      ["uid"],
    );
    assert.equal(
      projectionArgumentFor(
        { properties: { fields: { type: "string" } } },
        "uid",
      ),
      "uid",
    );
    // A nullable array is published as type: ["array","null"].
    assert.deepEqual(
      projectionArgumentFor(
        { properties: { fields: { type: ["array", "null"] } } },
        "uid",
      ),
      ["uid"],
    );
  });

  test("every live tool's shape is derivable, and both shapes really exist", () => {
    // The first version of the check sent an array to all of them and 27 tools
    // answered invalid_params -- which read exactly like "these tools serve no
    // rows", the report this check exists to make trustworthy. Asserting BOTH
    // shapes are present keeps this test from passing vacuously if the enum
    // ever collapses to one.
    const shapes = new Set<string>();
    for (const tool of listToolDefinitions() as Row[]) {
      const properties = ((tool.inputSchema as Row)?.properties ?? {}) as Row;
      if (!properties.fields) continue;
      const argument = projectionArgumentFor(tool.inputSchema as Row, "uid");
      shapes.add(Array.isArray(argument) ? "array" : "string");
    }
    assert.deepEqual([...shapes].sort(), ["array", "string"]);
  });

  test("a field name is taken off the response, including the single-row shape", () => {
    assert.equal(
      projectableFieldFrom({ items: [{ uid: 1, hotkey: "x" }] }),
      "uid",
    );
    // get_neuron returns one row under `neuron`, not a collection.
    assert.equal(projectableFieldFrom({ neuron: { uid: 1 } }), "uid");
    // No rows is a real answer -- it means the projection is unexercisable,
    // which the report names rather than counting as a pass.
    assert.equal(projectableFieldFrom({ items: [] }), null);
    assert.equal(projectableFieldFrom(undefined), null);
  });
});

describe("violations are reported against the published schema", () => {
  const schema = {
    type: "object",
    properties: {
      degraded: {
        type: "object",
        properties: { reason: { type: "string" } },
        required: ["reason"],
      },
    },
    required: ["degraded"],
  };

  test("a conforming response yields nothing", () => {
    assert.deepEqual(
      violationsFor(schema, { degraded: { reason: "x" } }, "t", "plain"),
      [],
    );
  });

  test("a violation carries the tool, the call and the path", () => {
    const found = violationsFor(schema, {}, "get_x", "projected:uid");
    assert.equal(found.length, 1);
    assert.equal(found[0].tool, "get_x");
    assert.equal(found[0].call, "projected:uid");
    assert.match(found[0].message, /degraded/);
  });
});

describe("the report is legible on a clean run and on a failing one", () => {
  const base: ConformanceReport = {
    calls: [],
    transportFailures: [],
    checked: 219,
    projectionChecked: 32,
    projectionUnexercised: [],
    declined: [],
    undocumented: [],
    violations: [],
    catalogued: 225,
    statedCount: 225,
    readTools: 221,
    writeTools: [],
    skipped: [],
    uncovered: [],
    catalogFailures: [],
    suspect: [],
  };

  test("a clean run says so in words, not by silence", () => {
    const text = formatReport(base);
    assert.match(text, /219/);
    assert.match(text, /No response violated the schema it publishes/);
  });

  test("violations are listed individually, not counted", () => {
    const text = formatReport({
      ...base,
      violations: [
        { tool: "get_x", call: "plain", path: "/degraded", message: "boom" },
      ],
    });
    assert.match(text, /1 SCHEMA VIOLATION/);
    assert.match(text, /get_x \[plain\] \/degraded: boom/);
  });

  test("a suspect shape is named per tool and never fails the run", () => {
    const report = {
      ...base,
      suspect: ["list_x EMPTY rows=0 path=items"],
    };
    const text = formatReport(report);
    assert.match(text, /SUSPECT -- 1 answer shape/);
    assert.match(text, /list_x EMPTY rows=0 path=items/);
    assert.equal(reportFails(report), false);
  });

  test("an unexercised projection is NAMED, so it cannot hide in a count", () => {
    const text = formatReport({ ...base, projectionUnexercised: ["list_y"] });
    assert.match(text, /projection unexercised.*list_y/);
  });
});

describe("the manual workflow that runs it", () => {
  const workflow = readFileSync(
    ".github/workflows/check-mcp-conformance.yml",
    "utf8",
  );

  test("preserves manual qualification without recurring production traffic", () => {
    assert.doesNotMatch(workflow, /^\s+- cron: /m);
    assert.match(workflow, /workflow_dispatch/);
  });

  test("runs the checker that fails on a schema violation", () => {
    assert.match(workflow, /scripts\/check-mcp-conformance\.ts/);
  });

  test("does not mask a failure", () => {
    assert.equal(/continue-on-error:\s*true/.test(workflow), false);
  });
});

const SCHEMA = {
  type: "object",
  properties: { items: { type: "array" } },
  required: ["items"],
};

/** A catalog entry as tools/list?catalog=full publishes it. */
function tool(name: string, overrides: Row = {}): Row {
  return {
    name,
    outputSchema: SCHEMA,
    inputSchema: { properties: {} },
    annotations: { readOnlyHint: true },
    ...overrides,
  };
}

const discovered = (count: number) => async () => ({
  acknowledged: true,
  additional_tools_available: true,
  message: `${count} tools are available. Use search_tools ...`,
});

const healthy = async () => ({
  result: { structuredContent: { items: [{ id: 1 }] } },
});

describe("the populated control reads", () => {
  const fixtures: Record<string, Row> = {
    get_subnet_treasury: {
      netuid: 66,
      readings: [
        {
          review_state: "reviewed",
          found: true,
          evidence: { read_at_sha: "a".repeat(40) },
          miner_payouts: { epochs: [{}] },
        },
      ],
    },
    get_extrinsic: {
      extrinsic: { block_number: 9722595, extrinsic_index: 9 },
      events: Array(6).fill({}),
      chain_events_truncated: false,
      chain_events: [
        ...Array(10).fill({}),
        {
          event_index: 344,
          pallet: "SubtensorModule",
          method: "ColdkeySwapped",
        },
      ],
    },
    get_evm_transaction: {
      hash: POSITIVE_CONTROLS.get("get_evm_transaction")!.args.hash,
      gas_used: "123",
      observed_at: 1797286536000,
      log_count: 3,
      logs: [185, 186, 187].map((event_index) => ({ event_index })),
    },
    get_chain_calls: {
      group_by: "module_function",
      calls: [{ call_module: "Drand", call_function: "write_pulse", count: 1 }],
    },
  };
  const names = Object.keys(fixtures);
  function exercise(answer: (name: string) => Row, catalog = names) {
    return run({
      discover: discovered(catalog.length),
      listTools: async () =>
        catalog.map((name) => tool(name, { outputSchema: { type: "object" } })),
      skip: new Map(),
      controls: POSITIVE_CONTROLS,
      call: async (name, args) => {
        if (!Object.keys(args).length) return healthy();
        assert.deepEqual(args, POSITIVE_CONTROLS.get(name)!.args);
        return answer(name);
      },
    });
  }

  test("positive checks leave the example coverage floor unchanged", async () => {
    const report = await exercise((name) => ({
      result: { structuredContent: fixtures[name] },
    }));
    assert.equal(reportFails(report), false);
    assert.equal(report.checked, 4);
    assert.equal(report.calls.length, 8);
    assert.match(
      formatReport(report),
      /Positive control get_extrinsic validated/,
    );
  });

  test("valid empty shapes, missing tools and detail-free errors fail explicitly", async () => {
    const missing = await exercise(() => ({}), []);
    assert.equal(missing.catalogFailures.length, 4);
    const report = await exercise((name) => {
      if (name === "get_extrinsic") return { result: { isError: true } };
      if (name === "get_chain_calls") return { result: {} };
      return { result: { structuredContent: {} } };
    });
    assert.equal(report.checked, 4);
    assert.equal(reportFails(report), true);
    assert.equal(report.violations.length, 0);
    const summary = formatReport(report);
    assert.match(summary, /get_subnet_treasury control_failure/);
    assert.match(summary, /get_evm_transaction control_failure/);
    assert.match(summary, /Tool returned an error with no detail/);
    assert.match(summary, /No structured tool result/);
  });
});

describe("the whole catalog, with coverage as a floor", () => {
  test("every read tool is called through the bridge; each one not validated fails the run by name", async () => {
    const tools = [
      tool("invoke_tool"),
      tool("invoke_read_tool"),
      tool("write_thing", { annotations: { readOnlyHint: false } }),
      tool("timeout"),
      tool("projection_timeout", {
        inputSchema: { properties: { fields: { type: "string" } } },
      }),
      tool("declined"),
      tool("bad_shape"),
      tool("healthy"),
      tool("undocumented", {
        inputSchema: { required: ["secret"], properties: {} },
      }),
      tool("no_schema", { outputSchema: undefined }),
      tool("excused"),
    ];
    const called: string[] = [];
    const receipts: string[] = [];
    const report = await run({
      discover: discovered(tools.length),
      listTools: async () => tools,
      skip: new Map([["excused", "a reason a reviewer can weigh"]]),
      call: async (name, args) => {
        called.push(name);
        if (name === "timeout" || args.fields)
          throw new DOMException("timed out", "AbortError");
        if (name === "declined")
          return {
            result: {
              isError: true,
              structuredContent: { error: { code: "auth_required" } },
            },
          };
        if (name === "bad_shape") return { result: { structuredContent: {} } };
        return healthy();
      },
      onResult: (evidence) =>
        receipts.push(`${evidence.tool}:${evidence.outcome}`),
    });
    // Neither bridge, the write tool, nor the skipped tool is ever called.
    assert.deepEqual(called, [
      "timeout",
      "projection_timeout",
      "projection_timeout",
      "declined",
      "bad_shape",
      "healthy",
    ]);
    assert.deepEqual(receipts, [
      "timeout:transport_error",
      "projection_timeout:validated",
      "projection_timeout:transport_error",
      "declined:declined",
      "bad_shape:schema_violation",
      "healthy:validated",
      "undocumented:undocumented",
      "no_schema:no_schema",
    ]);
    assert.deepEqual(report.writeTools, ["write_thing"]);
    assert.equal(report.readTools, 8);
    assert.deepEqual(report.skipped, [
      "excused: a reason a reviewer can weigh",
    ]);
    assert.equal(report.checked, 2);
    assert.deepEqual(report.uncovered, [
      "timeout (transport_error: AbortError)",
      "declined (declined: auth_required)",
      "bad_shape (schema_violation)",
      "undocumented (undocumented)",
      "no_schema (no_schema)",
    ]);
    assert.equal(reportFails(report), true);
    const text = formatReport(report);
    assert.match(text, /coverage floor: 2\/7 read tools validated/);
    assert.match(
      text,
      /BELOW THE FLOOR -- 5 read tool\(s\) not validated: timeout/,
    );
    assert.match(
      text,
      /bad_shape \[plain\] \(root\): must have required property 'items'/,
    );
  });

  test("a whole catalog validated is the only green", async () => {
    const tools = [tool("invoke_read_tool"), tool("a"), tool("b")];
    const report = await run({
      discover: discovered(3),
      listTools: async () => tools,
      skip: new Map(),
      call: healthy,
    });
    assert.equal(report.checked, 2);
    assert.deepEqual(report.uncovered, []);
    assert.deepEqual(report.catalogFailures, []);
    assert.equal(reportFails(report), false);
    assert.match(formatReport(report), /coverage floor: 2\/2/);
  });

  test("a validated answer with a suspect row set is triaged, not failed", async () => {
    // The shape triage the retired smoke sweep kept: an empty row set and a
    // field null on every row are named for a person to confirm, and the run
    // stays green because the answers match the schema they publish.
    const tools = [tool("invoke_read_tool"), tool("empty"), tool("nulls")];
    const report = await run({
      discover: discovered(3),
      listTools: async () => tools,
      skip: new Map(),
      call: async (name) => ({
        result: {
          structuredContent: {
            items: name === "empty" ? [] : [{ id: 1, owner: null }],
          },
        },
      }),
    });
    assert.equal(report.checked, 2);
    assert.deepEqual(report.suspect, [
      "empty EMPTY rows=0 path=items",
      "nulls ALL_NULL(owner) rows=1 path=items",
    ]);
    assert.equal(reportFails(report), false);
  });

  test("a healthy row set raises no suspect line", async () => {
    const report = await run({
      discover: discovered(2),
      listTools: async () => [tool("invoke_read_tool"), tool("a")],
      skip: new Map(),
      call: healthy,
    });
    assert.deepEqual(report.suspect, []);
    assert.doesNotMatch(formatReport(report), /SUSPECT/);
  });

  test("a catalog shorter than get_more_tools states fails, naming both counts", async () => {
    const report = await run({
      discover: discovered(225),
      listTools: async () => [tool("invoke_read_tool"), tool("a")],
      skip: new Map(),
      call: healthy,
    });
    assert.deepEqual(report.catalogFailures, [
      "the full catalog lists 2 tools but get_more_tools states 225",
    ]);
    assert.equal(reportFails(report), true);
    assert.match(
      formatReport(report),
      /CATALOG FAILURE: the full catalog lists 2 tools/,
    );
  });

  test("no stated count is a failure, never a pass", async () => {
    const report = await run({
      discover: async () => null,
      listTools: async () => [tool("a")],
      skip: new Map(),
      call: healthy,
    });
    assert.match(report.catalogFailures[0], /stated no tool count/);
    assert.equal(reportFails(report), true);
  });

  test("a skip entry the catalog does not list as a read tool is stale and fails", async () => {
    const report = await run({
      discover: discovered(2),
      listTools: async () => [
        tool("a"),
        tool("now_writes", { annotations: { readOnlyHint: false } }),
      ],
      skip: new Map([
        ["gone", "retired"],
        ["now_writes", "was read-only"],
      ]),
      call: healthy,
    });
    assert.deepEqual(report.catalogFailures, [
      "SKIPPED_READ_TOOLS names gone, which the catalog does not list as a read tool",
      "SKIPPED_READ_TOOLS names now_writes, which the catalog does not list as a read tool",
    ]);
    assert.equal(reportFails(report), true);
  });

  test("zero validated tools fails even with nothing else wrong", () => {
    const empty: ConformanceReport = {
      calls: [],
      transportFailures: [],
      checked: 0,
      projectionChecked: 0,
      projectionUnexercised: [],
      declined: [],
      undocumented: [],
      violations: [],
      catalogued: 0,
      statedCount: 0,
      readTools: 0,
      writeTools: [],
      skipped: [],
      uncovered: [],
      catalogFailures: [],
      suspect: [],
    };
    assert.equal(reportFails(empty), true);
  });

  test("the stated count is read from get_more_tools' own message", () => {
    assert.equal(
      statedToolCount({ message: "225 tools are available. Use" }),
      225,
    );
    assert.equal(
      statedToolCount({ message: "No additional tools exist" }),
      null,
    );
    assert.equal(statedToolCount(null), null);
  });

  test("the catalog is the same server's ?catalog=full", () => {
    assert.equal(
      catalogEndpoint("https://api.metagraph.sh/mcp"),
      "https://api.metagraph.sh/mcp?catalog=full",
    );
  });
});

describe("a decline keeps its own words", () => {
  test("a code-less decline is named by its message, so the run can be classified after it", async () => {
    const tools = [tool("mute"), tool("coded")];
    const evidence: Row[] = [];
    const report = await run({
      discover: discovered(tools.length),
      listTools: async () => tools,
      skip: new Map(),
      call: async (name) =>
        name === "mute"
          ? {
              result: {
                isError: true,
                content: [
                  { type: "text", text: "Upstream   tier\n timed out." },
                ],
              },
            }
          : {
              result: {
                isError: true,
                structuredContent: {
                  error: { code: "not_found", message: "No such thing." },
                },
              },
            },
      onResult: (e) => evidence.push(e as Row),
    });
    assert.equal(evidence[0].errorCode, undefined);
    assert.equal(evidence[0].message, "Upstream tier timed out.");
    assert.equal(evidence[1].errorCode, "not_found");
    assert.equal(evidence[1].message, "No such thing.");
    assert.deepEqual(report.uncovered, [
      "mute (declined: Upstream tier timed out.)",
      "coded (declined: not_found)",
    ]);
  });

  test("declineMessage reads either layer, bounds the text, and keeps none when there is none", () => {
    assert.equal(
      declineMessage({ error: { code: -32600, message: "Too many" } }),
      "Too many",
    );
    assert.equal(
      declineMessage({ result: { content: [{ text: "x".repeat(300) }] } }),
      `${"x".repeat(240)}…`,
    );
    assert.equal(
      declineMessage({ result: { content: [{ text: "  " }] } }),
      undefined,
    );
    assert.equal(declineMessage({ result: { isError: true } }), undefined);
    assert.equal(
      declineMessage({ result: { content: "not a list" } }),
      undefined,
    );
  });
});

describe("the skip list against the registry this branch ships", () => {
  const catalog = listToolDefinitions("full") as Row[];
  const read = catalog.filter(
    (t) => !BRIDGE_TOOLS.has(t.name) && t.annotations?.readOnlyHint === true,
  );

  test("every entry names a registered read tool", () => {
    const names = new Set(read.map((t) => t.name));
    for (const name of SKIPPED_READ_TOOLS.keys())
      assert.ok(names.has(name), `${name} is not a registered read tool`);
  });

  test("every read tool a client-credentials caller is refused is skipped", () => {
    for (const t of read)
      if (AUTH_REQUIRED_TOOL_NAMES.has(t.name))
        assert.ok(SKIPPED_READ_TOOLS.has(t.name), `${t.name} needs a reason`);
  });

  test("every other read tool can be called and validated from its own definition", () => {
    const unready = read
      .filter((t) => !SKIPPED_READ_TOOLS.has(t.name))
      .flatMap((t) => {
        const problems: string[] = [];
        if (!t.outputSchema) problems.push(`${t.name}: no outputSchema`);
        const { undocumented } = buildToolArguments(t.inputSchema as Row);
        if (undocumented.length)
          problems.push(`${t.name}: no example for ${undocumented.join(", ")}`);
        return problems;
      });
    assert.deepEqual(unready, []);
  });

  test("the discovery surface's tools are in the full catalog", () => {
    const names = new Set(catalog.map((t) => t.name));
    for (const name of MCP_DISCOVERY_TOOL_NAMES)
      assert.ok(names.has(name), name);
  });
});
