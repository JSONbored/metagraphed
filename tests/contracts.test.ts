import assert from "node:assert/strict";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsPlugin from "ajv-formats";
import { describe, test } from "vitest";
import {
  API_ROUTES,
  FEED_ROUTES,
  networkVariantPath,
  API_QUERY_COLLECTIONS,
  ARTIFACT_STATUS_LIVE,
  ARTIFACT_STATUS_RETIRED,
  CACHE_SECONDS,
  CONTRACT_VERSION,
  PUBLIC_ARTIFACTS,
  artifactPathFromTemplate,
  buildApiIndexArtifact,
  buildContractsArtifact,
  buildOpenApiArtifact,
  compileRoutePattern,
  isRequiredQueryParameter,
} from "../src/contracts.ts";
import { RETIRED_CURRENT_HEALTH_ARTIFACT_PATTERN } from "../workers/config.ts";
import { FIELDS_PATTERN } from "../schemas-src/query-params.ts";
import {
  ARTIFACT_SIZE_BUDGETS,
  evaluateArtifactBudgets,
} from "../scripts/artifact-budgets.ts";
import { loadOpenApiComponentSchemas } from "../scripts/openapi-components.ts";
import { openApiExampleValue } from "./openapi-example-value.ts";
import type { Row } from "./row-type.ts";

const addFormats = addFormatsPlugin as unknown as (instance: Ajv2020) => void;

// #8703: feeds are their own registry (FEED_ROUTES) because they serve feed
// documents rather than the artifact envelope, so the OpenAPI document holds
// API_ROUTES plus each feed family's bare path and its three format suffixes.
// Counted rather than skipped: an exact total still catches a path appearing in
// OpenAPI that no registry claims.
const FEED_OPENAPI_PATH_COUNT = FEED_ROUTES.reduce(
  (total, entry) => total + 1 + entry.formats.length,
  0,
);
// #8698: every route that is not mainnet-only also gets a /{network}/ twin.
const NETWORK_VARIANT_COUNT = API_ROUTES.filter(
  (route) => networkVariantPath(route.path) != null,
).length;
// #11045: plus the realtime firehose path, published for its `topics` enum.
const STREAM_OPENAPI_PATH_COUNT = 1;
const EXPECTED_OPENAPI_PATHS =
  API_ROUTES.length +
  FEED_OPENAPI_PATH_COUNT +
  STREAM_OPENAPI_PATH_COUNT +
  NETWORK_VARIANT_COUNT;

describe("artifact lifecycle status (#6358)", () => {
  // The catalog advertised health-latest/health-summary/health-subnet as
  // ordinary entries, but workers/api.ts answers those exact paths with 410
  // retired_artifact before any read is attempted -- so /api/v1/contracts told
  // consumers 3 artifacts were fetchable when they never are.

  // The retirement pattern matches concrete paths (subnets/7.json), while the
  // catalog stores templates (subnets/{netuid}.json). Substitute before
  // matching or health-subnet silently escapes the check.
  const concrete = (template: string) =>
    artifactPathFromTemplate(template, {
      netuid: 7,
      uid: 1,
      ss58: "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
      slug: "chutes",
      date: "2026-07-16",
      surface_id: "s1",
      ref: "1",
    });

  test("no artifact whose path always 410s is advertised without a retirement indicator", () => {
    const alwaysGone = PUBLIC_ARTIFACTS.filter((entry) =>
      RETIRED_CURRENT_HEALTH_ARTIFACT_PATTERN.test(concrete(entry.path)),
    );
    // Guard the guard: if the pattern or the catalog ever stops covering these,
    // the assertion below would pass vacuously.
    assert.deepEqual(alwaysGone.map((entry) => entry.id).sort(), [
      "health-latest",
      "health-subnet",
      "health-summary",
    ]);
    for (const entry of alwaysGone) {
      assert.equal(entry.status, ARTIFACT_STATUS_RETIRED, entry.id);
      assert.ok(entry.retirement, `${entry.id} must carry a retirement`);
      assert.equal(entry.retirement.http_status, 410, entry.id);
      assert.equal(entry.retirement.code, "retired_artifact", entry.id);
    }
  });

  test("the public /api/v1/contracts response carries the retirement, not a bare live entry", () => {
    const contracts = buildContractsArtifact("2026-07-17T00:00:00.000Z");
    const retired = contracts.artifacts.filter(
      (entry) => entry.status === ARTIFACT_STATUS_RETIRED,
    );
    assert.deepEqual(retired.map((entry) => entry.id).sort(), [
      "health-latest",
      "health-subnet",
      "health-summary",
    ]);
    for (const entry of retired) {
      assert.equal(entry.retirement!.http_status, 410);
      assert.match(entry.retirement!.message, /retired/i);
      // The description tells a human reader too, not just the machine field.
      assert.match(entry.description, /retired/i);
    }
  });

  test("every entry carries a status, and live entries carry no retirement", () => {
    const contracts = buildContractsArtifact("2026-07-17T00:00:00.000Z");
    for (const entry of contracts.artifacts) {
      assert.ok(
        entry.status === ARTIFACT_STATUS_LIVE ||
          entry.status === ARTIFACT_STATUS_RETIRED,
        `${entry.id} has an unknown status: ${entry.status}`,
      );
      if (entry.status === ARTIFACT_STATUS_LIVE) {
        assert.equal(entry.retirement, null, entry.id);
      }
    }
    // The mechanism is general, not a special case bolted onto three entries.
    assert.ok(
      contracts.artifacts.filter((e) => e.status === ARTIFACT_STATUS_LIVE)
        .length > 100,
    );
  });

  test("health-history is NOT retired: the 410 pattern does not cover it", () => {
    // /metagraph/health/history/{date}.json is still served -- only the
    // current-state trio is retired. A blanket "health/*" fix would wrongly
    // bury it.
    const history = PUBLIC_ARTIFACTS.find(
      (entry) => entry.id === "health-history",
    );
    assert.ok(history);
    assert.equal(
      RETIRED_CURRENT_HEALTH_ARTIFACT_PATTERN.test(concrete(history.path)),
      false,
    );
    assert.equal(history.status, ARTIFACT_STATUS_LIVE);
    assert.equal(history.retirement, null);
  });
});

describe("public contract registry", () => {
  test("keeps API routes and artifacts unique", () => {
    assert.equal(CONTRACT_VERSION, "2026-07-03.2");
    assert.equal(CACHE_SECONDS.short, 60);
    assert.equal(
      new Set(API_ROUTES.map((route: Row) => route.id)).size,
      API_ROUTES.length,
    );
    assert.equal(
      new Set(PUBLIC_ARTIFACTS.map((artifact) => artifact.id)).size,
      PUBLIC_ARTIFACTS.length,
    );
    assert.equal(
      API_ROUTES.every(
        (route: Row) =>
          route.path === "/api/v1" || route.path.startsWith("/api/v1/"),
      ),
      true,
    );
    assert.equal(
      PUBLIC_ARTIFACTS.every((artifact) =>
        artifact.path.startsWith("/metagraph/"),
      ),
      true,
    );
  });

  test("compiles templated route and artifact paths", () => {
    const subnetPattern = compileRoutePattern("/api/v1/subnets/{netuid}");
    const subnetMatch = subnetPattern.exec("/api/v1/subnets/74")!;
    assert.equal(subnetMatch.groups!.netuid, "74");
    assert.equal(subnetPattern.test("/api/v1/subnets/not-a-number"), false);

    const adapterPattern = compileRoutePattern("/api/v1/adapters/{slug}");
    const adapterMatch = adapterPattern.exec("/api/v1/adapters/gittensor")!;
    assert.equal(adapterMatch.groups!.slug, "gittensor");
    assert.equal(adapterPattern.test("/api/v1/adapters/Gittensor"), false);

    assert.equal(
      artifactPathFromTemplate("/metagraph/subnets/{netuid}.json", {
        netuid: 7,
      }),
      "/metagraph/subnets/7.json",
    );
    assert.equal(
      artifactPathFromTemplate("/metagraph/adapters/{slug}.json", {
        slug: "allways",
      }),
      "/metagraph/adapters/allways.json",
    );

    const historyPattern = compileRoutePattern("/api/v1/health/history/{date}");
    const historyMatch = historyPattern.exec(
      "/api/v1/health/history/2026-06-06",
    )!;
    assert.equal(historyMatch.groups!.date, "2026-06-06");
    assert.equal(historyPattern.test("/api/v1/health/history/today"), false);
    assert.equal(
      artifactPathFromTemplate("/metagraph/health/history/{date}.json", {
        date: "2026-06-06",
      }),
      "/metagraph/health/history/2026-06-06.json",
    );

    const schemaPattern = compileRoutePattern(
      "/metagraph/schemas/{surface_id}.json",
    );
    const schemaMatch = schemaPattern.exec(
      "/metagraph/schemas/sn-56-gradients-openapi.json",
    )!;
    assert.equal(schemaMatch.groups!.surface_id, "sn-56-gradients-openapi");
    const aliasMatch = schemaPattern.exec(
      "/metagraph/schemas/7:subnet-api:new_v2.json",
    )!;
    assert.equal(aliasMatch.groups!.surface_id, "7:subnet-api:new_v2");
    assert.equal(
      schemaPattern.test("/metagraph/schemas/../secrets.json"),
      false,
    );
    assert.equal(
      artifactPathFromTemplate("/metagraph/schemas/{surface_id}.json", {
        surface_id: "7:subnet-api:new_v2",
      }),
      "/metagraph/schemas/7:subnet-api:new_v2.json",
    );
  });

  test("builds contracts, API index, and OpenAPI from one route table", async () => {
    const generatedAt = "1970-01-01T00:00:00.000Z";
    const contracts = buildContractsArtifact(generatedAt) as Row;
    const apiIndex = buildApiIndexArtifact(
      generatedAt,
      contracts as unknown as ReturnType<typeof buildContractsArtifact>,
    ) as Row;
    const openapi = buildOpenApiArtifact(
      generatedAt,
      await loadOpenApiComponentSchemas(generatedAt),
    ) as Row;

    assert.equal(contracts.primary_domain, "api.metagraph.sh");
    assert.equal(contracts.openapi_url, "/metagraph/openapi.json");
    assert.equal(contracts.type_definitions_url, "/metagraph/types.d.ts");
    // the RAW artifact, matching contracts.openapi_url above. This asserted
    // "/api/v1/openapi.json" — the enveloped route, which is not a valid OpenAPI
    // document — so the check that should have caught the broken pointer was pinning it.
    assert.equal(apiIndex.openapi_url, "/metagraph/openapi.json");
    assert.equal(
      apiIndex.openapi_url,
      contracts.openapi_url,
      "the two published pointers must not disagree",
    );
    assert.equal(apiIndex.routes.length, API_ROUTES.length);
    assert.equal(
      apiIndex.routes.find((route: Row) => route.id === "subnets")
        .query_collection,
      "subnets",
    );
    assert.equal(
      apiIndex.routes
        .find((route: Row) => route.id === "subnets")
        .query_parameters.some((parameter: Row) => parameter.name === "fields"),
      true,
    );
    assert.equal(
      apiIndex.routes
        .find((route: Row) => route.id === "subnet-surfaces")
        .query_parameters.some((parameter: Row) => parameter.name === "netuid"),
      false,
    );
    assert.equal(openapi.openapi, "3.1.0");
    assert.equal(openapi.info.version, CONTRACT_VERSION);
    assert.equal(Object.keys(openapi.paths).length, EXPECTED_OPENAPI_PATHS);
    // FixtureArtifact is Zod-generated (types-epic B batch 8, #8062) via
    // ArtifactBaseSchema.extend({...}) -- like every other Zod-generated
    // artifact since batch 1, that flattens into a single `object` schema
    // rather than the hand-edited bundle's `allOf: [{$ref: ArtifactBase},
    // {...}]` composition (structurally different, validation-equivalent:
    // both accept/reject the same documents). Assert the flattened shape
    // directly instead of un-composing an `allOf` that no longer exists.
    const fixtureArtifactSchema = openapi.components.schemas.FixtureArtifact;
    assert.equal(fixtureArtifactSchema.properties.schema_version.const, 1);
    assert.equal(
      fixtureArtifactSchema.properties.surface_id.pattern,
      "^[A-Za-z0-9][A-Za-z0-9:._-]*$",
    );
    assert.equal(
      fixtureArtifactSchema.properties.request.properties.method.const,
      "GET",
    );
    assert.equal(
      fixtureArtifactSchema.properties.kind.$ref,
      "#/components/schemas/SurfaceKind",
    );
    const fixtureBodySchema =
      fixtureArtifactSchema.properties.response.properties.body;
    assert.equal(
      fixtureBodySchema.anyOf.some(
        (branch: Row) => branch.$ref === "#/components/schemas/JsonObject",
      ),
      true,
    );
    assert.equal(Boolean(openapi.components.schemas.SuccessEnvelope), true);
    assert.equal(Boolean(openapi.components.schemas.ErrorEnvelope), true);
    assert.equal(Boolean(openapi.components.schemas.Surface), true);
    assert.equal(Boolean(openapi.components.schemas.CandidateSurface), true);
    assert.equal(Boolean(openapi.components.schemas.EndpointResource), true);
    assert.equal(Boolean(openapi.components.schemas.EndpointsArtifact), true);
    assert.equal(Boolean(openapi.components.schemas.EndpointIncident), true);
    assert.equal(
      Boolean(openapi.components.schemas.EndpointIncidentsArtifact),
      true,
    );
    assert.equal(openapi["x-metagraphed"].generated_at, generatedAt);

    // Examples are hoisted into components.examples and referenced by $ref
    // (#8763) — openApiExampleValue follows the pointer. The hoisting mechanism
    // itself is asserted in tests/openapi-examples.test.ts; this test is about
    // the fixture route's example content.
    const fixtureExample = openApiExampleValue(
      openapi,
      openapi.paths["/api/v1/fixtures/{surface_id}"].get.responses["200"]
        .content["application/json"],
    );
    assert.equal(fixtureExample.data.surface_id, "7:subnet-api:new_v2");
    assert.equal(fixtureExample.data.response.status, 200);
    assert.deepEqual(fixtureExample.data.response.body, { ok: true });
    assert.equal(
      fixtureExample.meta.artifact_path,
      "/metagraph/fixtures/7:subnet-api:new_v2.json",
    );
    assert.equal(fixtureExample.meta.cache, "standard");
    assert.equal(fixtureExample.meta.source, "r2");
    assert.equal(fixtureExample.meta.pagination, undefined);
    assert.equal(fixtureExample.meta.stale_contract, undefined);

    const csvExamples = [
      [
        "/api/v1/subnets/{netuid}/metagraph",
        "uid,hotkey,coldkey,active,validator_permit,rank,trust,validator_trust,consensus,incentive,dividends,emission_tao,stake_tao,registered_at_block,is_immunity_period,axon",
      ],
      [
        "/api/v1/subnets/{netuid}/validators",
        "uid,hotkey,coldkey,active,validator_permit,rank,trust,validator_trust,consensus,incentive,dividends,emission_tao,stake_tao,registered_at_block,is_immunity_period,axon",
      ],
      [
        "/api/v1/subnets/movers",
        "netuid,stake_start_tao,stake_end_tao,stake_delta_tao,stake_pct_change,emission_start_tao,emission_end_tao,emission_delta_tao,emission_pct_change,validators_start,validators_end,validators_delta,neurons_start,neurons_end,neurons_delta",
      ],
      [
        "/api/v1/validators",
        "hotkey,coldkey,coldkey_count,subnet_count,uid_count,total_stake_tao,total_emission_tao,stake_dominance,avg_validator_trust,max_validator_trust,latest_captured_at,latest_block_number,subnets",
      ],
      [
        "/api/v1/economics/trends",
        "snapshot_date,subnet_count,total_stake_alpha,alpha_price_tao_weighted,alpha_price_tao_median,validator_count,miner_count,mean_emission_share",
      ],
      [
        "/api/v1/subnets/{netuid}/trajectory",
        "date,completeness_score,surface_count,endpoint_count,validator_count,miner_count,total_stake_alpha,alpha_price_tao,emission_share,tao_in_pool_tao,alpha_in_pool,alpha_out_pool,subnet_volume_tao",
      ],
      [
        "/api/v1/accounts/{ss58}/extrinsics",
        "extrinsic_id,block_number,extrinsic_index,extrinsic_hash,signer,call_module,call_function,success,fee_tao,tip_tao,observed_at",
      ],
      [
        "/api/v1/sudo",
        "extrinsic_id,block_number,signer,call_module,call_function,success",
      ],
      [
        "/api/v1/accounts/{ss58}/transfers",
        "block_number,event_index,from,to,amount_tao,direction,observed_at",
      ],
    ];
    for (const [path, expectedHeader] of csvExamples) {
      const csvContent =
        openapi.paths[path].get.responses["200"].content["text/csv"];
      assert.equal(csvContent.schema.type, "string");
      assert.equal(
        openApiExampleValue(openapi, csvContent).split("\r\n")[0],
        expectedHeader,
      );
    }

    const subnetParameters = openapi.paths["/api/v1/subnets"].get.parameters;
    // The vocabulary's pattern (#10073), which is deliberately as permissive as
    // `parseFieldsParam` really is. The stricter regex this used to assert
    // rejected `netuid, name` and `netuid,,name`, both of which the route
    // serves -- so a client generated from our own spec refused input the
    // server accepts.
    assert.equal(
      subnetParameters.find((parameter: Row) => parameter.name === "fields")
        .schema.pattern,
      FIELDS_PATTERN,
    );
    assert.deepEqual(
      subnetParameters.find((parameter: Row) => parameter.name === "sort")
        .schema.enum,
      API_QUERY_COLLECTIONS.subnets.sort_fields,
    );
    assert.deepEqual(
      subnetParameters.find(
        (parameter: Row) => parameter.name === "coverage_level",
      ).schema.enum,
      ["native-only", "manifested", "probed"],
    );

    const candidateParameters =
      openapi.paths["/api/v1/candidates"].get.parameters;
    assert.equal(
      candidateParameters
        .find((parameter: Row) => parameter.name === "state")
        .schema.enum.includes("schema-valid"),
      true,
    );

    const endpointParameters =
      openapi.paths["/api/v1/endpoints"].get.parameters;
    assert.deepEqual(
      endpointParameters.find((parameter: Row) => parameter.name === "layer")
        .schema.enum,
      ["bittensor-base", "data-provider", "docs-provider", "subnet-app"],
    );
    assert.equal(
      endpointParameters
        .find((parameter: Row) => parameter.name === "sort")
        .schema.enum.includes("score"),
      true,
    );

    const incidentParameters =
      openapi.paths["/api/v1/endpoint-incidents"].get.parameters;
    assert.deepEqual(
      incidentParameters.find((parameter: Row) => parameter.name === "severity")
        .schema.enum,
      ["critical", "warning", "info"],
    );
    assert.deepEqual(
      incidentParameters.find((parameter: Row) => parameter.name === "state")
        .schema.enum,
      ["active", "resolved"],
    );
  });

  test("requires canonical component schemas before building OpenAPI", () => {
    assert.throws(
      () => buildOpenApiArtifact("1970-01-01T00:00:00.000Z", null),
      /requires canonical component schemas/,
    );
  });

  test("#747 Surface accepts a structured rate_limit and rejects malformed ones", async () => {
    const generatedAt = "1970-01-01T00:00:00.000Z";
    const openapi = buildOpenApiArtifact(
      generatedAt,
      await loadOpenApiComponentSchemas(generatedAt),
    ) as Row;
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile({
      $id: "https://metagraph.sh/test/surface-rate-limit.json",
      components: openapi.components,
      $ref: "#/components/schemas/Surface",
    });
    const base = {
      id: "sn-1-test-api",
      netuid: 1,
      kind: "subnet-api",
      url: "https://example.io/api",
      provider: "tester",
      auth_required: false,
      authority: "official",
      public_safe: true,
    };

    // A well-formed structured limit (and the optional fields) validates.
    assert.equal(
      validate({
        ...base,
        rate_limit: {
          requests: 100,
          window: "60s",
          burst: 20,
          scope: "per-key",
          cost_notes: "Search calls cost 5 credits each.",
        },
      }),
      true,
      ajv.errorsText(validate.errors),
    );
    // requests + window are the minimum meaningful limit.
    assert.equal(validate({ ...base, rate_limit: { scope: "per-ip" } }), false);
    // scope is a closed enum.
    assert.equal(
      validate({
        ...base,
        rate_limit: { requests: 5, window: "1m", scope: "bogus" },
      }),
      false,
    );
    // the object is closed — no smuggling unknown keys.
    assert.equal(
      validate({
        ...base,
        rate_limit: { requests: 5, window: "1m", enforced: true },
      }),
      false,
    );
    // and it stays optional — a surface without it is still valid.
    assert.equal(validate(base), true, ajv.errorsText(validate.errors));
  });

  test("keeps public API route payloads on typed artifact schemas", async () => {
    const generatedAt = "1970-01-01T00:00:00.000Z";
    const openapi = buildOpenApiArtifact(
      generatedAt,
      await loadOpenApiComponentSchemas(generatedAt),
    ) as Row;
    const genericAliases = Object.entries(openapi.components.schemas)
      .filter(
        ([name, schema]) =>
          name.endsWith("Artifact") &&
          JSON.stringify(schema) ===
            JSON.stringify({
              $ref: "#/components/schemas/GenericArtifact",
            }),
      )
      .map(([name]) => name);

    assert.deepEqual(genericAliases, []);

    for (const route of API_ROUTES) {
      const dataRef =
        openapi.paths[route.path][route.method.toLowerCase()].responses["200"]
          .content["application/json"].schema.allOf[1].properties.data.$ref;
      assert.notEqual(dataRef, "#/components/schemas/JsonObject");
      assert.notEqual(dataRef, "#/components/schemas/GenericArtifact");
    }
  });

  test("bounds growing network snapshots without raising unrelated limits", () => {
    const status = (path: string, size_bytes: number) =>
      evaluateArtifactBudgets([{ path, size_bytes }])[0]!.status;
    assert.equal(status("testnet/economics.json", 1_004_770), "ok");
    assert.equal(status("testnet/economics.json", 1_250_000), "warn");
    assert.equal(status("testnet/economics.json", 2_000_000), "fail");
    assert.equal(status("economics.json", 1_000_000), "fail");
    assert.equal(status("testnet/sn/economics.json", 1_000_000), "fail");
    assert.equal(status("testnet/other.json", 1_000_000), "fail");
    assert.equal(status("openapi.json", 4_545_203), "ok");
    assert.equal(status("openapi.json", 4_550_000), "warn");
    assert.equal(status("openapi.json", 5_500_000), "fail");
  });

  test("applies wildcard artifact budgets to dated health history", () => {
    const [result] = evaluateArtifactBudgets([
      {
        path: "health/history/2026-06-06.json",
        size_bytes: 350_000,
      },
    ]);

    assert.equal(result.status, "ok");
    assert.equal(result.warn_bytes, 800_000);
  });

  // #8778: the per-subnet families got their own budgets because 24 of 44
  // chronic warnings were them inheriting DEFAULT_BUDGET's 250,000 line. The
  // risk that introduces is SHADOWING -- `subnets/*.json` must not swallow
  // `subnets.json`, and `endpoints/*.json` must not swallow
  // `providers/*/endpoints.json`. budgetForArtifact returns the FIRST match,
  // so a mis-ordered entry would silently apply the wrong ceiling to a
  // multi-megabyte artifact.
  test("per-subnet family budgets do not shadow their top-level namesakes", () => {
    const byPath = new Map(
      evaluateArtifactBudgets(
        [
          "subnets.json",
          "subnets/49.json",
          "profiles.json",
          "profiles/49.json",
          "endpoints.json",
          "endpoints/49.json",
          "providers/example/endpoints.json",
          "surfaces.json",
          "surfaces/49.json",
        ].map((path) => ({ path, size_bytes: 1 })),
      ).map((result) => [result.path, result]),
    );

    for (const [collection, detail] of [
      ["subnets.json", "subnets/49.json"],
      ["profiles.json", "profiles/49.json"],
      ["endpoints.json", "endpoints/49.json"],
      ["surfaces.json", "surfaces/49.json"],
    ] as const) {
      assert.notEqual(
        byPath.get(collection)?.warn_bytes,
        byPath.get(detail)?.warn_bytes,
        `${collection} and ${detail} resolved to the same budget`,
      );
    }

    // The provider sub-resource keeps its own budget rather than picking up
    // the per-subnet endpoints one.
    assert.equal(
      byPath.get("providers/example/endpoints.json")?.warn_bytes,
      1_000_000,
    );
    assert.equal(byPath.get("endpoints/49.json")?.warn_bytes, 400_000);
  });

  // A budget whose warn line already sits above its own fail line would report
  // "fail" before ever warning -- silently converting a heads-up into an
  // outage, which is the failure mode #8778 exists to prevent.
  test("every budget's warn line sits below its fail line", () => {
    for (const entry of ARTIFACT_SIZE_BUDGETS) {
      assert.ok(
        entry.warn_bytes < entry.fail_bytes,
        `${entry.path}: warn ${entry.warn_bytes} is not below fail ${entry.fail_bytes}`,
      );
    }
  });
});

describe("which query parameters the spec calls required (#10401)", () => {
  // openapi.json hardcoded `required: false` for every query parameter. That
  // was true of all 103 route schemas for as long as every one was optional --
  // and it would have silently republished `stake-quote.amount` as optional
  // the moment that stopped being true, with `npm run build` producing no diff
  // for validate:contract-drift to catch.
  const STAKE_QUOTE = { path: "/api/v1/subnets/{netuid}/stake-quote" };

  test("a required parameter is reported required", () => {
    assert.equal(isRequiredQueryParameter(STAKE_QUOTE, "amount"), true);
  });

  test("a DEFAULTED parameter is optional, not required", () => {
    // The direction a "does it have .optional()" check gets wrong: `direction`
    // has no `.optional()` marker, it has a default -- so it accepts being
    // absent, and publishing it as mandatory would demand a value nobody has
    // to send. Asking the schema to parse `undefined` gets this right for free.
    assert.equal(isRequiredQueryParameter(STAKE_QUOTE, "direction"), false);
  });

  test("a parameter with no schema entry is reported OPTIONAL", () => {
    // The safe direction. Routes can declare parameters without a Zod object,
    // and inventing a requirement for one would fail requests the handler
    // accepts -- a spec that rejects valid calls is worse than one that is
    // merely silent about a bound.
    assert.equal(
      isRequiredQueryParameter(STAKE_QUOTE, "not_a_parameter"),
      false,
    );
    assert.equal(
      isRequiredQueryParameter({ path: "/api/v1/nope" }, "amount"),
      false,
    );
  });
});

describe("network-variant descriptions name the route they vary (#11251)", () => {
  // All 42 network twins shared one sentence: "Network-addressed form of the
  // route above." That is only true in a spec read top to bottom -- the same
  // string is also the description of a generated docs page, a search-result
  // snippet, and an MCP tool, and in all three it pointed at nothing. It was
  // additionally the ONLY description 14% of the API reference had.
  type Op = { operationId?: string; description?: string };
  const generatedAt = "2026-01-01T00:00:00.000Z";

  async function networkVariants(): Promise<
    Array<[string, Record<string, Op>]>
  > {
    const openapi = buildOpenApiArtifact(
      generatedAt,
      await loadOpenApiComponentSchemas(generatedAt),
    ) as unknown as { paths: Record<string, Record<string, Op>> };
    return Object.entries(openapi.paths).filter(([path]) =>
      path.includes("/{network}/"),
    );
  }

  test("there are variants to check, so this cannot pass on an empty set", async () => {
    assert.ok(
      (await networkVariants()).length > 0,
      "no /{network}/ paths in the built spec",
    );
  });

  test("no description refers to a position in the document", async () => {
    for (const [path, methods] of await networkVariants()) {
      for (const op of Object.values(methods)) {
        if (!op?.description) continue;
        assert.doesNotMatch(
          op.description,
          /route above|the above|see above/i,
          `${path}: refers to document position, which means nothing off-page`,
        );
      }
    }
  });

  test("each names the unprefixed route it varies, so it stands alone", async () => {
    for (const [path, methods] of await networkVariants()) {
      const base = path.replace("/{network}", "");
      for (const op of Object.values(methods)) {
        if (!op?.description) continue;
        assert.ok(
          op.description.includes(base),
          `${path}: should name ${base}, got: ${op.description.slice(0, 90)}`,
        );
      }
    }
  });

  test("the first sentence is plain text — it becomes a meta description", async () => {
    // Markdown renders literally in <meta name="description">, so a backtick in
    // the FIRST sentence shows as a backtick in the search result.
    for (const [path, methods] of await networkVariants()) {
      for (const op of Object.values(methods)) {
        if (!op?.description) continue;
        const flat = op.description.replace(/\s+/g, " ").trim();
        const end = flat.search(/\.\s|\.$/);
        assert.doesNotMatch(
          end === -1 ? flat : flat.slice(0, end + 1),
          /`/,
          `${path}: first sentence carries markdown`,
        );
      }
    }
  });
});
