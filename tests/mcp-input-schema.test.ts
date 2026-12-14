import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  hasSentinelIntegerBound,
  stripSentinelIntegerBounds,
} from "../src/mcp-input-schema.ts";
import { listToolDefinitions } from "../src/mcp-server.ts";
import type { Row } from "./row-type.ts";

// `z.int()` carries JavaScript's safe-integer range as a real constraint, so
// every integer parameter published `maximum: 9007199254740991` whether or not anyone
// chose a bound — 198 of 287 of them. The cost was not the number itself but that it
// made a DELIBERATE `.max()` indistinguishable from the default, so "bounded" and
// "unbounded" rendered identically and an external consumer reasonably read an
// unbounded list parameter off the schema.

const MAX = Number.MAX_SAFE_INTEGER;
const MIN = Number.MIN_SAFE_INTEGER;

describe("stripSentinelIntegerBounds", () => {
  test("drops the sentinel bounds Zod adds to every integer", () => {
    assert.deepEqual(
      stripSentinelIntegerBounds({
        type: "integer",
        minimum: MIN,
        maximum: MAX,
      }),
      { type: "integer" },
    );
  });

  test("keeps a bound someone actually chose", () => {
    // The whole point: after this, a `maximum` means a decision.
    assert.deepEqual(
      stripSentinelIntegerBounds({ type: "integer", minimum: 0, maximum: 512 }),
      { type: "integer", minimum: 0, maximum: 512 },
    );
  });

  test("keeps an explicit minimum while dropping the implicit maximum", () => {
    assert.deepEqual(
      stripSentinelIntegerBounds({ type: "integer", minimum: 1, maximum: MAX }),
      { type: "integer", minimum: 1 },
    );
  });

  test("leaves non-integer types alone", () => {
    // On a `number` these bounds would be a deliberate, if odd, choice.
    const number = { type: "number", maximum: MAX };
    assert.deepEqual(stripSentinelIntegerBounds(number), number);
    const string = { type: "string", enum: ["a", "b"] };
    assert.deepEqual(stripSentinelIntegerBounds(string), string);
  });

  test("reaches integers nested anywhere a subschema can hide", () => {
    const out = stripSentinelIntegerBounds({
      type: "object",
      properties: {
        limit: { type: "integer", maximum: MAX },
        nested: {
          type: "array",
          items: { type: "integer", maximum: MAX },
        },
        either: {
          anyOf: [{ type: "integer", maximum: MAX }, { type: "string" }],
        },
      },
    }) as Row;
    const props = out.properties as Row;
    assert.equal((props.limit as Row).maximum, undefined);
    assert.equal(
      (((props.nested as Row).items as Row) || {}).maximum,
      undefined,
    );
    assert.equal(
      ((props.either as Row).anyOf as Array<Row>)[0].maximum,
      undefined,
    );
  });

  test("does not mutate its argument", () => {
    // The registry and the validator share these objects; normalising in place would
    // make the second read differ from the first.
    const input = { type: "integer", maximum: MAX };
    stripSentinelIntegerBounds(input);
    assert.equal(input.maximum, MAX);
  });

  test("is idempotent", () => {
    const once = stripSentinelIntegerBounds({ type: "integer", maximum: MAX });
    assert.deepEqual(stripSentinelIntegerBounds(once), once);
  });

  test("normalises a bare array of schemas", () => {
    // The registry hands whole objects in, but anyOf/prefixItems recurse as arrays and
    // the entry point accepts one directly.
    assert.deepEqual(
      stripSentinelIntegerBounds([
        { type: "integer", maximum: MAX },
        { type: "string" },
      ]),
      [{ type: "integer" }, { type: "string" }],
    );
  });

  test("drops the exclusive sentinels too", () => {
    // `z.int().gt()/.lt()` emit these instead of minimum/maximum, and they carry the
    // same safe-integer default.
    assert.deepEqual(
      stripSentinelIntegerBounds({
        type: "integer",
        exclusiveMaximum: MAX,
        exclusiveMinimum: MIN,
      }),
      { type: "integer" },
    );
    // A real exclusive bound survives.
    assert.deepEqual(
      stripSentinelIntegerBounds({ type: "integer", exclusiveMaximum: 10 }),
      { type: "integer", exclusiveMaximum: 10 },
    );
  });

  test("passes through primitives and null without throwing", () => {
    assert.equal(stripSentinelIntegerBounds(null), null);
    assert.equal(stripSentinelIntegerBounds(undefined), undefined);
    assert.equal(stripSentinelIntegerBounds(7), 7);
  });
});

describe("hasSentinelIntegerBound", () => {
  test("detects a sentinel and ignores a real bound", () => {
    assert.equal(
      hasSentinelIntegerBound({ type: "integer", maximum: MAX }),
      true,
    );
    assert.equal(
      hasSentinelIntegerBound({ type: "integer", maximum: 512 }),
      false,
    );
  });
});

describe("the published tool registry", () => {
  const tools = listToolDefinitions() as Array<Row>;

  test("publishes no safe-integer sentinel on any of the 215 tools", () => {
    const offenders = tools
      .filter((tool) => hasSentinelIntegerBound(tool.inputSchema))
      .map((tool) => tool.name);
    assert.deepEqual(offenders, []);
  });

  test("bounds the parameters that genuinely are bounded", () => {
    const props = (name: string) =>
      ((tools.find((tool) => tool.name === name)?.inputSchema as Row)
        ?.properties ?? {}) as Row;
    // netuid is a u16 on chain, and the REST routes reject outside that range.
    assert.equal(
      (props("get_subnet_validator_economics").netuid as Row).maximum,
      65535,
    );
    // A page size must agree with the ceiling its own route enforces.
    assert.equal(
      (props("list_validator_economics").limit as Row).maximum,
      512,
      "src/route-limits.ts is the single declaration of this",
    );
  });

  test("declares an enum wherever the description names a closed set", () => {
    const param = (name: string, key: string) =>
      ((
        (tools.find((tool) => tool.name === name)?.inputSchema as Row)
          ?.properties as Row
      )?.[key] ?? {}) as Row;
    assert.deepEqual(
      param("get_subnet_validator_economics_history", "window").enum,
      ["7d", "30d", "90d"],
    );
    assert.ok(
      Array.isArray(param("list_validator_economics", "sort").enum),
      "REST 400s on an unsupported sort; the schema has to say which are supported",
    );
    assert.ok(
      (param("call_rpc", "method").enum as string[])?.includes("system_health"),
      "a hard allowlist spelled out in prose belongs in the schema",
    );
  });

  test("states the fields syntax rather than leaving it to be guessed", () => {
    const fields = ((
      (tools.find((tool) => tool.name === "get_economics")?.inputSchema as Row)
        ?.properties as Row
    )?.fields ?? {}) as Row;
    assert.ok(fields.pattern, "comma-separated identifiers, declared");
    assert.match(String(fields.description), /[Cc]omma-separated/);
    // The declared pattern must accept what the projection layer accepts.
    const re = new RegExp(String(fields.pattern));
    assert.ok(re.test("netuid,name,slug"));
    assert.ok(!re.test('["netuid","name"]'), "not a JSON array");
    assert.ok(!re.test("netuid.name"), "no paths");
    assert.ok(!re.test(""), "an empty projection is an error, not everything");
    // The pattern must accept everything parseFieldsParam accepts: it trims each
    // segment and drops empty ones, so a tidier pattern would have clients rejecting
    // input the server takes — the defect this whole change is about.
    assert.ok(re.test("netuid, name"), "the parser trims");
    assert.ok(re.test("netuid,,name"), "the parser drops empty segments");
  });
});

// #9645: the shared input primitives in schemas-src/mcp-tools/shared.ts carry
// the sentence explaining each parameter, so every tool that uses one inherits
// it. Measured before the change: exactly ONE of 773 published parameters had a
// `description`.
//
// Derived from listToolDefinitions() rather than a fixed tool list, so a tool
// registered tomorrow is covered tonight -- the same construction the enum and
// `required` gates in mcp-schema-enforcement.test.ts use. That is what makes
// this a gate rather than a snapshot: a new tool that hand-rolls
// `netuid: z.int()` instead of `netuidSchema()` fails here.
describe("shared input parameters publish their own description (#9645)", () => {
  const params = () => {
    const rows: Array<{ tool: string; name: string; schema: Row }> = [];
    for (const tool of listToolDefinitions() as Row[]) {
      const props = (tool.inputSchema as Row)?.properties ?? {};
      for (const [name, schema] of Object.entries(props)) {
        rows.push({ tool: tool.name as string, name, schema: schema as Row });
      }
    }
    return rows;
  };

  // EVERY parameter, not a named list. The families were migrated onto shared
  // builders and the long tail was written per name, so there is no residue to
  // exempt -- and a whitelist would quietly stop covering whatever came next.
  test("every published tool parameter carries a description", () => {
    const rows = params();
    assert.ok(
      rows.length > 700,
      `expected the full surface, got ${rows.length}`,
    );
    const missing = rows
      .filter((p) => !String(p.schema.description ?? "").trim())
      .map((p) => `${p.tool}.${p.name}`);
    assert.deepEqual(
      missing,
      [],
      "add the sentence to the shared builder in schemas-src/mcp-tools/shared.ts, " +
        "or inline where the parameter's meaning is genuinely tool-specific",
    );
  });

  // netuid is a u16 on chain. Before the shared builder, 95 of them published
  // no upper bound at all and several published no lower bound either, so the
  // schema permitted values the route rejects.
  test("every `netuid` parameter is bounded to the chain's own u16 range", () => {
    const rows = params().filter((p) => p.name === "netuid");
    const wrong = rows
      .filter((p) => p.schema.minimum !== 0 || p.schema.maximum !== 65535)
      .map((p) => `${p.tool}: [${p.schema.minimum}, ${p.schema.maximum}]`);
    assert.deepEqual(wrong, []);
  });

  // A declared default must be a real default, not a plausible one: it is read
  // off the same `*_LIMIT_DEFAULT` constant in src/route-limits.ts that the
  // handler uses, so the published contract and the runtime cannot disagree.
  test("a declared limit default sits inside the declared range", () => {
    const rows = params().filter(
      (p) => p.name === "limit" && p.schema.default !== undefined,
    );
    assert.ok(rows.length > 0, "expected some limits to declare a default");
    for (const p of rows) {
      const d = p.schema.default as number;
      assert.ok(
        Number.isInteger(d) && d >= 1 && d <= (p.schema.maximum as number),
        `${p.tool}.limit default ${d} outside 1..${p.schema.maximum}`,
      );
    }
  });
});

// #9654: the sentinel is an artifact of `z.int()`, not of which side of the
// call a schema describes, so it was on every OUTPUT integer field while
// inputs were clean -- 1,083 of them, against the 287 input parameters that
// motivated stripping it in the first place. The spec says clients SHOULD
// validate structured results against this schema, so it is read.
describe("published output schemas are normalised like inputs (#9654)", () => {
  const MAX = Number.MAX_SAFE_INTEGER;
  const MIN = Number.MIN_SAFE_INTEGER;

  /** Every integer subschema anywhere in a published schema, however nested. */
  const integers = (node: unknown, out: Row[] = []): Row[] => {
    if (Array.isArray(node)) {
      for (const entry of node) integers(entry, out);
      return out;
    }
    if (!node || typeof node !== "object") return out;
    const row = node as Row;
    if (row.type === "integer") out.push(row);
    for (const value of Object.values(row)) integers(value, out);
    return out;
  };

  test("no output integer field carries the safe-integer sentinel", () => {
    const offenders: string[] = [];
    let checked = 0;
    for (const tool of listToolDefinitions() as Row[]) {
      if (!tool.outputSchema) continue;
      for (const schema of integers(tool.outputSchema)) {
        checked += 1;
        if (
          schema.maximum === MAX ||
          schema.minimum === MIN ||
          schema.exclusiveMaximum === MAX ||
          schema.exclusiveMinimum === MIN
        ) {
          offenders.push(tool.name as string);
        }
      }
    }
    // Guards the guard: a walker that found nothing would pass vacuously.
    assert.ok(checked > 500, `expected many output integers, saw ${checked}`);
    assert.deepEqual([...new Set(offenders)], []);
  });

  // The same assertion inputs already carry, restated here so both sides are
  // pinned in one place -- they are normalised by the same call now.
  test("no input parameter carries the safe-integer sentinel", () => {
    const offenders: string[] = [];
    for (const tool of listToolDefinitions() as Row[]) {
      for (const schema of integers(tool.inputSchema)) {
        if (schema.maximum === MAX || schema.minimum === MIN) {
          offenders.push(tool.name as string);
        }
      }
    }
    assert.deepEqual([...new Set(offenders)], []);
  });
});

// #9655: `examples` was 0/773. A description says what a parameter means; an
// example says what a valid value LOOKS like, which is the part a model gets
// wrong on an SS58 address, a block hash or a comma-separated projection.
describe("every published tool parameter carries an example (#9655)", () => {
  const params = () => {
    const rows: Array<{ tool: string; name: string; schema: Row }> = [];
    for (const tool of listToolDefinitions() as Row[]) {
      const props = (tool.inputSchema as Row)?.properties ?? {};
      for (const [name, schema] of Object.entries(props)) {
        rows.push({ tool: tool.name as string, name, schema: schema as Row });
      }
    }
    return rows;
  };

  test("no parameter is published without one", () => {
    const rows = params();
    assert.ok(
      rows.length > 700,
      `expected the full surface, got ${rows.length}`,
    );
    const missing = rows
      .filter(
        (p) => !Array.isArray(p.schema.examples) || !p.schema.examples.length,
      )
      .map((p) => `${p.tool}.${p.name}`);
    assert.deepEqual(
      missing,
      [],
      "add .meta({ examples: [...] }) -- on the shared builder in " +
        "schemas-src/mcp-tools/shared.ts where the parameter is a shared one",
    );
  });

  // THE FAILURE MODE THAT MATTERS. An example outside its own enum is worse
  // than none: it reads as authoritative and is guaranteed to be rejected.
  // The generated ones are derived from each tool's own value list precisely
  // so this cannot happen, and this is what proves it stays that way.
  test("no example falls outside its own enum", () => {
    const offenders = params()
      .filter((p) => Array.isArray(p.schema.enum))
      .filter((p) =>
        ((p.schema.examples as unknown[]) ?? []).some(
          (e) => !(p.schema.enum as unknown[]).includes(e),
        ),
      )
      .map((p) => `${p.tool}.${p.name}`);
    assert.deepEqual(offenders, []);
  });

  test("no example is null or undefined", () => {
    const offenders = params()
      .filter((p) =>
        (p.schema.examples as unknown[]).some(
          (e) => e === null || e === undefined,
        ),
      )
      .map((p) => `${p.tool}.${p.name}`);
    assert.deepEqual(offenders, []);
  });

  // An integer example outside a declared bound would be the numeric twin of
  // the enum case above.
  test("a numeric example sits inside its declared bounds", () => {
    const offenders: string[] = [];
    for (const p of params()) {
      const { minimum, maximum } = p.schema as {
        minimum?: number;
        maximum?: number;
      };
      for (const e of (p.schema.examples as unknown[]) ?? []) {
        if (typeof e !== "number") continue;
        if (
          (minimum !== undefined && e < minimum) ||
          (maximum !== undefined && e > maximum)
        ) {
          offenders.push(
            `${p.tool}.${p.name}=${e} outside [${minimum}, ${maximum}]`,
          );
        }
      }
    }
    assert.deepEqual(offenders, []);
  });
});

// #9659: `format` is a small, specific keyword and the temptation is to spray
// it. Each published format needs a reason and a matching input contract.
describe("published formats are vetted, not invented (#9659)", () => {
  // Each entry records WHY it is allowed, because that is the part a reviewer
  // needs and the part that rots.
  const VETTED: Record<string, string> = {
    "date-time":
      "Subnet activity validates offset-bearing ISO timestamps with z.iso.datetime before comparing instants.",
    date: "annotation only -- the handler gates on DAY_PATTERN (shape), so the stricter calendar pattern is deliberately NOT published",
    uuid: "enforced -- src/webhooks.ts validates UUID v4 before using the id as a KV key",
    "uri-reference":
      "a relative path resolved against the surface's base URL; `uri` would wrongly demand a scheme",
  };

  const formatted = () => {
    const rows: Array<{ tool: string; name: string; schema: Row }> = [];
    for (const tool of listToolDefinitions() as Row[]) {
      const props = (tool.inputSchema as Row)?.properties ?? {};
      for (const [name, schema] of Object.entries(props)) {
        if ((schema as Row).format) {
          rows.push({ tool: tool.name as string, name, schema: schema as Row });
        }
      }
    }
    return rows;
  };

  test("no unvetted format reaches the published schema", () => {
    const unknown = formatted()
      .filter((p) => !((p.schema.format as string) in VETTED))
      .map((p) => `${p.tool}.${p.name} -> ${p.schema.format}`);
    assert.deepEqual(
      unknown,
      [],
      "a format asserts something about the VALUE -- add it here with the " +
        "reason the handler makes it true, or drop it",
    );
  });

  // The distinction the whole change turns on: a `format` the handler does not
  // enforce must not arrive with a pattern narrower than the handler's own
  // gate, or a generated client refuses input the server takes.
  test("the date format stays annotation-only over the handler's own pattern", () => {
    const date = formatted().find((p) => p.schema.format === "date");
    assert.ok(date, "expected a date-formatted parameter");
    assert.equal(
      date.schema.pattern,
      "^\\d{4}-\\d{2}-\\d{2}$",
      "must remain the shape-only pattern the handler gates on",
    );
  });

  test("the uuid format publishes the pattern the handler enforces", () => {
    const uuid = formatted().find((p) => p.schema.format === "uuid");
    assert.ok(uuid, "expected a uuid-formatted parameter");
    assert.match(
      String(uuid.schema.pattern),
      /4\[0-9a-fA-F\]\{3\}/,
      "v4-specific, matching what src/webhooks.ts accepts",
    );
  });
});
