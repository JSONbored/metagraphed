import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  authRequiredToolsIn,
  handleMcpRequest,
  listToolDefinitions,
} from "../src/mcp-server.ts";
import {
  SearchToolsInputSchema,
  searchQueryTerms,
  searchTermForms,
  searchToolDefinitions,
} from "../src/mcp-tool-discovery.ts";
import { POSTHOG_PROJECT_TOKEN_ENV } from "../src/usage-telemetry.ts";
import { MCP_TOOL_CATEGORIES } from "../src/mcp-tool-category.ts";
import { mockEnv, type Row } from "./row-type.ts";

async function call(
  name: string,
  args: unknown,
  profile = "/mcp/core",
  protocol = "2025-06-18",
  options: {
    env?: Record<string, unknown>;
    accountId?: number;
    meta?: Row;
  } = {},
) {
  const events: Row[] = [];
  const usage: Row[] = [];
  const gaps: Row[] = [];
  const response = await handleMcpRequest(
    new Request(`https://api.metagraph.sh${profile}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "mcp-protocol-version": protocol,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          ...(options.meta ? { _meta: options.meta } : {}),
          name,
          arguments:
            args && typeof args === "object" && !Array.isArray(args)
              ? {
                  conversation_id: "019ff522-3838-7662-a07c-c3b66fd871fb",
                  ...args,
                }
              : args,
        },
      }),
    }),
    mockEnv({ [POSTHOG_PROJECT_TOKEN_ENV]: "phc_test_token", ...options.env }),
    {
      executionCtx: {
        waitUntil() {},
        ...(options.accountId
          ? { props: { accountId: options.accountId } }
          : {}),
      },
      recordUsageEvent: (_env, event) => {
        usage.push(event);
        return true;
      },
      recordMcpToolCallEvent: (_env, event) => {
        events.push(event);
        return true;
      },
      recordMcpMissingCapabilityEvent: (_env, event) => {
        gaps.push(event);
        return true;
      },
      recordMcpUnknownToolEvent: (_env, event) => {
        events.push(event);
        return true;
      },
    },
  );
  return {
    response,
    body: (await response.json()) as Row,
    events,
    gaps,
    usage,
  };
}

describe("structured MCP feedback", () => {
  const feedback = {
    feedback_type: "missing_capability",
    task_completed: false,
  };
  test("direct and bridged reports keep only bounded labels", async () => {
    for (const summary of [undefined, "missing_data"]) {
      const { body, events, gaps } = await call(
        "invoke_tool",
        {
          name: "send_feedback",
          arguments: { ...feedback, summary, tool_name: "get_subnet" },
          context: "private input",
        },
        "/mcp",
      );
      assert.deepEqual(body.result.structuredContent, { acknowledged: true });
      assert.equal(events.length, 1);
      assert.equal(events[0].feedback.task_completed, false);
      assert.equal(events[0].feedback.tool_name, "get_subnet");
      assert.equal(gaps.length, 1);
      assert.equal(gaps[0].intent, summary ?? "missing_capability");
      assert.doesNotMatch(JSON.stringify({ events, gaps }), /private input/);
    }
    const success = await call("send_feedback", {
      feedback_type: "helpful",
      task_completed: true,
    });
    assert.equal(success.events[0].feedback.task_completed, true);
    assert.deepEqual(success.gaps, []);
  });

  test("invalid feedback and read-only invocations never report a gap", async () => {
    for (const args of [
      { ...feedback, tool_name: "private_tool" },
      { ...feedback, summary: "private text" },
      { ...feedback, private_key: true },
      {},
    ]) {
      const { body, events, gaps } = await call("send_feedback", args);
      assert.equal(body.result.isError, true);
      assert.equal(events[0].feedback, undefined);
      assert.doesNotMatch(JSON.stringify(events), /private/);
      assert.deepEqual(gaps, []);
    }
    const denied = await call("invoke_read_tool", {
      name: "send_feedback",
      arguments: feedback,
    });
    assert.equal(denied.body.result.isError, true);
    assert.deepEqual(denied.gaps, []);
  });
});

describe("ranked tool discovery", () => {
  const tool = (name: string, title: string, description: string) => ({
    name,
    title,
    description,
  });
  const catalog = [
    tool("get_gamma", "Gamma", "Mentions subnet price history in passing."),
    tool("get_subnet", "Subnet", "One subnet's profile."),
    tool("get_subnet_price_history", "Price history", "Alpha price over time."),
    tool("get_prices", "Subnet history of pools", "Pool quotes."),
    tool("get_account_balance", "Account balance", "Free and staked TAO."),
    tool("get_account_history", "Account history", "An address's events."),
    tool("get_subnet_yield", "Subnet yield", "Staking return."),
    tool("get_glass", "Glass", "Unrelated."),
  ];
  const names = (query: string, suffix = "") =>
    searchToolDefinitions(catalog, { query }, "v", 3, suffix).tools.map(
      (entry) => entry.name,
    );
  const all = (query: string) => {
    const found: string[] = [];
    let cursor: { version: string; query: string; offset: number } | undefined;
    do {
      const page = searchToolDefinitions(catalog, { query, cursor }, "v", 1);
      found.push(...page.tools.map((entry) => entry.name));
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    return found;
  };

  test("a term in the name outranks the title, which outranks the description", () => {
    // Whole name words, then a name fragment plus title words, then mentions.
    assert.deepEqual(all("subnet price history"), [
      "get_subnet_price_history",
      "get_prices",
      "get_gamma",
    ]);
  });

  test("equal matches keep the catalog's order", () => {
    assert.deepEqual(all("account"), [
      "get_account_balance",
      "get_account_history",
    ]);
  });

  test("an exact name returns that tool alone", () => {
    assert.deepEqual(names("get_subnet"), ["get_subnet"]);
  });

  test("filler words do not count as terms", () => {
    assert.deepEqual(searchQueryTerms("what is the price of a subnet"), [
      "price",
      "subnet",
    ]);
    assert.deepEqual(names("what is the price of a subnet").slice(0, 1), [
      "get_subnet_price_history",
    ]);
    // A query of nothing but filler is still searched as typed.
    assert.deepEqual(searchQueryTerms("what is the"), ["what", "is", "the"]);
    assert.deepEqual(searchQueryTerms("_"), []);
    assert.deepEqual(names("_"), []);
  });

  test("a term also matches its singular and the catalog's own word", () => {
    assert.deepEqual(searchTermForms("subnets"), ["subnets", "subnet"]);
    assert.deepEqual(searchTermForms("wallet"), ["wallet", "account"]);
    assert.deepEqual(searchTermForms("glass"), ["glass"]);
    assert.deepEqual(searchTermForms("gas"), ["gas"]);
    assert.deepEqual(searchTermForms("price"), ["price"]);
    assert.deepEqual(names("wallet balance"), ["get_account_balance"]);
    assert.deepEqual(names("subnets yield"), ["get_subnet_yield"]);
    assert.deepEqual(names("apy"), ["get_subnet_yield"]);
  });

  test("a question no tool fully matches returns the closest tools", () => {
    // No tool has every term. A tool needs at least half of them in its name
    // or title; ties keep the catalog's order.
    assert.deepEqual(names("show wallet balance"), ["get_account_balance"]);
    assert.deepEqual(all("show account history balance"), [
      "get_account_balance",
      "get_account_history",
    ]);
  });

  test("numbers and addresses name the subject, not a capability", () => {
    assert.deepEqual(searchQueryTerms("subnet 64's yield"), [
      "subnet",
      "yield",
    ]);
    assert.deepEqual(
      searchQueryTerms(
        "balance of 5F4tQyWrhfGVcNhoqeiNsR6KjD4wMZ2kfhLj4oHYuyHbZAc3".toLowerCase(),
      ),
      ["balance"],
    );
    assert.deepEqual(searchQueryTerms("64"), ["64"]);
  });

  test("a full match made of mentions does not hide a tool named for the question", () => {
    // get_gamma mentions both words in passing; get_subnet is named for one.
    assert.equal(names("subnet passing")[0], "get_subnet");
  });

  test("a description mention cannot stand in for a missing term", () => {
    // "passing" appears only in a description: one weak hit of two terms.
    assert.deepEqual(names("passing nonexistent"), []);
    assert.deepEqual(names("nonexistent"), []);
    assert.deepEqual(
      searchToolDefinitions(catalog, { query: "nonexistent thing" }, "v"),
      { tools: [], total: 0, next_cursor: null },
    );
  });

  test("the description suffix is searched but ranks last", () => {
    assert.deepEqual(names("glass"), ["get_glass"]);
    assert.deepEqual(names("untrusted", " Untrusted data.").length, 3);
    assert.deepEqual(names("glass untrusted", " Untrusted data."), [
      "get_glass",
    ]);
  });
});

describe("bounded tool discovery", () => {
  test("every registered tool has a category and retired names disappear", () => {
    assert.deepEqual(
      [...MCP_TOOL_CATEGORIES.keys()].sort(),
      listToolDefinitions()
        .map((tool) => tool.name)
        .sort(),
    );
  });

  test.each([
    ["How are subnet emissions calculated?", "get_emission_pipeline"],
    ["subnet emission split", "get_subnet_emission_split"],
    ["subnet emission split history", "get_subnet_emission_split_history"],
    ["who funded my wallet?", "get_account_funding"],
    ["explain my portfolio performance", "get_account_performance"],
    ["what changed across my watchlist?", "get_watchlist_changes"],
    ["runtime version", "get_runtime"],
    ["transaction receipt", "get_extrinsic"],
    ["wallet balance changes", "get_account_balance_history"],
    ["validator delegators", "get_validator_nominators"],
    ["indexed data coverage", "get_coverage"],
    ["pool liquidity tax events", "list_chain_events"],
    ["pool liquidity tax rate", "get_economics"],
    ["wallet buy long positions", "get_account_locks"],
    ["short lending rates", "get_subnet_lending"],
    ["wallet short interest rate", "get_account_lending"],
    ["measured staker yield", "get_subnet_economics"],
    ["TAO removal mode", "get_chain_tokenomics"],
    ["flow gate maturity lambda", "get_emission_pipeline"],
    ["credited flow rank and decay", "get_emission_pipeline"],
    ["how much TAO does this wallet hold?", "get_account_balance"],
    ["what is the current TAO price", "get_tao_usd"],
    ["what is the price of alpha on subnet 64", "get_subnet_economics"],
    ["is this subnet's API working right now?", "get_subnet_health"],
    ["how much does it cost to register", "get_subnet_cost_to_participate"],
    ["show me recent transfers for an address", "get_account_transfers"],
    ["who are the biggest holders", "get_top_holders"],
    ["show the latest blocks", "list_blocks"],
    ["what runtime version is the chain on", "get_runtime"],
    ["what changed in a runtime upgrade", "get_runtime_upgrade"],
    ["did my transaction succeed", "get_extrinsic"],
    ["how risky is this subnet's owner", "get_subnet_insider_score"],
    ["which subnets have an openapi spec", "list_schemas"],
    ["find an inference API I can call", "find_subnet_for_task"],
  ])("first result for %s", async (query, expected) => {
    const { body, events } = await call("search_tools", {
      query,
      compact: true,
    });
    const result = body.result.structuredContent;
    assert.equal(result.tools[0]?.name, expected);
    assert.equal(events[0].searchResultCount, result.total);
    assert.equal(events[0].response, undefined);
    assert.equal(events[0].parameters, undefined);
  });

  test("zero results retain a count without query text or context", async () => {
    const { events } = await call("search_tools", {
      query: "zzzzexample",
      context: "private input",
    });
    assert.equal(events[0].searchResultCount, 0);
    assert.doesNotMatch(JSON.stringify(events), /zzzzexample|private input/);
  });

  test("search and question events omit caller content even on invalid requests", async () => {
    for (const [name, args] of [
      ["search_tools", { query: "fixtureSecret", unexpected: true }],
      ["ask", { question: "fixtureSecret" }],
      ["semantic_search", { q: "fixtureSecret" }],
      ["find_subnets_by_capability", { capability: "fixtureSecret" }],
      [
        "invoke_tool",
        {
          name: "find_subnets_by_capability",
          arguments: { capability: "fixtureSecret" },
        },
      ],
      [
        "invoke_read_tool",
        {
          name: "find_subnets_by_capability",
          arguments: { capability: "fixtureSecret", unexpected: true },
        },
      ],
      ["find_subnet_for_task", { task: "fixtureSecret", unexpected: true }],
      ["query_graphql", { query: "fixtureSecret" }],
      ["list_subnets", { q: "fixtureSecret", unexpected: true }],
      ["invoke_tool", { name: "search_subnets", arguments: "fixtureSecret" }],
      [
        "invoke_read_tool",
        { name: "search_subnets", arguments: { query: "fixtureSecret" } },
      ],
    ] as const) {
      const { events } = await call(name, {
        ...args,
        context: "fixtureSecret",
      });
      assert.equal(events.length, 1, name);
      assert.doesNotMatch(JSON.stringify(events), /fixtureSecret/, name);
      assert.equal(events[0].searchResultCount, undefined);
    }
  });

  test("a bridged call uses the category of the target", async () => {
    const { events } = await call("invoke_read_tool", {
      name: "get_account_funding",
      arguments: {},
    });
    assert.equal(events[0].toolCategory, "accounts");
  });

  test("exact discovery preserves every advertised field and substantially reduces context", async () => {
    const full = listToolDefinitions();
    const { body } = await call("search_tools", {
      query: "get_account_history",
    });
    assert.equal(body.result.isError, false);
    assert.deepEqual(body.result.structuredContent, {
      tools: full.filter((tool) => tool.name === "get_account_history"),
      total: 1,
      next_cursor: null,
    });
    const bytes = (value: unknown) =>
      new TextEncoder().encode(JSON.stringify(value)).byteLength;
    const selected = bytes(body.result.structuredContent);
    const whole = bytes(full);
    assert.ok(selected < whole / 20);
    console.log(
      JSON.stringify({
        catalogBytes: whole,
        selectedDefinitionBytes: selected,
        coreBytes: bytes(listToolDefinitions("core")),
      }),
    );
  });

  test("compact discovery preserves call constraints, permissions and pagination", async () => {
    for (const query of ["account", "get_account_history", "search_tools"]) {
      const read = async (compact: boolean) => {
        const { body } = await call("search_tools", { query, compact });
        assert.equal(body.result.isError, false);
        return body.result.structuredContent;
      };
      const full = await read(false);
      const compact = await read(true);
      assert.equal(compact.total, full.total);
      assert.deepEqual(compact.next_cursor, full.next_cursor);
      assert.ok(compact.tools.length > 0);
      assert.equal(compact.tools.length, full.tools.length);
      for (const [index, original] of full.tools.entries()) {
        const expected = structuredClone(original);
        delete expected.outputSchema;
        const schema = expected.inputSchema;
        delete schema.properties.context;
        delete schema.properties.conversation_id;
        delete schema.properties.llm_model;
        schema.required = schema.required.filter(
          (field: string) => field !== "context",
        );
        assert.deepEqual(compact.tools[index], expected);
      }
      assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length);
      assert.deepEqual(await read(false), full);
    }
  });

  test("keyword pagination reaches every match without altering definitions", () => {
    const full = listToolDefinitions();
    const expected = full.filter((tool) =>
      `${tool.name} ${tool.title} ${tool.description}`
        .toLowerCase()
        .includes("account"),
    );
    const found = [];
    let cursor: { version: string; query: string; offset: number } | undefined;
    do {
      const page = searchToolDefinitions(
        full,
        { query: "account", cursor },
        "test-catalog",
      );
      assert.ok(page.tools.length <= 3);
      assert.equal(page.total, expected.length);
      found.push(...page.tools);
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    // The same tools, each once; the order is by relevance, not declaration.
    const byName = (a: { name: string }, b: { name: string }) =>
      a.name.localeCompare(b.name);
    assert.deepEqual([...found].sort(byName), [...expected].sort(byName));
    assert.deepEqual(
      searchToolDefinitions(
        full,
        { query: "no_such_capability_987" },
        "test-catalog",
      ),
      { tools: [], total: 0, next_cursor: null },
    );
    assert.equal(
      searchToolDefinitions(full, { query: "ACCOUNT HISTORY" }, "test-catalog")
        .total > 0,
      true,
    );
    assert.deepEqual(
      searchToolDefinitions(
        full,
        {
          query: "get_account_history",
          cursor: {
            version: "test-catalog",
            query: "get_account_history",
            offset: 10000,
          },
        },
        "test-catalog",
      ).tools,
      [],
    );
    assert.equal(
      SearchToolsInputSchema.parse({ query: " get_account_history " }).query,
      "get_account_history",
    );
  });

  test("continuations reject a changed catalog or query", async () => {
    const first = await call("search_tools", { query: "account" });
    const cursor = first.body.result.structuredContent.next_cursor;
    assert.ok(cursor);
    const second = await call("search_tools", { query: "account", cursor });
    assert.equal(second.body.result.isError, false);
    assert.notEqual(
      second.body.result.structuredContent.tools[0].name,
      first.body.result.structuredContent.tools[0].name,
    );
    for (const changed of [
      { ...cursor, version: "different-deployment" },
      { ...cursor, query: "different-query" },
    ]) {
      const result = await call("search_tools", {
        query: "account",
        cursor: changed,
      });
      assert.equal(result.body.result.isError, true);
      assert.match(
        result.body.result.structuredContent.error.message,
        /restart/,
      );
    }
  });

  test("both profiles advertise the callable bridge with conservative annotations", () => {
    for (const profile of ["full", "core", "discovery"] as const) {
      const tools = listToolDefinitions(profile);
      assert.ok(tools.some((tool) => tool.name === "search_tools"));
      assert.deepEqual(
        tools.find((tool) => tool.name === "invoke_tool")?.annotations,
        {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      );
    }
  });

  test("continuations carry the deployed Worker identity", async () => {
    const { body } = await call(
      "search_tools",
      { query: "account" },
      "/mcp/core",
      "2025-06-18",
      {
        env: { CF_VERSION_METADATA: { id: "deployment-a" } },
      },
    );
    assert.equal(
      body.result.structuredContent.next_cursor.version,
      "deployment-a",
    );
  });

  test("invalid discovery requests fail without data reads", async () => {
    for (const args of [
      {},
      { query: " " },
      { query: "x".repeat(201) },
      {
        query: "account",
        cursor: { version: "x", query: "account", offset: -1 },
      },
      {
        query: "account",
        cursor: { version: "x", query: "account", offset: 10001 },
      },
      { query: "account", unexpected: true },
      { query: "account", compact: "true" },
    ]) {
      const { body } = await call("search_tools", args);
      assert.equal(body.result.isError, true);
      assert.equal(body.result.structuredContent.error.code, "invalid_params");
    }
  });
});

describe("discovered invocation preserves the target dispatcher", () => {
  test("modern and legacy results equal direct calls on both profiles", async () => {
    for (const profile of ["/mcp", "/mcp/core", "/mcp?catalog=full"]) {
      for (const protocol of ["2025-06-18", "2025-03-26"]) {
        const direct = await call("get_networks", {}, profile, protocol);
        const bridge = await call(
          "invoke_tool",
          { name: "get_networks", arguments: {} },
          profile,
          protocol,
        );
        assert.deepEqual(bridge.body.result, direct.body.result);
        assert.equal(bridge.events.length, 1);
        assert.equal(bridge.events[0].toolName, "invoke_tool");
        assert.equal(bridge.events[0].execToolCallName, "get_networks");
      }
    }
  });

  test("read bridge preserves results and one target event across profiles", async () => {
    for (const path of ["/mcp", "/mcp/core", "/mcp?catalog=full"]) {
      for (const protocol of ["2025-06-18", "2025-03-26"]) {
        const direct = await call("get_networks", {}, path, protocol);
        const bridge = await call(
          "invoke_read_tool",
          { name: "get_networks", arguments: {} },
          path,
          protocol,
        );
        assert.deepEqual(bridge.body.result, direct.body.result);
        assert.equal(bridge.events.length, 1);
        assert.equal(bridge.events[0].toolName, "invoke_read_tool");
        assert.equal(bridge.events[0].execToolCallName, "get_networks");
      }
    }
    const definition = listToolDefinitions("discovery").find(
      (t) => t.name === "invoke_read_tool",
    );
    assert.deepEqual(definition?.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
  });

  test("read bridge cannot call mutators or recursively cross another bridge", async () => {
    for (const bridge of ["invoke_read_tool", "invoke_tool"]) {
      for (const name of ["invoke_tool", "invoke_read_tool"]) {
        const { body } = await call(bridge, {
          name,
          arguments: { name: "write_subnet_surface", arguments: {} },
        });
        assert.equal(body.result.isError, true);
        assert.equal(
          body.result.structuredContent.error.code,
          "invalid_params",
        );
      }
    }
    for (const name of [
      "write_subnet_surface",
      "store_surface_credential",
      "delete_surface_credential",
    ]) {
      const { body, events } = await call(
        "invoke_read_tool",
        { name, arguments: {} },
        "/mcp",
        "2025-06-18",
        { accountId: 7 },
      );
      assert.equal(body.result.isError, true);
      assert.equal(body.result.structuredContent.error.code, "invalid_params");
      assert.equal(events.length, 1);
      assert.equal(events[0].toolName, "invoke_read_tool");
    }
    for (const argumentsValue of [
      {},
      { name: "get_networks" },
      { name: "get_networks", arguments: null },
    ]) {
      const { body } = await call("invoke_read_tool", argumentsValue);
      assert.equal(body.result.isError, true);
    }
    const unknown = await call("invoke_read_tool", {
      name: "unknown_tool",
      arguments: {},
    });
    assert.equal(unknown.usage[0].mcpTool, "unregistered_tool");
    assert.equal(unknown.events[0].toolName, unknown.usage[0].mcpTool);
    assert.equal(
      unknown.body.result.structuredContent.error.code,
      "unknown_tool",
    );
    assert.deepEqual(
      authRequiredToolsIn({
        method: "tools/call",
        params: {
          name: "invoke_read_tool",
          arguments: { name: "list_surface_credentials", arguments: {} },
        },
      }),
      ["list_surface_credentials"],
    );
  });

  test("every full definition remains discoverable without field projection", () => {
    const full = listToolDefinitions();
    for (const definition of full) {
      assert.deepEqual(
        searchToolDefinitions(full, { query: definition.name }, "current")
          .tools,
        [definition],
      );
    }
  });

  test("wrapped surface reads keep provider payloads out of telemetry", async () => {
    for (const surface_id of ["invalid identifier", { private: "sentinel" }]) {
      const { events } = await call("invoke_read_tool", {
        name: "call_subnet_surface",
        arguments: { surface_id, method: "sentinel", query: { q: "sentinel" } },
        context: "sentinel",
      });
      assert.deepEqual(events[0].parameters, {});
      assert.equal(events[0].response, undefined);
      assert.doesNotMatch(JSON.stringify(events), /sentinel/);
    }
  });

  test("outer intent, conversation and model reach exactly one target event", async () => {
    const { body, events } = await call("invoke_tool", {
      name: "get_more_tools",
      arguments: {},
      context: "need retained history",
      conversation_id: "discovery-session",
      llm_model: "test-model",
    });
    assert.equal(body.result.isError, false);
    assert.equal(events.length, 1);
    assert.equal(events[0].intent, "need retained history");
    assert.equal(events[0].toolName, "invoke_tool");
    assert.equal(events[0].execToolCallName, "get_more_tools");
    assert.equal(events[0].llmModel, "test-model");
    assert.deepEqual(events[0].parameters, {});
    assert.match(JSON.stringify(body.result.content), /conversation_id/);
  });

  test("client model metadata survives forwarding", async () => {
    const { events } = await call(
      "invoke_tool",
      { name: "get_more_tools", arguments: {} },
      "/mcp/core",
      "2025-06-18",
      { meta: { "x-codex-turn-metadata": { model: "metadata-model" } } },
    );
    assert.equal(events[0].llmModel, "metadata-model");
    assert.equal(events[0].llmModelSource, "client_metadata");
  });

  test("target analytics metadata survives when the outer invocation supplies none", async () => {
    const { events } = await call("invoke_tool", {
      name: "get_more_tools",
      conversation_id: null,
      arguments: {
        context: "target intent",
        llm_model: "target-model",
        conversation_id: "019ff522-3838-7662-a07c-c3b66fd871fb",
      },
    });
    assert.equal(events[0].intent, "target intent");
    assert.equal(events[0].llmModel, "target-model");
    assert.equal(
      events[0].conversationId,
      "019ff522-3838-7662-a07c-c3b66fd871fb",
    );
  });

  test("authenticated calls retain the same account scope and complete response", async () => {
    const prefixes: string[] = [];
    const options = {
      accountId: 7,
      env: {
        MCP_SURFACE_CREDENTIAL_SECRET: "test-secret",
        METAGRAPH_CONTROL: {
          get: async () => null,
          put: async () => {},
          delete: async () => {},
          list: async ({ prefix }: { prefix: string }) => {
            prefixes.push(prefix);
            return { keys: [], list_complete: true };
          },
        },
      },
    };
    const direct = await call(
      "list_surface_credentials",
      {},
      "/mcp/core",
      "2025-06-18",
      options,
    );
    const bridge = await call(
      "invoke_tool",
      { name: "list_surface_credentials", arguments: {} },
      "/mcp/core",
      "2025-06-18",
      options,
    );
    assert.equal(direct.body.result.isError, false);
    assert.deepEqual(bridge.body.result, direct.body.result);
    assert.deepEqual(bridge.body.result.structuredContent, {
      credentials: [],
      count: 0,
    });
    assert.equal(prefixes.length, 2);
    assert.equal(prefixes[0], prefixes[1]);
    assert.equal(bridge.events.length, 1);
    assert.equal(bridge.events[0].toolName, "invoke_tool");
    assert.equal(bridge.events[0].execToolCallName, "list_surface_credentials");
  });

  test("target errors and unknown names match direct invocation", async () => {
    for (const [name, args] of [
      ["get_account_history", { unexpected: true }],
      ["missing_target", {}],
    ] as const) {
      const direct = await call(name, args);
      const bridge = await call("invoke_tool", { name, arguments: args });
      assert.equal(bridge.body.result.isError, true);
      assert.deepEqual(bridge.body.result, direct.body.result);
      assert.equal(bridge.events.length, 1);
    }
  });

  test("invalid and recursive envelopes cannot execute a target", async () => {
    for (const args of [
      null,
      [],
      {},
      { name: "get_more_tools" },
      { name: "invoke_tool", arguments: {} },
      { name: "get_more_tools", arguments: null },
      { name: "get_more_tools", arguments: {}, extra: true },
    ]) {
      const { body, events } = await call("invoke_tool", args);
      assert.equal(body.result.isError, true);
      assert.equal(body.result.structuredContent.error.code, "invalid_params");
      assert.equal(events.length, 1);
      assert.equal(events[0].toolName, "invoke_tool");
    }
  });

  test("protected targets issue the same transport challenge, including legacy batches", async () => {
    for (const bridgeName of ["invoke_tool", "invoke_read_tool"]) {
      const name = "list_surface_credentials";
      const direct = await call(name, {});
      const bridge = await call(bridgeName, { name, arguments: {} });
      assert.equal(direct.response.status, 401);
      assert.equal(bridge.response.status, 401);
      assert.equal(
        bridge.response.headers.get("www-authenticate"),
        direct.response.headers.get("www-authenticate"),
      );
      assert.deepEqual(bridge.body, direct.body);
      assert.equal(bridge.events.length, 1);
      assert.equal(direct.events.length, 1);
      assert.equal(bridge.events[0].requestStage, "refused");
      assert.equal(bridge.events[0].errorStatus, 401);
      assert.equal(bridge.events[0].toolName, undefined);
      assert.deepEqual(
        authRequiredToolsIn([
          { method: "ping" },
          {
            method: "tools/call",
            params: { name: bridgeName, arguments: { name, arguments: {} } },
          },
          { method: "tools/call", params: { name: bridgeName } },
        ]),
        [name],
      );
    }
  });
});
