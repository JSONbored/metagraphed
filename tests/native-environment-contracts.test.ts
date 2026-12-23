import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "vitest";
import {
  NATIVE_ROLE_DEFAULTS,
  NATIVE_REQUIRED_SECRETS,
  NATIVE_SETTING_KEYS,
  nativeRuntimeSettings,
  nativeSettingsByOwner,
} from "../src/native-runtime-settings.ts";
import {
  NATIVE_SOURCE_RELATIONS,
  nativeSourceDefinitions,
  nativeSource,
  assertNativeSequencePrivileges,
} from "../src/native-source-manifest.ts";
import type { NativeSource } from "../src/native-api-process.ts";
import type { NativeCronOwner } from "../src/pg-cron.ts";
import type { NativeSettingsByOwner } from "../src/native-runtime-settings.ts";
import { NATIVE_RATE_POLICIES } from "../src/native-rate-policies.ts";
import { NATIVE_CONFORMANCE_CONTRACT } from "../src/native-conformance-contract.ts";

const owners = {
  app: "owner",
  auth: "owner",
  chain: "owner",
  jobs: "owner",
  realtime: "owner",
  search: "owner",
  state: "owner",
  market: "owner",
  ops: "owner",
  registry: "owner",
};
const credentials = (owner: NativeCronOwner) =>
  Object.fromEntries(
    NATIVE_REQUIRED_SECRETS[owner].map((key) => [key, "fixture-value"]),
  );

test("the cross-repo conformance-fixture identity is pinned, exact and frozen", () => {
  // Paired pin with JSONbored/subnet-ops metagraphed/native-app/ci.py
  // (metagraphed-infra#883): the fleet conformance run refuses descriptors
  // with any other identity, so changing a value here without the fleet-side
  // bump fails there, and a fleet-side bump without this deliberate diff
  // fails here. Exact literals on purpose -- no derivation, no drift.
  assert.deepEqual(NATIVE_CONFORMANCE_CONTRACT, {
    publicFixtureFormat: "metagraphed.native-public-conformance-fixture.v1",
    stakeFixtureFormat: "metagraphed.native-stake-conformance-fixture.v1",
    schemaContract: 4,
    databaseVersionFloor: 180000,
    databaseVersionCeiling: 190000,
    serveLogin: "metagraphed_serve_login",
  });
  assert(Object.isFrozen(NATIVE_CONFORMANCE_CONTRACT));
});

test("native settings retain reviewed feature defaults without legacy selectors", () => {
  // The defaults were held equal to the API, data and registry Worker configs'
  // vars until those configs retired; they are the declaration now, so what is
  // held here is that no retired selector came back.
  const retired = [
    "D1_STATE_TABLES",
    "D1_EXPORT_REVISIONS",
    "METAGRAPH_AI_GATEWAY",
    "ANALYTICS_ENGINE_SQL_TOKEN",
    "ACCOUNT_HISTORY_ASSET_RELEASE",
    "HISTORY_ASSET_RELEASE",
    "NATIVE_HISTORY_ASSET_RELEASE",
  ];
  for (const owner of ["api", "data", "registry"] as const) {
    for (const key of retired)
      assert.equal(Object.hasOwn(NATIVE_ROLE_DEFAULTS[owner], key), false);
    assert(Object.isFrozen(NATIVE_ROLE_DEFAULTS[owner]));
    assert(Object.isFrozen(NATIVE_REQUIRED_SECRETS[owner]));
    const input = credentials(owner);
    const value = nativeRuntimeSettings(owner, input);
    assert(Object.isFrozen(value));
    input[NATIVE_REQUIRED_SECRETS[owner][0]] = "mutated";
    assert.equal(value[NATIVE_REQUIRED_SECRETS[owner][0]], "fixture-value");
  }
  assert(Object.isFrozen(NATIVE_SETTING_KEYS));
  const supplemental = readFileSync(
    new URL("../workers/native-env.d.ts", import.meta.url),
    "utf8",
  );
  const constructedOrRetired = new Set([
    "METAGRAPH_AI_GATEWAY",
    "RAW_CAPTURE_STORAGE",
  ]);
  for (const name of [
    "RuntimeSecretEnv",
    "ChainHeadPollEnv",
    "RawCaptureLaneEnv",
    "RpcUsageStoreEnv",
  ]) {
    const body = supplemental
      .split(`interface ${name} {`, 2)[1]!
      .split("\n}", 1)[0]!;
    for (const [, key] of body.matchAll(/^ {2}([A-Z][A-Z0-9_]+)\?: string;/gm))
      assert(
        constructedOrRetired.has(key!) ||
          (NATIVE_SETTING_KEYS as readonly string[]).includes(key!),
        `Native scalar setting is unreviewed: ${key}`,
      );
  }
});

test("the Env declares exactly the rate limits the native policies bind", () => {
  // workers/native-env.d.ts names each limiter by hand, so the set it declares
  // is held to the policies every owner receives, in both directions: a policy
  // with no member is an untyped binding, and a member with no policy is a
  // binding no environment carries.
  const declared = readFileSync(
    new URL("../workers/native-env.d.ts", import.meta.url),
    "utf8",
  );
  const member = /^ {2}([A-Z0-9_]+_RATE_LIMITER[A-Z0-9_]*)\??: RateLimit;/gm;
  const limiters = new Set(
    [...declared.matchAll(member)].map(([, name]) => name!),
  );
  assert(limiters.size > 0, "no rate limiter member was read");
  assert.deepEqual(
    [...limiters].sort(),
    NATIVE_RATE_POLICIES.map((policy) => policy.binding).sort(),
  );
});

test("settings reject missing credentials, unknown objects and disabled active features", () => {
  assert.throws(
    () => nativeRuntimeSettings("other" as NativeCronOwner, {}),
    /Unknown/,
  );
  for (const input of [null, undefined, [], 1, "settings"])
    assert.throws(
      () => nativeRuntimeSettings("api", input),
      /settings are required/,
    );
  assert.throws(
    () => nativeRuntimeSettings("registry", {}),
    /REGISTRY_SYNC_SECRET/,
  );
  const registry = credentials("registry");
  for (const value of [null, 1, {}, "\0", "x".repeat(65537)])
    assert.throws(
      () =>
        nativeRuntimeSettings("registry", {
          ...registry,
          REGISTRY_SYNC_SECRET: value,
        }),
      /Invalid native setting/,
    );
  for (const key of [
    "D1_STATE",
    "D1_STATE_TABLES",
    "AI",
    "HYPERDRIVE",
    "UNKNOWN",
  ])
    assert.throws(
      () => nativeRuntimeSettings("registry", { ...registry, [key]: "value" }),
      /Unsupported/,
    );
  assert.throws(
    () =>
      nativeRuntimeSettings(
        "registry",
        Object.fromEntries(
          Array.from({ length: 257 }, (_, index) => [String(index), "value"]),
        ),
      ),
    /count budget/,
  );
  assert.throws(
    () =>
      nativeRuntimeSettings("api", {
        ...credentials("api"),
        METAGRAPH_ENABLE_AI: "false",
      }),
    /preserve active setting/,
  );
  assert.throws(
    () =>
      nativeRuntimeSettings("data", {
        ...credentials("data"),
        SYNC_QUEUE_LANES: "",
      }),
    /preserve active setting/,
  );
});

test("the GitHub read tokens are optional, and are carried when supplied", () => {
  // Their readers fall back to unauthenticated reads of public repositories.
  // A required token forces a placeholder, and GitHub answers a placeholder
  // 401, which is worse than sending none.
  for (const key of [
    "GITHUB_TOKEN",
    "GITHUB_SIGNALS_TOKEN",
    "GITHUB_SIGNALS_TOKEN_FILE",
    "LANE_ALARM_GITHUB_TOKEN_FILE",
  ] as const) {
    assert(
      !(NATIVE_REQUIRED_SECRETS.api as readonly string[]).includes(key),
      `${key} must not be a required credential`,
    );
    const without = nativeRuntimeSettings("api", credentials("api"));
    assert.equal(without[key], undefined);
    const supplied = nativeRuntimeSettings("api", {
      ...credentials("api"),
      [key]: "fixture-token",
    });
    assert.equal(supplied[key], "fixture-token");
  }
});

test("native owners require credentials used by active entrypoint gates", () => {
  for (const [owner, filename] of [
    ["api", "api.ts"],
    ["data", "data-api.ts"],
  ] as const) {
    const entry = readFileSync(
      new URL("../workers/" + filename, import.meta.url),
      "utf8",
    );
    for (const [, key] of entry.matchAll(
      /if \(!env\.([A-Z_]*(?:SECRET|TOKEN|KEY))\)/g,
    ))
      assert(
        (NATIVE_REQUIRED_SECRETS[owner] as readonly string[]).includes(key!),
        `Native ${owner} credential gate is unreviewed: ${key}`,
      );
  }
});

test("native authentication declares each rate-limit policy once, bounded and frozen", () => {
  // These were held equal to the retired Worker configs' `ratelimits`; the
  // native list is the declaration now (tests/api-tiers.test.ts pins each
  // ceiling against the limit its 429 advertises).
  const bindings = NATIVE_RATE_POLICIES.map((policy) => policy.binding);
  assert.equal(new Set(bindings).size, bindings.length);
  assert(bindings.length >= 30);
  for (const policy of NATIVE_RATE_POLICIES) {
    assert(Number.isSafeInteger(policy.limit) && policy.limit > 0);
    assert(Number.isSafeInteger(policy.period) && policy.period > 0);
  }
  assert(NATIVE_RATE_POLICIES.every(Object.isFrozen));
});

test("owner settings refuse mismatched internal credentials", () => {
  const input = {
    api: credentials("api"),
    data: credentials("data"),
    registry: credentials("registry"),
  };
  assert(Object.isFrozen(nativeSettingsByOwner(input)));
  for (const value of [null, 1, [], { ...input, other: {} }])
    assert.throws(
      () => nativeSettingsByOwner(value),
      /three application owners/,
    );
  assert.throws(() => nativeSettingsByOwner({}), /settings are required/);
  assert.throws(
    () =>
      nativeSettingsByOwner({
        ...input,
        data: { ...input.data, API_KEY_LOOKUP_INTERNAL_TOKEN: "different" },
      }),
    /credential differs/,
  );
  assert.throws(
    () =>
      nativeSettingsByOwner({
        ...input,
        registry: { REGISTRY_SYNC_SECRET: "different" },
      }),
    /REGISTRY_SYNC_SECRET/,
  );
});

test("source ownership covers runtime DDL with separate read-only views", () => {
  const declarations = new Map<string, Set<string>>();
  const directory = new URL("../migrations/postgres/", import.meta.url);
  for (const file of readdirSync(directory)
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    const text = readFileSync(new URL(file, directory), "utf8");
    // A later migration can retire a table or view (0056 retires the
    // identity staging twins per infra#820); the census is what the
    // fully-applied tree leaves, so a DROP subtracts its CREATE. Files
    // iterate in name order, which is apply order, and statements in text
    // order, so a view a file drops and recreates (0063) stays declared.
    // A single DROP can retire several dependent relations together (0135).
    for (const match of text.matchAll(
      /(CREATE|DROP)\s+(TABLE|VIEW)\s+(?:IF (?:NOT )?EXISTS\s+)?([a-z_]+\.[a-z_0-9]+(?:\s*,\s*[a-z_]+\.[a-z_0-9]+)*)/g,
    )) {
      const [, verb, kind, relations] = match;
      for (const relation of relations!.split(",")) {
        const [schema, table] = relation.trim().split(".");
        if (
          schema === "source_meta" ||
          (schema === "app" && table!.startsWith("_"))
        )
          continue;
        const name = schema + (kind === "VIEW" ? "_views" : "");
        if (verb === "DROP") {
          declarations.get(name)?.delete(table!);
          // A schema whose every relation is dropped declares no source.
          if (declarations.get(name)?.size === 0) declarations.delete(name);
          continue;
        }
        if (!declarations.has(name)) declarations.set(name, new Set());
        declarations.get(name)!.add(table!);
      }
    }
  }
  // The 0139 and 0150 repairs run only in the database scheduler. Require
  // their records to exist and keep them out of every runtime grant below.
  for (const record of [
    "legacy_stake_fill",
    "account_event_refill",
    "account_event_refill_kinds",
    "account_event_refill_unproved",
  ])
    assert.equal(declarations.get("chain")?.delete(record), true, record);
  const definitions = nativeSourceDefinitions(owners);
  assert.equal(definitions.length, declarations.size);
  for (const definition of definitions) {
    assert(Object.isFrozen(definition));
    assert(Object.isFrozen(definition.relations));
    assert.deepEqual(
      definition.relations,
      [...declarations.get(definition.name)!].sort(),
    );
    assert.equal(definition.owner, "owner");
    const views = definition.name.endsWith("_views");
    assert.equal(
      definition.schema,
      views ? definition.name.slice(0, -"_views".length) : definition.name,
    );
    assert.equal(definition.access, views ? "read" : "read-write");
  }
  for (const input of [
    null,
    [],
    { ...owners, extra: "owner" },
    { ...owners, app: "" },
    { ...owners, jobs: "unsafe-name" },
  ])
    assert.throws(
      () => nativeSourceDefinitions(input as typeof owners),
      /source owner|declared schemas/,
    );
  assert.throws(() => nativeSource(new Map(), "app"), /unavailable/);
});

test("sequence readiness observes every writable source without allocating identifiers", async () => {
  let writable: unknown = true;
  let rows = true;
  const calls: { text: string; values?: unknown[] }[] = [];
  const read = {
    async query<Row>(text: string, values?: unknown[]) {
      calls.push({ text, values });
      return (
        rows ? [{ relation: "items", sequence: "items_id_seq", writable }] : []
      ) as Row[];
    },
    async first<Row>() {
      return null as Row | null;
    },
  };
  const forbidden = async () => {
    throw new Error("readiness must not write");
  };
  const sql = Object.assign(forbidden, { unsafe: forbidden });
  const sources = new Map(
    nativeSourceDefinitions(owners).map((definition) => [
      definition.name,
      {
        ...definition,
        read,
        sql,
        producer: { ...read, run: forbidden, transaction: forbidden },
        transaction: forbidden,
      } as NativeSource,
    ]),
  );
  assert.equal(nativeSource(sources, "app"), sources.get("app"));
  await assertNativeSequencePrivileges(sources);
  // Every source but the read-only views sources is writable.
  assert.equal(
    calls.length,
    Object.keys(NATIVE_SOURCE_RELATIONS).filter(
      (name) => !name.endsWith("_views"),
    ).length,
  );
  assert(
    calls.every(
      (call) =>
        call.text.includes("'USAGE'") &&
        call.text.includes("'UPDATE'") &&
        !/nextval\s*\(/i.test(call.text),
    ),
  );
  for (const value of [false, null, 0]) {
    writable = value;
    await assert.rejects(
      assertNativeSequencePrivileges(sources),
      /sequence privilege/,
    );
  }
  rows = false;
  await assertNativeSequencePrivileges(sources);
});

test("a client-credentials declaration is read and validated at start", () => {
  const api = credentials("api");
  const declaration = JSON.stringify([
    { client_id: "automation-agent", secret_sha256: "a".repeat(64) },
  ]);
  const signing = { MCP_OAUTH_TOKEN_SECRET: "t".repeat(32) };
  assert.equal(
    nativeRuntimeSettings("api", {
      ...api,
      ...signing,
      MCP_OAUTH_CLIENTS: declaration,
    }).MCP_OAUTH_CLIENTS,
    declaration,
  );
  assert.equal(nativeRuntimeSettings("api", api).MCP_OAUTH_CLIENTS, undefined);
  for (const malformed of ["{", "[{}]", '[{"client_id":"x"}]'])
    assert.throws(
      () =>
        nativeRuntimeSettings("api", {
          ...api,
          ...signing,
          MCP_OAUTH_CLIENTS: malformed,
        }),
      /MCP_OAUTH_CLIENTS/,
    );
  assert.throws(
    () =>
      nativeRuntimeSettings("api", { ...api, MCP_OAUTH_CLIENTS: declaration }),
    /MCP_OAUTH_TOKEN_SECRET/,
  );
});

test("every api setting the settings module declares is a key of Env", () => {
  // Type-level: a setting the module declares that Env does not carry makes
  // `carried` false, which fails typecheck before the assertion runs.
  type Uncarried = Exclude<keyof NativeSettingsByOwner["api"], keyof Env>;
  const carried: [Uncarried] extends [never] ? true : false = true;
  assert.equal(carried, true);
});
