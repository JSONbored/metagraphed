import assert from "node:assert/strict";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import path from "node:path";
import {
  API_ROUTES,
  CONTRACT_VERSION,
  compileRoutePattern,
} from "../src/contracts.ts";
import { buildSubnetConviction } from "../src/subnet-conviction.ts";
import { GPU_REQUIREMENT_STATES } from "../schemas-src/compute.ts";
import { handleRequest } from "../workers/api.ts";
import {
  createLocalArtifactEnv,
  latestArtifactDate,
  readJson,
  repoRoot,
} from "./lib.ts";
import { buildSubnetMetagraph } from "../src/metagraph-neurons.ts";
import { buildSubnetHyperparams } from "../src/subnet-hyperparams.ts";
import { buildAccountIdentity } from "../src/account-identity.ts";
import { blockEmissionForIssuance } from "../src/block-emission.ts";
import { taoToRao } from "../src/emission-decomposition.ts";
import {} from "../workers/request-params.ts";
import { apiEnv } from "./lib/worker-env.ts";
import { addAjvFormats } from "./lib/ajv-formats.ts";

// OpenAPI document + Worker response bodies are dynamic JSON read only for
// assertion purposes -- never trusted for control flow. Mirrors the
// readJson/readArtifactJson precedent in lib.ts.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

// #8744: the committed economics artifact is built with no chain reads, so it
// carries no `chain_state` and /api/v1/chain/emission-pipeline would 503 here
// on provenance grounds alone — leaving the route's real body unvalidated.
// Overlay ONE pinned block onto it, using only fields SubnetEconomicsSchema
// already declares, and choose them so all four pipeline identities actually
// hold: the gate is off (theta unset), no subnet burns, q is the 0.75 the
// third identity requires, every subnet is enabled (so nothing can leak to a
// disabled one), and each subnet's TAO channels are its exact share of the
// issuance-derived block emission. That validates a `verified: true` body
// rather than only its shape.
const PINNED_BLOCK = 8_740_436;
const PINNED_ISSUANCE_TAO = 9_500_000;
/** SubtensorModule.NetworkImmunityPeriod as read from mainnet (#10285). */
const PINNED_IMMUNITY_PERIOD = 864_000;
/** Every fifth non-root subnet, so the ranking has immune rows to exclude. */
const isImmuneFixtureSubnet = (netuid: number) =>
  netuid !== 0 && netuid % 5 === 0;

function pinEconomicsArtifact(artifact: Row): Row {
  const rows = (artifact.subnets ?? []) as Row[];
  // netuid 0 is root — stage 0 excludes it, so it holds no share and takes no
  // TAO, exactly as the reconstruction will independently conclude.
  const isEligible = (row: Row) => row.netuid !== 0;
  const totalPrice = rows
    .filter(isEligible)
    .reduce((sum, row) => sum + (row.alpha_price_tao || 0), 0);
  const blockEmission = blockEmissionForIssuance(
    taoToRao(PINNED_ISSUANCE_TAO),
  )!;
  const emissionRao = Number(blockEmission.rao_per_block);
  return {
    ...artifact,
    chain_state: {
      block: PINNED_BLOCK,
      block_hash: `0x${"ab".repeat(32)}`,
      total_issuance_tao: PINNED_ISSUANCE_TAO,
      emission_gate_bar: null,
      emission_bar_quantile: 0.75,
      emission_gate_exponent: null,
      // The real mainnet value (#10285). Chosen rather than invented so the
      // fixture exercises the same arithmetic production does.
      network_immunity_period: PINNED_IMMUNITY_PERIOD,
    },
    subnets: rows.map((row) => {
      const price = isEligible(row) ? row.alpha_price_tao || 0 : 0;
      const share = totalPrice > 0 ? price / totalPrice : 0;
      // Split each subnet's whole intake across the two channels so
      // liquidity_fraction is a real fraction rather than a degenerate 0 or 1.
      // Flooring loses under a rao per subnet, well inside the aggregate
      // identity's ±1000-rao tolerance.
      const taoInRao = Math.floor(emissionRao * share * 0.6);
      const excessRao = Math.floor(emissionRao * share) - taoInRao;
      return {
        ...row,
        moving_price_pinned: price,
        registration_allowed_pinned: true,
        miner_burned_fraction: 0,
        emission_enabled: true,
        subtoken_enabled: true,
        first_emission_block: 1,
        tao_in_emission_tao: taoInRao / 1e9,
        excess_tao: excessRao / 1e9,
        alpha_in_emission: 0,
        alpha_out_emission: 1,
        // Deregistration inputs, arranged so the ranking has all three cases
        // to sort rather than one: most subnets prunable, every fifth still
        // immune, and every seventh Stable -- whose comparison price is a flat
        // 1.0 and therefore sorts BELOW every real alpha price (~0.008), the
        // opposite of where a moving_price sort would place it.
        registered_at_block: isImmuneFixtureSubnet(row.netuid as number)
          ? PINNED_BLOCK - 1_000
          : (row.netuid as number) * 1_000,
        subnet_mechanism: (row.netuid as number) % 7 === 3 ? 0 : 1,
      };
    }),
  };
}

const openapi: Row = await readJson(
  path.join(repoRoot, "public/metagraph/openapi.json"),
);
const ajv = new Ajv2020({
  allErrors: true,
  allowUnionTypes: true,
  strict: false,
  validateFormats: true,
});
addAjvFormats(ajv);

const fixtureDetail = {
  schema_version: 1,
  generated_at: "1970-01-01T00:00:00.000Z",
  surface_id: "7:subnet-api:new_v2",
  netuid: 7,
  subnet_slug: "allways",
  subnet_name: "AllWays",
  kind: "subnet-api",
  captured_at: "2026-06-16T12:00:00.000Z",
  request: { method: "GET", url: "https://api.all-ways.io/health" },
  response: {
    status: 200,
    content_type: "application/json",
    body: { ok: true },
  },
};

// Register the OpenAPI components block ONCE under an absolute id (mirroring
// validate-schemas.ts) instead of re-inlining all ~198 schemas into every
// per-route compile. Response schemas resolve their `#/components/...` refs
// against this single registered schema via an absolute `$ref`.
const COMPONENTS_ID = "https://metagraph.sh/openapi-components.schema.json";
ajv.addSchema(
  { $id: COMPONENTS_ID, components: openapi.components },
  COMPONENTS_ID,
);

// Rewrite every internal `#/components/...` reference to its absolute form so it
// resolves against the registered components schema. Pure structural transform —
// validation behaviour and error text are unchanged.
function absolutizeComponentRefs(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(absolutizeComponentRefs);
  }
  if (node && typeof node === "object") {
    const out: Row = {};
    for (const [key, value] of Object.entries(node)) {
      out[key] =
        key === "$ref" &&
        typeof value === "string" &&
        value.startsWith("#/components/")
          ? `${COMPONENTS_ID}${value}`
          : absolutizeComponentRefs(value);
    }
    return out;
  }
  return node;
}

// Memoize compiled validators by their (rewritten) schema, so repeated routes
// and the shared ErrorEnvelope reuse one compiled function.
const responseValidatorCache = new Map<string, ValidateFunction>();
function compileResponseValidator(schema: unknown): ValidateFunction {
  const rewritten = absolutizeComponentRefs(schema);
  const key = JSON.stringify(rewritten);
  let validator = responseValidatorCache.get(key);
  if (!validator) {
    validator = ajv.compile(rewritten as Row);
    responseValidatorCache.set(key, validator);
  }
  return validator;
}

// The chain-events routes proxy to the Postgres-backed data Worker (DATA_API
// service binding). It's a separate Worker not present in this harness, so mock it
// with the bare response shapes it serves (ADR 0013) — api.ts rewraps them in the
// canonical envelope, which is what the checks below assert.
const baseEnv = createLocalArtifactEnv() as Row;
const env = createLocalArtifactEnv({
  DATA_API: {
    async fetch(request: Request) {
      const pathname = new URL(request.url).pathname;
      const headers = { "content-type": "application/json" };
      // The paid export tier serves the SAME shape from the SAME reader, so
      // it is mocked identically (#11600). Mocking it differently would let
      // the two drift here without the harness noticing.
      if (
        pathname === "/api/v1/chain-events" ||
        pathname === "/api/v1/export/chain-events"
      ) {
        return new Response(
          JSON.stringify({ count: 0, next_before: null, events: [] }),
          { status: 200, headers },
        );
      }
      // #9967. An unknown id is a 404 upstream -- requireAlertTriggerOwner
      // returns the SAME 404 for a nonexistent trigger and for one owned by
      // someone else, so a caller cannot probe for other people's triggers.
      // Mocked at that shape so the proxy's status->code mapping is what the
      // check exercises.
      if (/^\/api\/v1\/alerts\/triggers\//.test(pathname)) {
        return new Response(JSON.stringify({ error: "not found" }), {
          status: 404,
          headers,
        });
      }
      if (pathname === "/api/v1/chain-events/stats") {
        return new Response(
          JSON.stringify({ window_blocks: 1000, groups: 0, activity: [] }),
          { status: 200, headers },
        );
      }
      if (/^\/api\/v1\/subnets\/\d+\/ownership-history$/.test(pathname)) {
        return new Response(
          JSON.stringify({
            schema_version: 1,
            netuid: 7,
            event_pallet: "SubtensorModule",
            event_method: "SubnetOwnerChanged",
            count: 0,
            ownership_changes: [],
          }),
          { status: 200, headers },
        );
      }
      if (/^\/api\/v1\/subnets\/\d+\/conviction$/.test(pathname)) {
        // Built by the SAME builder workers/data-api.ts calls, not hand-written
        // -- which is what the comment above this block already promised. The
        // literal version silently omitted `field_sources` when #9108 added it,
        // so the mock asserted a shape production does not serve.
        return new Response(
          JSON.stringify(
            buildSubnetConviction([], 7, {
              now: 8647000,
              unlockRate: 934866,
              maturityRate: 311622,
            }),
          ),
          { status: 200, headers },
        );
      }
      if (/^\/api\/v1\/subnets\/\d+\/lease\/history$/.test(pathname)) {
        return new Response(
          JSON.stringify({
            schema_version: 1,
            netuid: 7,
            event_pallet: "SubtensorModule",
            event_kinds: ["SubnetLeaseCreated", "SubnetLeaseTerminated"],
            count: 0,
            lease_events: [],
          }),
          { status: 200, headers },
        );
      }
      return new Response(
        JSON.stringify({ block_number: 100, count: 0, events: [] }),
        { status: 200, headers },
      );
    },
  },
  METAGRAPH_ARCHIVE: {
    async get(key: string) {
      if (key === "latest/fixtures/7:subnet-api:new_v2.json") {
        return {
          async json() {
            return fixtureDetail;
          },
        };
      }
      if (key === "latest/economics.json") {
        const entry = await baseEnv.METAGRAPH_ARCHIVE.get(key);
        const artifact = (await entry.json()) as Row;
        return {
          async json() {
            return pinEconomicsArtifact(artifact);
          },
        };
      }
      return baseEnv.METAGRAPH_ARCHIVE.get(key);
    },
  },
});
// health/latest.json is no longer generated (live-only health). Daily
// health-history snapshots are R2-only locally, so validate against the newest
// staged/public snapshot instead of inferring a date from an unrelated artifact.
const latestHealthHistoryDate = await latestArtifactDate("health/history");
assert.ok(
  latestHealthHistoryDate,
  "validate:api requires a local health/history/YYYY-MM-DD.json artifact; run `npm run build` before validating the API",
);

/**
 * How a check is dispatched, for the routes a bodyless GET cannot reach (#9092).
 *
 * Every check was a GET expected to return 200, which silently excluded three
 * live routes from the contract entirely: `/api/v1/ask` is POST-only (a GET is
 * 405), and `/api/v1/search/semantic` legitimately 503s here because the AI
 * binding does not exist outside production. Neither could be registered while
 * `checks.length === API_ROUTES.length` also demanded a 200 from each.
 *
 * `expect_status` is the honest way to say "this route exists and this is what
 * it correctly does without that binding", rather than skipping it and losing
 * the route-count guarantee that makes this array exhaustive.
 */
interface CheckOptions {
  method?: string;
  /** JSON request body; sets content-type and forces a non-GET dispatch. */
  body?: unknown;
  /** Expected status. Anything but 200 asserts the ERROR envelope instead. */
  expect_status?: number;
}

const checks: [string, (body: Row) => void, CheckOptions?][] = [
  ["/api/v1", (body) => assert.equal(Array.isArray(body.data.routes), true)],
  [
    "/api/v1/subnets",
    (body) => assert.equal(Array.isArray(body.data.subnets), true),
  ],
  ["/api/v1/subnets/7", (body) => assert.equal(body.data.subnet.netuid, 7)],
  [
    "/api/v1/subnets/7/health/trends",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(typeof body.data.windows, "object");
      assert.equal(typeof body.data.windows["7d"].samples, "number");
    },
  ],
  [
    "/api/v1/health/trends",
    (body) => {
      assert.equal(body.data.source, "live-cron-prober");
      assert.equal(typeof body.data.windows, "object");
      assert.equal(Array.isArray(body.data.windows["7d"].subnets), true);
      assert.equal(typeof body.data.windows["7d"].subnet_count, "number");
    },
  ],
  [
    "/api/v1/subnets/7/health/percentiles",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.surfaces), true);
    },
  ],
  [
    "/api/v1/subnets/7/health/incidents",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.surfaces), true);
    },
  ],
  [
    "/api/v1/subnets/7/trajectory",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.points), true);
      assert.equal(typeof body.data.point_count, "number");
    },
  ],
  [
    "/api/v1/subnets/7/concentration",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(typeof body.data.neuron_count, "number");
      // A cold store → schema-stable null blocks; with rows → metric objects.
      assert.ok(
        body.data.stake === null || typeof body.data.stake === "object",
      );
      assert.ok(
        body.data.emission === null || typeof body.data.emission === "object",
      );
    },
  ],
  [
    "/api/v1/subnets/7/performance",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(typeof body.data.neuron_count, "number");
      // A cold store → schema-stable null blocks; with rows → metric objects.
      assert.ok(
        body.data.incentive === null || typeof body.data.incentive === "object",
      );
      assert.ok(
        body.data.trust === null || typeof body.data.trust === "object",
      );
    },
  ],
  [
    "/api/v1/subnets/7/idle-stake",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(typeof body.data.neuron_count, "number");
      assert.equal(typeof body.data.idle_neuron_count, "number");
      assert.equal(typeof body.data.idle_stake_alpha, "number");
    },
  ],
  [
    "/api/v1/subnets/7/concentration/history?window=7d",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.points), true);
      assert.equal(typeof body.data.point_count, "number");
    },
  ],
  [
    "/api/v1/subnets/7/performance/history?window=7d",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.points), true);
      assert.equal(typeof body.data.point_count, "number");
    },
  ],
  [
    "/api/v1/subnets/7/turnover?window=30d",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(typeof body.data.comparable, "boolean");
      assert.equal(typeof body.data.validators_entered, "number");
    },
  ],
  [
    "/api/v1/subnets/7/stake-flow?window=30d",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(body.data.window, "30d");
      assert.equal(typeof body.data.total_staked_tao, "number");
      assert.equal(typeof body.data.total_unstaked_tao, "number");
      assert.equal(typeof body.data.net_flow_tao, "number");
      assert.equal(typeof body.data.stake_events, "number");
      assert.equal(typeof body.data.unstake_events, "number");
    },
  ],
  [
    "/api/v1/subnets/7/volume",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(body.data.window, "24h");
      assert.equal(typeof body.data.buy_volume_alpha, "number");
      assert.equal(typeof body.data.sell_volume_alpha, "number");
      assert.equal(typeof body.data.total_volume_alpha, "number");
      assert.equal(typeof body.data.net_volume_alpha, "number");
      assert.ok(
        body.data.sentiment_ratio === null ||
          typeof body.data.sentiment_ratio === "number",
      );
      assert.ok(
        ["bullish", "bearish", "neutral"].includes(body.data.sentiment),
      );
      assert.ok(
        body.data.vol_mcap_ratio === null ||
          typeof body.data.vol_mcap_ratio === "number",
      );
    },
  ],
  [
    "/api/v1/subnets/7/ohlc?interval=1h",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(body.data.interval, "1h");
      assert.equal(Array.isArray(body.data.candles), true);
      assert.equal(body.data.root_excluded, false);
    },
  ],
  [
    "/api/v1/subnets/7/stake-quote?amount=1000&direction=stake",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(body.data.direction, "stake");
      assert.ok(["alpha", "tao"].includes(body.data.expected_out_unit));
      assert.equal(typeof body.data.expected_out, "number");
      assert.equal(typeof body.data.spot_price_tao, "number");
      assert.equal(typeof body.data.effective_price_tao, "number");
      assert.equal(typeof body.data.price_impact_pct, "number");
      assert.equal(typeof body.data.is_root, "boolean");
    },
  ],
  [
    "/api/v1/subnets/7/validator-economics/history?window=7d",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(body.data.window, "7d");
      assert.equal(Array.isArray(body.data.points), true);
      for (const point of body.data.points as Row[]) {
        assert.equal(typeof point.snapshot_date, "string");
        // Alpha floors are nullable (a day with no permit-holders has no floor)
        // but the counts are always real numbers.
        for (const key of ["permit_floor_alpha", "earning_floor_alpha"]) {
          assert.ok(
            point[key] === null || typeof point[key] === "number",
            `${key} must be a number or null`,
          );
        }
        for (const key of [
          "validators_permitted",
          "validators_active",
          "validators_earning",
        ]) {
          assert.equal(typeof point[key], "number", key);
        }
      }
    },
  ],
  [
    "/api/v1/validators/economics?limit=5",
    (body) => {
      // The ranking's own contract: a stated sort/order, a total that counts
      // matches BEFORE the page, and an `excluded` list so an omitted subnet is
      // distinguishable from an absent one.
      assert.equal(typeof body.data.sort, "string");
      assert.ok(["asc", "desc"].includes(body.data.order as string));
      assert.equal(typeof body.data.total, "number");
      assert.equal(Array.isArray(body.data.rows), true);
      assert.equal(Array.isArray(body.data.excluded), true);
      assert.ok(
        (body.data.rows as unknown[]).length <= 5,
        "limit must bound the page",
      );
      // Every row carries the per-subnet shape, so a caller reading both
      // surfaces never reconciles two vocabularies for the same fields.
      for (const row of body.data.rows as Row[]) {
        assert.equal(typeof row.netuid, "number");
        assert.ok("permit_floor_units" in row);
        assert.ok("degraded_reason" in row);
      }
      // The governance parameters every row was derived against, echoed once.
      for (const key of [
        "stake_threshold_units",
        "tao_weight",
        "root_tao_to_clear_threshold",
      ]) {
        assert.ok(
          body.data[key] === null || typeof body.data[key] === "number",
          `${key} must be a number or null`,
        );
      }
    },
  ],
  [
    "/api/v1/subnets/7/validator-economics",
    (body) => {
      assert.equal(body.data.netuid, 7);
      // Every derived field is nullable by contract, so the assertion is on the
      // TYPE-OR-NULL rather than on a value — a CI run against a cold tier must
      // not fail, but a field that starts returning a string or an object here
      // still must. `degraded_reason` is what distinguishes null-because-unknown
      // from null-because-zero, so it is asserted present as a key.
      for (const key of [
        "permit_floor_units",
        "permit_floor_cost_tao",
        "permit_entry_cost_tao",
        "earning_floor_units",
        "earning_entry_cost_tao",
        "permit_to_earning_multiple",
        "root_tao_to_clear_threshold",
        "tao_inflow_per_day",
        "registration_cost_tao",
        "stake_threshold_units",
        "tao_weight",
      ]) {
        assert.ok(
          body.data[key] === null || typeof body.data[key] === "number",
          `${key} must be a number or null`,
        );
      }
      for (const key of ["cap_binding", "emission_gate_open"]) {
        assert.ok(
          body.data[key] === null || typeof body.data[key] === "boolean",
          `${key} must be a boolean or null`,
        );
      }
      assert.ok("degraded_reason" in body.data);
      // Permitted / active / earning are three different sets and the route's
      // whole point is publishing all three — a regression that collapses them
      // would drop keys rather than change a value.
      if (body.data.composition !== null) {
        for (const key of ["permitted", "active", "earning"]) {
          assert.equal(typeof (body.data.composition as Row)[key], "number");
        }
      }
      if (body.data.takes !== null) {
        assert.equal(
          Array.isArray((body.data.takes as Row).distribution),
          true,
        );
        assert.equal(typeof (body.data.takes as Row).sample_size, "number");
      }
    },
  ],
  [
    "/api/v1/subnets/7/weights?window=30d",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(body.data.window, "30d");
      assert.equal(typeof body.data.distinct_setters, "number");
      assert.equal(typeof body.data.weight_sets, "number");
      assert.equal(
        body.data.sets_per_setter === null ||
          typeof body.data.sets_per_setter === "number",
        true,
      );
    },
  ],
  [
    "/api/v1/subnets/7/weights/setters?window=30d",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(body.data.window, "30d");
      assert.equal(typeof body.data.distinct_setters, "number");
      assert.equal(typeof body.data.weight_sets, "number");
      assert.equal(typeof body.data.setter_count, "number");
      assert.equal(Array.isArray(body.data.setters), true);
    },
  ],
  [
    "/api/v1/subnets/7/serving?window=30d",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(body.data.window, "30d");
      assert.equal(typeof body.data.distinct_servers, "number");
      assert.equal(typeof body.data.announcements, "number");
      assert.equal(
        body.data.announcements_per_server === null ||
          typeof body.data.announcements_per_server === "number",
        true,
      );
    },
  ],
  [
    "/api/v1/subnets/7/prometheus?window=30d",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(body.data.window, "30d");
      assert.equal(typeof body.data.distinct_exporters, "number");
      assert.equal(typeof body.data.announcements, "number");
      assert.equal(
        body.data.announcements_per_exporter === null ||
          typeof body.data.announcements_per_exporter === "number",
        true,
      );
    },
  ],
  [
    "/api/v1/subnets/7/stake-moves?window=30d",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(body.data.window, "30d");
      assert.equal(typeof body.data.distinct_movers, "number");
      assert.equal(typeof body.data.movements, "number");
      assert.equal(
        body.data.movements_per_mover === null ||
          typeof body.data.movements_per_mover === "number",
        true,
      );
    },
  ],
  [
    "/api/v1/subnets/7/stake-transfers?window=30d",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(body.data.window, "30d");
      assert.equal(typeof body.data.distinct_senders, "number");
      assert.equal(typeof body.data.transfers, "number");
      assert.equal(
        body.data.transfers_per_sender === null ||
          typeof body.data.transfers_per_sender === "number",
        true,
      );
    },
  ],
  [
    "/api/v1/subnets/7/registrations?window=30d",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(body.data.window, "30d");
      assert.equal(typeof body.data.distinct_registrants, "number");
      assert.equal(typeof body.data.registrations, "number");
      assert.equal(
        body.data.registrations_per_registrant === null ||
          typeof body.data.registrations_per_registrant === "number",
        true,
      );
    },
  ],
  [
    "/api/v1/subnets/7/axon-removals?window=30d",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(body.data.window, "30d");
      assert.equal(typeof body.data.distinct_removers, "number");
      assert.equal(typeof body.data.removals, "number");
      assert.equal(
        body.data.removals_per_remover === null ||
          typeof body.data.removals_per_remover === "number",
        true,
      );
    },
  ],
  [
    "/api/v1/subnets/7/deregistrations?window=30d",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(body.data.window, "30d");
      assert.equal(typeof body.data.distinct_deregistered_hotkeys, "number");
      assert.equal(typeof body.data.deregistrations, "number");
      assert.equal(
        body.data.deregistrations_per_hotkey === null ||
          typeof body.data.deregistrations_per_hotkey === "number",
        true,
      );
    },
  ],
  [
    "/api/v1/subnets/movers?window=30d&sort=stake&limit=10",
    (body) => {
      assert.equal(body.data.window, "30d");
      assert.equal(body.data.sort, "stake");
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(Array.isArray(body.data.movers), true);
    },
  ],
  [
    "/api/v1/subnets/7/history?window=7d",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.points), true);
      assert.equal(typeof body.data.point_count, "number");
    },
  ],
  [
    "/api/v1/subnets/7/identity-history?limit=5",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.entries), true);
      assert.equal(body.data.entries.length <= 5, true);
    },
  ],
  [
    "/api/v1/subnets/7/neurons/0/history?window=7d",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(body.data.uid, 0);
      assert.equal(Array.isArray(body.data.points), true);
      assert.equal(typeof body.data.point_count, "number");
    },
  ],
  [
    "/api/v1/subnets/7/metagraph",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.neurons), true);
      assert.equal(typeof body.data.neuron_count, "number");
    },
  ],
  [
    "/api/v1/subnets/7/neurons/0",
    (body) => {
      assert.equal(body.data.netuid, 7);
      // Cold harness (no store) → neuron present but null; never 404.
      assert.equal("neuron" in body.data, true);
    },
  ],
  [
    "/api/v1/subnets/7/hyperparameters",
    (body) => {
      assert.equal(body.data.netuid, 7);
      // Cold harness (no store) → hyperparameters present but null; never 404.
      assert.equal("hyperparameters" in body.data, true);
    },
  ],
  [
    // #10263. The table is append-only and a subnet may legitimately have no
    // recorded transition yet, so this asserts the SHAPE, not a row count --
    // an empty page is a valid answer here, and asserting otherwise would make
    // the gate fail for a correct response.
    "/api/v1/subnets/7/lifecycle?limit=5",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.entries), true);
      assert.equal(body.data.entries.length <= 5, true);
      for (const entry of body.data.entries) {
        assert.equal(
          ["registered", "deregistered"].includes(entry.event),
          true,
        );
        // NULL is a real answer (predates capture); 0 would be a claim.
        assert.equal(
          entry.block_number === null || entry.block_number > 0,
          true,
        );
      }
    },
  ],
  [
    "/api/v1/chain/subnet-lifecycle?limit=5",
    (body) => {
      assert.equal(Array.isArray(body.data.entries), true);
      assert.equal(body.data.entries.length <= 5, true);
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(body.data.subnet_count <= body.data.entry_count, true);
    },
  ],
  [
    "/api/v1/subnets/7/hyperparameters/history?limit=5",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.entries), true);
      assert.equal(body.data.entries.length <= 5, true);
    },
  ],
  [
    "/api/v1/subnets/7/validators",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.validators), true);
      assert.equal(typeof body.data.validator_count, "number");
    },
  ],
  [
    "/api/v1/subnets/7/yield",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.neurons), true);
      assert.equal(typeof body.data.neuron_count, "number");
      assert.equal(typeof body.data.validator_count, "number");
      assert.equal(typeof body.data.miner_count, "number");
    },
  ],
  [
    "/api/v1/subnets/7/yield/history?window=7d",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.points), true);
      assert.equal(typeof body.data.point_count, "number");
    },
  ],
  [
    "/api/v1/subnets/7/emission-split/history?window=7d",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.points), true);
      assert.equal(typeof body.data.point_count, "number");
      // The provenance map rides with the payload from the BUILDER, so every
      // surface publishes it -- a response without it is a surface that
      // re-shaped the card and dropped which half is reconstructed.
      assert.equal(typeof body.data.field_sources, "object");
    },
  ],
  [
    "/api/v1/subnets/7/miner-fairness?window=7d",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.points), true);
      assert.equal(typeof body.data.days_covered, "number");
      assert.equal(typeof body.data.field_sources, "object");
      // NO SCORE, asserted against the live response. The schema cannot say
      // "and nothing resembling a grade" -- a surface that added
      // `fairness_score` would validate fine and be exactly the thing #10931
      // says not to ship.
      for (const forbidden of ["score", "grade", "rating", "verdict"]) {
        assert.equal(
          Object.keys(body.data as Row).some((k) => k.includes(forbidden)),
          false,
          `miner-fairness must not publish a ${forbidden}`,
        );
      }
    },
  ],
  [
    "/api/v1/subnets/7/cost-to-participate",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.declarations), true);
      assert.equal(typeof body.data.declarations_read, "number");
      // WHAT MUST NOT BE SAID, against the live response. A subnet whose
      // min_compute file nobody has read -- most of them -- must publish
      // null specs rather than an empty one, because an empty spec reads as
      // "needs nothing" and a schema cannot say the difference.
      if (body.data.declarations_read === 0) {
        assert.equal((body.data.declared_compute as Row).miner, null);
        assert.equal((body.data.declared_compute as Row).validator, null);
        assert.equal((body.data.declared_compute as Row).evidence, null);
      }
      // The GPU answer is four-valued and every value is declared. A fifth one
      // reaching production would be a state no consumer knows how to render.
      for (const declaration of (body.data.declarations ?? []) as Row[]) {
        for (const role of ["miner", "validator"] as const) {
          const spec = declaration[role] as Row | null;
          if (!spec) continue;
          const requirement = (spec.gpu as Row).requirement;
          assert.ok(
            requirement === null ||
              (GPU_REQUIREMENT_STATES as readonly string[]).includes(
                String(requirement),
              ),
            `gpu.requirement ${String(requirement)} is served but not declared`,
          );
        }
      }
      // The caveats travel with the numbers rather than living on a docs page.
      assert.equal(Array.isArray(body.data.not_modelled), true);
      assert.ok((body.data.not_modelled as string[]).length > 0);
    },
  ],
  [
    "/api/v1/subnets/7/treasury",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.readings), true);
      assert.equal(typeof body.data.repos_read, "number");
      // THE THREE STATES, against the live response. `repos_read: 0` must not
      // come with a declared_share or a `false` match verdict -- a subnet
      // nobody has read makes no claim, and a schema cannot say that.
      if (body.data.repos_read === 0) {
        assert.equal(body.data.declared_share, null);
        assert.equal(
          body.data.declared_matches_observed,
          null,
          "an unread subnet must not report a mismatch",
        );
      }
      // A candidate reading never publishes its finding.
      for (const r of (body.data.readings ?? []) as Row[]) {
        if (r.review_state !== "reviewed") {
          assert.equal(r.found, null, "an unreviewed finding must be withheld");
          assert.equal(r.declared_share, null);
        }
      }
    },
  ],
  [
    "/api/v1/subnets/7/owner-capture?window=7d",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.points), true);
      assert.equal(typeof body.data.point_count, "number");
      assert.equal(typeof body.data.field_sources, "object");
      // THE SAFETY SHAPE, asserted against the live response rather than the
      // schema. `blind_spots` is what stops a caller quoting a capture figure
      // without the layers it cannot see, and a surface that dropped it would
      // still validate against a schema where the field is optional.
      assert.equal(Array.isArray(body.data.blind_spots), true);
      assert.ok(
        (body.data.blind_spots as Row[]).length >= 3,
        "L3, L4 and L5 must each be stated in the payload",
      );
      // Nothing on this surface may report a verdict above `unresolved`
      // except the declared owner, whose evidence is the chain read itself.
      for (const row of (body.data.attribution ?? []) as Row[]) {
        assert.ok(
          row.verdict === "unresolved" || row.verdict === "owner",
          `attribution verdict ${String(row.verdict)} is not derivable here`,
        );
      }
    },
  ],
  [
    "/api/v1/validators?sort=uid_count&limit=3",
    (body) => {
      assert.equal(body.data.sort, "uid_count");
      assert.equal(body.data.limit, 3);
      assert.equal(Array.isArray(body.data.validators), true);
      assert.equal(typeof body.data.validator_count, "number");
    },
  ],
  [
    "/api/v1/validators/operators",
    (body) => {
      assert.equal(typeof body.data.validator_count, "number");
      assert.equal(typeof body.data.operator_count, "number");
      assert.equal(Array.isArray(body.data.operators), true);
      assert.equal(body.data.operator_count, body.data.operators.length);
    },
  ],
  [
    "/api/v1/accounts/directory",
    (body) => {
      assert.equal(typeof body.data.account_count, "number");
      // Voting weight does not establish holdings, even for an empty snapshot.
      assert.equal(body.data.priced_registered_stake_tao, null);
      assert.deepEqual(body.data.rankings?.stake, []);
      assert.equal(Array.isArray(body.data.rankings?.emission), true);
      assert.equal(Array.isArray(body.data.rankings?.reach), true);
    },
  ],
  [
    "/api/v1/accounts?sort=uid_count&limit=3",
    (body) => {
      assert.equal(body.data.sort, "uid_count");
      assert.equal(body.data.limit, 3);
      assert.equal(Array.isArray(body.data.accounts), true);
      assert.equal(typeof body.data.account_count, "number");
    },
  ],
  [
    "/api/v1/accounts/top-holders?sort=free_tao&limit=3",
    (body) => {
      assert.equal(body.data.sort, "free_tao");
      assert.equal(body.data.limit, 3);
      assert.equal(Array.isArray(body.data.accounts), true);
      assert.equal(typeof body.data.account_count, "number");
    },
  ],
  [
    "/api/v1/validators/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
    (body) => {
      assert.equal(
        body.data.hotkey,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
      // Cold harness (no store) → zeroed aggregate, never 404.
      assert.equal(Array.isArray(body.data.subnets), true);
      assert.equal(typeof body.data.subnet_count, "number");
    },
  ],
  [
    "/api/v1/validators/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/nominators",
    (body) => {
      assert.equal(
        body.data.hotkey,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
      // Cold harness (no store) → empty list, never 404.
      assert.equal(Array.isArray(body.data.nominators), true);
      assert.equal(typeof body.data.nominator_count, "number");
    },
  ],
  [
    "/api/v1/validators/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/history?window=30d",
    (body) => {
      assert.equal(
        body.data.hotkey,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
      // Cold harness (no store) → empty points, never 404.
      assert.equal(Array.isArray(body.data.points), true);
      assert.equal(typeof body.data.point_count, "number");
    },
  ],
  [
    "/api/v1/subnets/7/events",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.events), true);
      assert.equal(typeof body.data.event_count, "number");
    },
  ],
  [
    "/api/v1/subnets/7/event-summary",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.categories), true);
      assert.equal(Array.isArray(body.data.event_kinds), true);
      assert.equal(Array.isArray(body.data.recent_events), true);
      assert.equal(typeof body.data.total_events, "number");
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
    (body) => {
      assert.equal(
        body.data.ss58,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
      assert.equal(typeof body.data.event_count, "number");
      assert.equal(Array.isArray(body.data.registrations), true);
      assert.equal(Array.isArray(body.data.labels), true);
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/entities",
    (body) => {
      assert.equal(
        body.data.ss58,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
      assert.equal(Array.isArray(body.data.labels), true);
      assert.equal(typeof body.data.ownership_tie_count, "number");
      assert.equal(Array.isArray(body.data.ownership_ties), true);
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/events",
    (body) => {
      assert.equal(Array.isArray(body.data.events), true);
      assert.equal(typeof body.data.event_count, "number");
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/history",
    (body) => {
      assert.equal(Array.isArray(body.data.days), true);
      assert.equal(typeof body.data.day_count, "number");
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/extrinsics",
    (body) => {
      assert.equal(Array.isArray(body.data.extrinsics), true);
      assert.equal(typeof body.data.extrinsic_count, "number");
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/transfers",
    (body) => {
      assert.equal(Array.isArray(body.data.transfers), true);
      assert.equal(typeof body.data.transfer_count, "number");
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/counterparties",
    (body) => {
      assert.equal(Array.isArray(body.data.counterparties), true);
      assert.equal(typeof body.data.counterparty_count, "number");
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/stake-flow?window=30d",
    (body) => {
      assert.equal(body.data.window, "30d");
      assert.equal(typeof body.data.net_flow_tao, "number");
      assert.equal(typeof body.data.gross_flow_tao, "number");
      assert.equal(Array.isArray(body.data.subnets), true);
      assert.equal(typeof body.data.subnet_count, "number");
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/stake-moves?window=30d",
    (body) => {
      assert.equal(body.data.window, "30d");
      assert.equal(typeof body.data.total_movements, "number");
      assert.equal(Array.isArray(body.data.subnets), true);
      assert.equal(typeof body.data.subnet_count, "number");
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/weight-setters?window=7d",
    (body) => {
      assert.equal(body.data.window, "7d");
      assert.equal(typeof body.data.total_weight_sets, "number");
      assert.equal(Array.isArray(body.data.subnets), true);
      assert.equal(typeof body.data.subnet_count, "number");
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/registrations?window=30d",
    (body) => {
      assert.equal(body.data.window, "30d");
      assert.equal(typeof body.data.total_registrations, "number");
      assert.equal(Array.isArray(body.data.subnets), true);
      assert.equal(typeof body.data.subnet_count, "number");
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/serving?window=30d",
    (body) => {
      assert.equal(body.data.window, "30d");
      assert.equal(typeof body.data.total_announcements, "number");
      assert.equal(Array.isArray(body.data.subnets), true);
      assert.equal(typeof body.data.subnet_count, "number");
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/axon-removals?window=30d",
    (body) => {
      assert.equal(body.data.window, "30d");
      assert.equal(typeof body.data.total_removals, "number");
      assert.equal(Array.isArray(body.data.subnets), true);
      assert.equal(typeof body.data.subnet_count, "number");
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/prometheus?window=30d",
    (body) => {
      assert.equal(body.data.window, "30d");
      assert.equal(typeof body.data.total_announcements, "number");
      assert.equal(Array.isArray(body.data.subnets), true);
      assert.equal(typeof body.data.subnet_count, "number");
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/deregistrations?window=30d",
    (body) => {
      assert.equal(body.data.window, "30d");
      assert.equal(typeof body.data.total_deregistrations, "number");
      assert.equal(Array.isArray(body.data.subnets), true);
      assert.equal(typeof body.data.subnet_count, "number");
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/subnets",
    (body) => {
      assert.equal(Array.isArray(body.data.subnets), true);
      assert.equal(typeof body.data.subnet_count, "number");
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/portfolio",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(Array.isArray(body.data.positions), true);
      assert.equal(typeof body.data.position_count, "number");
      assert.equal(body.data.stake_concentration, null);
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/positions",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(
        body.data.ss58,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
      assert.equal(Array.isArray(body.data.positions), true);
      assert.equal(typeof body.data.position_count, "number");
      assert.equal(typeof body.data.total_stake_alpha, "number");
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/subnets/7/history?window=30d",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(
        body.data.ss58,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
      assert.equal(body.data.netuid, 7);
      assert.equal(body.data.window, "30d");
      assert.equal(Array.isArray(body.data.points), true);
      assert.equal(typeof body.data.point_count, "number");
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/balance",
    (body) => {
      assert.equal(
        body.data.ss58,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
      assert.equal("balance_tao" in body.data, true);
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/root-claim",
    (body) => {
      assert.equal(
        body.data.ss58,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
      assert.equal("claim_type" in body.data, true);
      assert.equal("hotkeys" in body.data, true);
      assert.ok(body.data.hotkeys === null || Array.isArray(body.data.hotkeys));
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/children",
    (body) => {
      assert.equal(
        body.data.account,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
      assert.ok(body.data.subnets === null || Array.isArray(body.data.subnets));
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/parents",
    (body) => {
      assert.equal(
        body.data.account,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
      assert.ok(body.data.subnets === null || Array.isArray(body.data.subnets));
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/identity",
    (body) => {
      assert.equal(
        body.data.account,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
      assert.equal(typeof body.data.has_identity, "boolean");
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/identity-history?limit=5",
    (body) => {
      assert.equal(
        body.data.account,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
      assert.equal(Array.isArray(body.data.entries), true);
      assert.equal(body.data.entries.length <= 5, true);
    },
  ],
  [
    "/api/v1/sudo/key",
    (body) => {
      assert.equal("hotkey" in body.data, true);
    },
  ],
  [
    "/api/v1/network/parameters",
    (body) => {
      assert.equal("tao_weight" in body.data, true);
      assert.equal("stake_threshold_tao" in body.data, true);
      assert.equal("pending_childkey_cooldown_blocks" in body.data, true);
      // #8747: block emission is DERIVED from TotalIssuance, never read from
      // the `BlockEmission` storage item, which reads 1.0 TAO and has been
      // stale since the first halving. Asserted against the live response
      // because the failure mode is silent: a stale 1.0 looks perfectly
      // plausible and makes every emission share wrong by exactly 2x.
      assert.equal("total_issuance_tao" in body.data, true);
      assert.equal("block_emission_tao" in body.data, true);
      assert.equal("block_emission_halvings" in body.data, true);
      const halvings = body.data.block_emission_halvings;
      const emission = body.data.block_emission_tao;
      if (halvings !== null && emission !== null) {
        assert.equal(Number.isInteger(halvings), true);
        // The curve is a step: emission is exactly 1 TAO shifted right by the
        // halving count. Any other value means the storage item leaked back in
        // or the derivation drifted from the runtime formula.
        assert.equal(
          emission,
          1 / 2 ** halvings,
          `block_emission_tao ${emission} does not match 1/2^${halvings}`,
        );
        assert.ok(
          halvings >= 1,
          "the network is past its first halving; halvings < 1 means the stale BlockEmission item is being read",
        );
      }
      // #8742: the gate parameters. Asserted live because both failure modes
      // are silent -- a 16-byte value routed through a u64 decoder reads as
      // null (looks like an RPC problem), and an unset exponent collapsed to 0
      // reads as a real setting that makes the gate 0.5 for every subnet.
      assert.equal("emission_gate_bar" in body.data, true);
      assert.equal("emission_bar_quantile" in body.data, true);
      assert.equal("emission_gate_exponent" in body.data, true);
      assert.equal("emission_gate_exponent_effective" in body.data, true);
      const effective = body.data.emission_gate_exponent_effective;
      if (effective !== null) {
        assert.ok(
          effective > 0,
          `emission_gate_exponent_effective ${effective} must never be 0 -- h = 0 makes the Hill gate 0.5 for every subnet`,
        );
      }
      const quantile = body.data.emission_bar_quantile;
      if (quantile !== null) {
        assert.ok(
          quantile > 0 && quantile < 1,
          `emission_bar_quantile ${quantile} is not a quantile; a 128-bit value decoded as u64 would land outside this range`,
        );
      }
    },
  ],
  [
    "/api/v1/evm/address/0x0000000000000000000000000000000000000001",
    (body) => {
      assert.equal(
        body.data.h160,
        "0x0000000000000000000000000000000000000001",
      );
      assert.equal("ss58" in body.data, true);
    },
  ],
  // The EVM transaction explorer reads the chain core, which this harness
  // does not bind, so the decline IS the correct behaviour; the routes are
  // registered and routed, and tests/evm-transactions.test.ts serves both
  // from a fake chain core.
  [
    "/api/v1/evm/transactions",
    (body) =>
      assert.equal((body.error as Row).code, "evm_transactions_unavailable"),
    { expect_status: 503 },
  ],
  [
    "/api/v1/evm/transactions/0x072e35a2d178b5ad4b090ae0505f3f70c3f794ccc2d42cca2d026963d49275c8",
    (body) =>
      assert.equal((body.error as Row).code, "evm_transactions_unavailable"),
    { expect_status: 503 },
  ],
  [
    "/api/v1/chain/transfers/daily",
    (body) => {
      // No chain store is bound in this harness, so the one honest body is
      // the decline: no rows and every count NULL (never 0 or false: an
      // unreadable store is not a measured empty series).
      assert.deepEqual(body.data.degraded, { reason: "unavailable" });
      assert.equal(body.data.days, 30);
      assert.equal(body.data.day_count, null);
      assert.equal(body.data.coverage_complete, null);
      assert.equal(body.data.coverage_from_block, null);
      assert.deepEqual(body.data.rows, []);
    },
  ],
  [
    "/api/v1/network/randomness",
    (body) => {
      assert.equal("last_stored_round" in body.data, true);
      assert.equal("oldest_stored_round" in body.data, true);
      assert.equal("stored_round_span" in body.data, true);
    },
  ],
  [
    "/api/v1/subnets/7/wallets",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.wallets), true);
      assert.equal(body.data.wallet_count, body.data.wallets.length);
      for (const w of body.data.wallets) {
        // #10488: the evidence travels WITH the claim. A consumer repeating an
        // attribution must be able to check it without a second call.
        assert.equal(Array.isArray(w.source_urls), true);
        assert.equal(typeof w.chain_derived, "boolean");
        // `owner` is read from SubnetOwner and can never be declared, so it is
        // the one role that is allowed to carry no evidence.
        if (w.role === "owner") {
          assert.equal(w.chain_derived, true);
        } else {
          assert.equal(w.chain_derived, false);
        }
        assert.equal(Array.isArray(w.activity.legs), true);
      }
    },
  ],
  [
    "/api/v1/subnets/7/owner-cut",
    (body) => {
      assert.equal(body.data.netuid, 7);
      const d = body.data.disposition;
      // #10485: absence of flow evidence is `unresolved`, never held. Claiming
      // held from a read we did not do is the false negative that would report
      // "still held" for every subnet on the network.
      assert.equal(d.buckets["held-as-stake"], null);
      assert.equal(typeof d.reconciles, "boolean");
      assert.equal(Array.isArray(d.notes), true);
      // #10484: the share is echoed so nobody has to assume 18%.
      assert.equal("owner_cut" in body.data.accrual, true);
    },
  ],
  [
    "/api/v1/subnets/7/revenue",
    (body) => {
      assert.equal(body.data.netuid, 7);
      const r = body.data.revenue;
      assert.equal(r.netuid, 7);
      // The emission side is real for every subnet, revenue or not.
      assert.equal(typeof r.emission.tao, "number");
      assert.equal(r.emission.basis, "tao_total");
      // #10446/#10447: a subnet with no observed revenue reports null, never
      // 0 — 127 of 129 are in that state, and rendering them 0% covered would
      // be a false claim about each of them.
      assert.equal("revenue_usd" in r, true);
      if (r.revenue_usd === null) {
        assert.equal(r.coverage_ratio, null);
        assert.equal(r.subsidy_multiple, null);
      }
      assert.equal(Array.isArray(r.sources), true);
      assert.equal(typeof r.provenance, "string");
      assert.equal(typeof r.verification.verified, "boolean");
    },
  ],
  [
    "/api/v1/chain/revenue-coverage",
    (body) => {
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(typeof body.data.observed_count, "number");
      // The covered set can never exceed the network.
      assert.equal(body.data.observed_count <= body.data.subnet_count, true);
      assert.equal(Array.isArray(body.data.subnets), true);
    },
  ],
  [
    "/api/v1/subnets/7/recycled",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal("recycled_tao" in body.data, true);
    },
  ],
  [
    "/api/v1/subnets/7/burn",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal("burn_tao" in body.data, true);
    },
  ],
  [
    "/api/v1/subnets/7/burn/history",
    (body) => {
      // #9402. A subnet with no recorded prices is an EMPTY series, never a 404 --
      // "we have not been recording this" is a real state.
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.points), true);
      assert.equal(typeof body.data.point_count, "number");
      // Newest first, so a caller charting it does not have to sort.
      const at = body.data.points.map((p: { observed_at: string }) =>
        Date.parse(p.observed_at),
      );
      assert.deepEqual(
        at,
        [...at].sort((a: number, b: number) => b - a),
      );
    },
  ],
  [
    "/api/v1/subnets/7/holders",
    (body) => {
      // #9557. The route never 404s and never serves a bare empty ranking: either
      // `holders` is a real list, or it is empty WITH a degraded.reason saying why.
      // An empty array on its own would read as "nobody holds this subnet's alpha",
      // which is a measurement this route may not make while its inputs are unproven.
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.holders), true);
      if (body.data.holders.length === 0) {
        assert.equal(typeof body.data.degraded?.reason, "string");
      }
      // Ranked by alpha, descending -- asserted as ordering rather than truthiness,
      // since a holder with a genuine zero is still a holder.
      const alpha = body.data.holders.map((h: { alpha: number }) => h.alpha);
      assert.deepEqual(
        alpha,
        [...alpha].sort((a: number, b: number) => b - a),
      );
      // The aggregates describe the WHOLE subnet, so holder_count is never bounded
      // by the returned page -- that is the invariant a `?limit=` slice must not break.
      if (body.data.holder_count !== null) {
        assert.equal(body.data.holder_count >= body.data.holders.length, true);
      }
    },
  ],
  [
    "/api/v1/network/tao-usd",
    (body) => {
      // #9609. An empty series is a real state (nothing priced in the window),
      // so this never 404s and `latest` is simply null.
      assert.equal(Array.isArray(body.data.points), true);
      assert.equal(typeof body.data.point_count, "number");
      // Newest first, so a caller charting it does not have to sort.
      const at = body.data.points.map((p: { observed_at: string }) =>
        Date.parse(p.observed_at),
      );
      assert.deepEqual(
        at,
        [...at].sort((a: number, b: number) => b - a),
      );
      // A null price is `insufficient_pools`, never a zero -- the CHECK
      // constraint pairs them and this route must not collapse the pair.
      for (const p of body.data.points) {
        assert.notEqual(p.usd_per_tao, 0);
      }
      // #13164: the provenance labels. The card's own series is the composed
      // index, and the on-chain oracle block declines to null in this
      // harness (no oracle store bound) -- never a fabricated price.
      assert.equal(body.data.source, "pool_composite");
      assert.equal(body.data.oracle, null);
      // priced_point_count can never exceed the points it counts.
      assert.equal(body.data.priced_point_count <= body.data.point_count, true);
      if (body.data.latest !== null) {
        assert.equal(typeof body.data.latest.price_basis, "string");
        assert.equal(Array.isArray(body.data.latest.pools), true);
      }
    },
  ],
  [
    "/api/v1/subnets/7/surface-history",
    (body) => {
      // #9612. A subnet whose surfaces never changed is an EMPTY trail, never a
      // 404 -- stability is the common case.
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.changes), true);
      // Newest first, so a caller reading recent churn does not have to sort.
      const at = body.data.changes.map((c: { recorded_at: string }) =>
        Date.parse(c.recorded_at),
      );
      assert.deepEqual(
        at,
        [...at].sort((a: number, b: number) => b - a),
      );
      // surface_count counts DISTINCT surfaces, so it can never exceed the
      // number of changes it was derived from.
      assert.equal(body.data.surface_count <= body.data.change_count, true);
      // Every action is one this API actually defines -- an unrecognised
      // string would teach a consumer a vocabulary that does not exist.
      for (const c of body.data.changes) {
        if (c.action !== null) {
          assert.equal(
            ["insert", "update", "delete"].includes(c.action),
            true,
            `unknown action ${c.action}`,
          );
        }
      }
    },
  ],
  [
    "/api/v1/chain/governance/emission-changes",
    (body) => {
      // #9615. These tables gain a row only when a value MOVED, so an empty
      // feed is the steady state -- never a 404.
      assert.equal(Array.isArray(body.data.changes), true);
      assert.equal(typeof body.data.change_count, "number");
      // Newest first ACROSS all three tables: the union is taken in SQL so the
      // cap means "the newest N changes", not the newest N of each.
      const at = body.data.changes.map((c: { observed_at: string }) =>
        Date.parse(c.observed_at),
      );
      assert.deepEqual(
        at,
        [...at].sort((a: number, b: number) => b - a),
      );
      // predates_capture rides on EVERY entry -- a first observation is not a
      // governance event, and the count is what lets a reader subtract them.
      for (const c of body.data.changes) {
        assert.equal(typeof c.predates_capture, "boolean");
        assert.equal(["param", "subnet", "flow"].includes(c.kind), true);
        // Each kind carries only its own fields: a param entry has no netuid.
        if (c.kind === "param") assert.equal("netuid" in c, false);
        if (c.kind === "subnet") assert.equal("value" in c, false);
      }
      assert.equal(
        body.data.predates_capture_count <= body.data.change_count,
        true,
      );
    },
  ],
  [
    "/api/v1/health/failure-reasons",
    (body) => {
      // #9622. An empty window is a MEASUREMENT, not a decline: only a failed
      // read carries `degraded`.
      if (body.data.degraded) {
        assert.equal(body.data.total_checks, null);
        assert.equal(body.data.days_covered, null);
        return;
      }
      assert.equal(Array.isArray(body.data.reasons), true);
      assert.equal(Array.isArray(body.data.series), true);
      // days_covered comes from the ROWS, so it can never exceed the days the
      // series actually carries -- a gap in probing must not read as coverage.
      assert.equal(body.data.days_covered, body.data.series.length);
      // The failures are a subset of the checks, by construction.
      assert.equal(body.data.failing_checks <= body.data.total_checks, true);
      const summed = body.data.reasons.reduce(
        (n: number, r: { checks: number }) => n + r.checks,
        0,
      );
      assert.equal(summed, body.data.total_checks);
      for (const r of body.data.reasons) {
        // Vocabulary the API actually defines -- an unrecognised string would
        // teach a consumer one it does not.
        assert.equal(
          [
            "live",
            "redirected",
            "transient",
            "rate-limited",
            "timeout",
            "dead",
            "content-mismatch",
            "unsupported",
            "auth-required",
          ].includes(r.classification),
          true,
          `unknown classification ${r.classification}`,
        );
        // redirected is serving, not failing.
        if (r.classification === "live" || r.classification === "redirected") {
          assert.equal(r.is_failure, false);
          // NULL rather than zero: the question does not apply.
          assert.equal(r.failure_share, null);
        }
      }
      // Newest last, so a caller plotting the series need not reverse it.
      const days = body.data.series.map((d: { day: string }) => d.day);
      assert.deepEqual(days, [...days].sort());
    },
  ],
  [
    "/api/v1/search/resolve?q=7",
    (body) => {
      // #362. The AMBIGUITY contract is the thing worth asserting live: `7` is
      // both a real subnet and a real block, so a single answer here would mean
      // the route started guessing.
      assert.equal(Array.isArray(body.data.matches), true);
      assert.equal(body.data.match_count, body.data.matches.length);
      assert.equal(body.data.match_count, 2, "7 is a subnet AND a block");
      // Subnet first, the order the site's search boxes use (#12025).
      assert.deepEqual(
        body.data.matches.map((m: { kind: string }) => m.kind),
        ["subnet", "block"],
      );
      // A UI must not navigate on an ambiguous query.
      assert.equal(body.data.unambiguous, false);
      for (const match of body.data.matches as Array<{
        api_path: string;
        ui_path: string;
      }>) {
        assert.match(match.api_path, /^\/api\/v1\//);
        assert.match(match.ui_path, /^\//);
      }
    },
  ],
  [
    "/api/v1/chain/indexer-lag",
    (body) => {
      // #9620. Either a real measurement or a declared decline -- never a
      // confident zero, because a zero-millisecond lag is the most flattering
      // thing this route could say about a dead pipeline.
      if (body.data.degraded) {
        assert.equal(body.data.block_count, null);
        assert.equal(body.data.write_latency_ms, null);
        assert.equal(body.data.head_age_ms, null);
        return;
      }
      assert.equal(body.data.block_count > 0, true);
      const l = body.data.write_latency_ms;
      // Ordered by construction: these are nearest-rank quantiles over one
      // ranking, so a p95 below its p50 would mean the ranking was not applied.
      assert.equal(l.min <= l.p50, true);
      assert.equal(l.p50 <= l.p95, true);
      assert.equal(l.p95 <= l.p99, true);
      assert.equal(l.p99 <= l.max, true);
      // The mean of a set lies within its range -- the cheapest check that the
      // aggregate and the percentiles came from the same rows.
      assert.equal(l.min <= l.mean && l.mean <= l.max, true);
      // The window is published because the table is pruned; a distribution
      // without its bounds would read as a lifetime one.
      assert.equal(
        body.data.window.oldest_block <= body.data.window.newest_block,
        true,
      );
      assert.equal(typeof body.data.head_age_ms, "number");
    },
  ],
  [
    "/api/v1/chain/concentration/history",
    (body) => {
      // #9628. An empty window is a MEASUREMENT: only a failed read declines.
      if (body.data.degraded) {
        assert.equal(body.data.point_count, null);
        return;
      }
      assert.equal(Array.isArray(body.data.points), true);
      assert.equal(body.data.point_count, body.data.points.length);
      // More than one builder version means the series changes DEFINITION
      // partway along -- it must be reported, not inferred.
      assert.equal(Array.isArray(body.data.builder_versions), true);
      const seen = new Set();
      for (const p of body.data.points as Array<{
        day: string;
        builder_version: number | null;
        stake: { gini?: number } | null;
      }>) {
        if (p.builder_version !== null) seen.add(p.builder_version);
        // A null scorecard is "no measurable distribution", never zeros -- so
        // when one IS present its ratios must be real ratios.
        if (p.stake && typeof p.stake.gini === "number") {
          assert.equal(p.stake.gini >= 0 && p.stake.gini <= 1, true);
        }
      }
      assert.deepEqual(
        [...body.data.builder_versions].sort(),
        [...seen].sort(),
      );
      // Oldest first, so a caller plotting the series need not reverse it.
      const days = body.data.points.map((p: { day: string }) => p.day);
      assert.deepEqual(days, [...days].sort());
    },
  ],
  [
    "/api/v1/subnets/64/mechanisms",
    (body) => {
      // #13162: no mechanisms store is bound in this harness, so the one
      // honest body is the decline -- an empty registry with a NULL count
      // (never 0: every subnet has at least mechanism 0).
      assert.deepEqual(body.data.mechanisms, []);
      assert.equal(body.data.mechanism_count, null);
      assert.equal(body.data.captured_at, null);
      assert.equal(body.data.netuid, 64);
    },
  ],
  [
    "/api/v1/subnets/64/alpha-dividends",
    (body) => {
      // #13163: no dividends store is bound in this harness, so the one
      // honest body is the decline -- an empty registry with a NULL count
      // (never 0: an empty registry is not a measured zero accrual).
      assert.deepEqual(body.data.dividends, []);
      assert.equal(body.data.hotkey_count, null);
      assert.equal(body.data.captured_at, null);
      assert.equal(body.data.netuid, 64);
    },
  ],
  [
    "/api/v1/subnets/64/weights/similarity",
    (body) => {
      // #9391: no weight-vector store is bound in this harness, so the one
      // honest body is the decline -- a NULL validator_count, never 0.
      assert.equal(body.data.validator_count, null);
      assert.equal(body.data.pair_count, null);
      assert.equal(body.data.summary, null);
      assert.deepEqual(body.data.pairs, []);
      assert.equal(body.data.netuid, 64);
    },
  ],
  [
    "/api/v1/subnets/64/weight-matrix?setter=3",
    (body) => {
      // No weight-vector store is bound in this harness, so the one honest
      // body is the decline -- a NULL setter_count, never 0, and no vector
      // even when a setter is asked for.
      assert.equal(body.data.setter_count, null);
      assert.equal(body.data.target_count, null);
      assert.equal(body.data.observed_at, null);
      assert.deepEqual(body.data.setters, []);
      assert.deepEqual(body.data.received, []);
      assert.equal(body.data.vector, null);
      assert.equal(body.data.netuid, 64);
    },
  ],
  [
    "/api/v1/subnets/64/gamma",
    (body) => {
      // #13164: no Gamma store is bound in this harness, so the one honest
      // body is the decline -- a NULL state (never a zeroed one: an absent
      // capture is not a measured Gamma-off subnet).
      assert.equal(body.data.gamma, null);
      assert.equal(body.data.captured_at, null);
      assert.equal(body.data.netuid, 64);
    },
  ],
  [
    "/api/v1/subnets/64/gamma/history",
    (body) => {
      // #13164: same decline through the series -- empty points with a NULL
      // count (never 0: an empty series is not a measured history).
      assert.deepEqual(body.data.points, []);
      assert.equal(body.data.point_count, null);
      assert.equal(body.data.captured_at, null);
      assert.equal(body.data.netuid, 64);
    },
  ],
  [
    "/api/v1/chain/gamma",
    (body) => {
      // #13164: same decline chain-wide -- the global flag NULL (never a
      // measured off-switch) and an empty subnet list with a NULL count.
      assert.equal(body.data.enabled, null);
      assert.equal(body.data.subnet_count, null);
      assert.deepEqual(body.data.subnets, []);
    },
  ],
  [
    "/api/v1/gamma/deposits",
    (body) => {
      // #13164: no deposits store is bound in this harness, so the one
      // honest body is the decline -- an empty list with a NULL count
      // (never 0: an empty list is not a measured deposit-free chain).
      assert.deepEqual(body.data.deposits, []);
      assert.equal(body.data.deposit_count, null);
      assert.equal(body.data.captured_at, null);
    },
  ],
  [
    "/api/v1/subnets/64/services",
    (body) => {
      // #13164: no services store is bound in this harness, so the one
      // honest body is the decline -- an empty registry with a NULL count
      // (never 0: an empty registry is not a measured service-less subnet).
      assert.deepEqual(body.data.services, []);
      assert.equal(body.data.service_count, null);
      assert.equal(body.data.captured_at, null);
      assert.equal(body.data.netuid, 64);
    },
  ],
  [
    "/api/v1/subnets/64/emission-split",
    (body) => {
      // MET-7365: no state store is bound in this harness, so the one honest
      // body is the decline -- no observation, so no split and no history,
      // and the runtime's default is never served in their place.
      assert.equal(body.data.netuid, 64);
      assert.equal(body.data.observed_block, null);
      assert.equal(body.data.exists, null);
      assert.equal(body.data.split, null);
      assert.deepEqual(body.data.history, []);
      assert.deepEqual(body.data.lifecycle_history, []);
    },
  ],
  [
    "/api/v1/chain/emission-splits",
    (body) => {
      // MET-7365: the same decline, chain-wide; the default split it carries
      // for comparison is the runtime's own (InitialSubnetOwnerCut 11796/65535).
      assert.equal(body.data.observed_block, null);
      assert.equal(body.data.subnet_count, null);
      assert.equal(body.data.custom_count, null);
      assert.deepEqual(body.data.subnets, []);
      assert.equal(body.data.default_split.parts.owner, "3320329489486196244");
    },
  ],
  [
    "/api/v1/subnets/64/commitments",
    (body) => {
      // MET-7365: no state store in this harness either, so the decline --
      // no observation, so no total and no rows, never an empty list that
      // would say the subnet's hotkeys published nothing.
      assert.equal(body.data.netuid, 64);
      assert.equal(body.data.observed_block, null);
      assert.equal(body.data.total, null);
      assert.equal(body.data.limit, 100);
      assert.equal(body.data.offset, 0);
      assert.deepEqual(body.data.commitments, []);
    },
  ],
  [
    "/api/v1/subnets/64/alpha-pools",
    (body) => {
      // No alpha-pools store is bound in this harness, so the one honest body
      // is the decline -- a NULL pool_count, never 0.
      assert.equal(body.data.netuid, 64);
      assert.equal(body.data.pool_count, null);
      assert.equal(body.data.subnet_alpha, null);
      assert.deepEqual(body.data.pools, []);
    },
  ],
  [
    "/api/v1/subnets/64/alpha-pools/5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
    (body) => {
      assert.equal(body.data.netuid, 64);
      assert.equal(body.data.pool, null);
      assert.equal(body.data.holder_count, null);
      assert.deepEqual(body.data.holders, []);
    },
  ],
  [
    "/api/v1/subnets/64/alpha-pools/5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY/history",
    (body) => {
      assert.equal(body.data.netuid, 64);
      assert.equal(body.data.epoch_count, null);
      assert.deepEqual(body.data.history, []);
    },
  ],
  [
    "/api/v1/subnets/64/owner-links",
    (body) => {
      // No owner-links store is bound in this harness, so the one honest
      // body is the decline -- a NULL account_count, never 0, with what the
      // reads cannot see still stated.
      assert.equal(body.data.netuid, 64);
      assert.equal(body.data.owner_coldkey, null);
      assert.equal(body.data.account_count, null);
      assert.deepEqual(body.data.accounts, []);
      assert.ok(body.data.cannot_see.length > 0);
    },
  ],
  [
    "/api/v1/subnets/64/timeline",
    (body) => {
      // No subnet state store is bound in this harness, so the one honest
      // body is the decline -- a NULL entry_count, never 0.
      assert.equal(body.data.netuid, 64);
      assert.equal(body.data.entry_count, null);
      assert.equal(body.data.complete_from, null);
      assert.deepEqual(body.data.entries, []);
    },
  ],
  [
    "/api/v1/accounts/5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY/funding",
    (body) => {
      // No chain store is bound in this harness, so the one honest body is
      // the decline -- a NULL recipient_count and hub, never 0 or false.
      assert.equal(
        body.data.address,
        "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
      );
      assert.equal(body.data.recipient_count, null);
      assert.equal(body.data.hub, null);
      assert.deepEqual(body.data.first_funders, []);
      assert.deepEqual(body.data.recipients, []);
    },
  ],
  [
    "/api/v1/subnets/64/insider-score",
    (body) => {
      // No insider-signals store is bound in this harness, so the one honest
      // body is the decline -- a NULL score with its reason, never 0.
      assert.equal(body.data.netuid, 64);
      assert.equal(body.data.method, "insider-v1");
      assert.equal(body.data.score, null);
      assert.ok(body.data.withheld_reason);
      assert.deepEqual(body.data.factors, []);
    },
  ],
  [
    "/api/v1/subnets/64/insider-score/history",
    (body) => {
      // The daily table is read through readStore; a harness with no store
      // answers the decline, and a series counts its own points.
      assert.equal(body.data.netuid, 64);
      assert.equal(body.data.method, "insider-v1");
      if (body.data.degraded) {
        assert.equal(body.data.point_count, null);
        assert.deepEqual(body.data.points, []);
        return;
      }
      assert.equal(body.data.point_count, body.data.points.length);
      assert.ok(body.data.distinct_observations <= body.data.point_count);
      const days = body.data.points.map((p: { day: string }) => p.day);
      assert.deepEqual(days, [...days].sort());
    },
  ],
  [
    "/api/v1/chain/insider-scores",
    (body) => {
      // Highest first, the withheld last with rank null.
      assert.equal(body.data.method, "insider-v1");
      if (body.data.degraded) {
        assert.equal(body.data.subnet_count, null);
        assert.deepEqual(body.data.subnets, []);
        return;
      }
      const scores = body.data.subnets.map(
        (s: { score: number | null }) => s.score ?? -1,
      );
      assert.deepEqual(
        scores,
        [...scores].sort((a, b) => b - a),
      );
      assert.equal(
        body.data.scored_count,
        body.data.subnets.filter(
          (s: { rank: number | null }) => s.rank !== null,
        ).length,
      );
    },
  ],
  [
    "/api/v1/subnets/64/insider-signals",
    (body) => {
      // No insider-signals store is bound in this harness, so the one honest
      // body is the decline -- a NULL signal_count, never 0.
      assert.equal(body.data.netuid, 64);
      assert.equal(body.data.signal_count, null);
      assert.deepEqual(body.data.signals, []);
      assert.ok(body.data.cannot_see.length > 0);
    },
  ],
  [
    "/api/v1/subnets/64/commitments/5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
    (body) => {
      // MET-7365: one hotkey's decline: no observation, no state.
      assert.equal(body.data.netuid, 64);
      assert.equal(
        body.data.hotkey,
        "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
      );
      assert.equal(body.data.observed_block, null);
      assert.equal(body.data.exists, null);
      assert.equal(body.data.current, null);
      assert.deepEqual(body.data.history, []);
    },
  ],
  [
    "/api/v1/subnets/64/pool",
    (body) => {
      // No market store is bound in this harness: no sample, no history.
      assert.equal(body.data.netuid, 64);
      assert.equal(body.data.latest, null);
      assert.deepEqual(body.data.history, []);
    },
  ],
  [
    "/api/v1/chain/economics",
    (body) => {
      assert.equal(body.data.latest, null);
      assert.deepEqual(body.data.history, []);
    },
  ],
  [
    "/api/v1/subnets/64/weight-delegates",
    (body) => {
      // Nothing observed, so no count: never a zero.
      assert.equal(body.data.netuid, 64);
      assert.equal(body.data.observed_block, null);
      assert.equal(body.data.delegate_count, null);
      assert.deepEqual(body.data.delegates, []);
    },
  ],
  [
    "/api/v1/subnets/1/swap-quote?direction=tao_for_alpha&amount=1000000000",
    (body) => {
      // A live answer or the decline, whichever the harness's network allows.
      assert.equal(body.data.netuid, 1);
      assert.equal(body.data.direction, "tao_for_alpha");
      assert.equal(body.data.amount, "1000000000");
      assert.equal(body.data.block_number === null, body.data.quote === null);
    },
  ],
  [
    "/api/v1/chain/stake-fee?amount=1000000000&origin_coldkey=5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5&destination_hotkey=5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5&destination_netuid=1",
    (body) => {
      assert.equal(body.data.origin, null);
      assert.deepEqual(body.data.destination, {
        hotkey: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
        netuid: 1,
      });
      assert.equal(body.data.block_number === null, body.data.fee === null);
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/baskets",
    (body) => {
      assert.equal(
        body.data.ss58,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
      assert.equal(
        body.data.block_number === null,
        body.data.positions === null,
      );
    },
  ],
  [
    "/api/v1/validators/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/basket/live",
    (body) => {
      assert.equal(
        body.data.hotkey,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
      assert.equal(body.data.block_number === null, body.data.trading === null);
    },
  ],
  [
    "/api/v1/subnets/64/swap",
    (body) => {
      // #13165: no swap store is bound in this harness, so the one honest
      // body is the decline -- a NULL state (never a zeroed one: an absent
      // capture is not a measured empty pool).
      assert.equal(body.data.swap, null);
      assert.equal(body.data.captured_at, null);
      assert.equal(body.data.netuid, 64);
    },
  ],
  [
    "/api/v1/subnets/64/alpha-assets",
    (body) => {
      // #13165: same decline for the AlphaAssets accounting -- a NULL state
      // (never a zeroed one: an absent capture is not a measured zero
      // issuance).
      assert.equal(body.data.alpha_assets, null);
      assert.equal(body.data.captured_at, null);
      assert.equal(body.data.netuid, 64);
    },
  ],
  [
    "/api/v1/subnets/64/limit-orders",
    (body) => {
      // #13165: no limit-orders store is bound in this harness, so the one
      // honest body is the decline -- an empty book with a NULL count
      // (never 0: an empty book is not a measured order-less subnet).
      assert.deepEqual(body.data.orders, []);
      assert.equal(body.data.order_count, null);
      assert.equal(body.data.captured_at, null);
      assert.equal(body.data.netuid, 64);
    },
  ],
  [
    "/api/v1/subnets/64/baskets",
    (body) => {
      // #12021: no market store is bound in this harness, so the one honest
      // body is the decline -- a NULL capture with both counts NULL.
      assert.equal(body.data.capture, null);
      assert.equal(body.data.held_count, null);
      assert.equal(body.data.target_count, null);
      assert.deepEqual(body.data.held, []);
      assert.deepEqual(body.data.targeted, []);
      assert.equal(body.data.netuid, 64);
    },
  ],
  [
    "/api/v1/chain/baskets",
    (body) => {
      // #13163: no capture store is bound in this harness, so the one honest
      // body is the decline -- a NULL capture with a NULL fund count (0 is
      // reserved for a completed capture's real measurement).
      assert.equal(body.data.capture, null);
      assert.equal(body.data.fund_count, null);
      assert.deepEqual(body.data.baskets, []);
    },
  ],
  [
    "/api/v1/chain/baskets/returns",
    (body) => {
      // #12020: no market store is bound in this harness, so the shared
      // period declines -- capture and benchmark NULL, no funds.
      assert.equal(body.data.capture, null);
      assert.equal(body.data.benchmark, null);
      assert.equal(body.data.fund_count, null);
      assert.deepEqual(body.data.funds, []);
      assert.equal(body.data.rank_by, "root_staker_return");
    },
  ],
  [
    "/api/v1/chain/baskets/coverage",
    (body) => {
      // #12020: the backfill report declines the same way.
      assert.equal(body.data.capture, null);
      assert.equal(body.data.store, null);
      assert.equal(body.data.fund_count, null);
      assert.deepEqual(body.data.funds, []);
    },
  ],
  [
    "/api/v1/validators/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/basket",
    (body) => {
      // #13163: same decline through the per-validator card -- capture and
      // basket NULL, holdings/targets empty.
      assert.equal(body.data.capture, null);
      assert.equal(body.data.basket, null);
      assert.deepEqual(body.data.holdings, []);
      assert.deepEqual(body.data.targets, []);
      assert.equal(
        body.data.hotkey,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
    },
  ],
  [
    "/api/v1/validators/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/basket/history",
    (body) => {
      // #12020: no market store is bound in this harness, so the history
      // declines -- capture and point_count NULL, no points or returns.
      assert.equal(body.data.capture, null);
      assert.equal(body.data.point_count, null);
      assert.deepEqual(body.data.points, []);
      assert.deepEqual(body.data.returns, []);
      assert.equal(body.data.methodology.version, 2);
      assert.equal(
        body.data.hotkey,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/locks",
    (body) => {
      // #13163: no locks store is bound in this harness, so the one honest
      // body is the decline -- an empty list with a NULL count (never 0: an
      // empty list is not a measured lock-free account).
      assert.deepEqual(body.data.locks, []);
      assert.equal(body.data.lock_count, null);
      assert.equal(body.data.captured_at, null);
      assert.equal(
        body.data.ss58,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/balance/history",
    (body) => {
      // No balance history store is bound in this harness, so the one honest
      // body is the decline: no points with a NULL count (never 0: an
      // unreadable store is not a measured empty series).
      assert.equal(
        body.data.ss58,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
      assert.equal(body.data.window, "90d");
      if (body.data.degraded) {
        assert.deepEqual(body.data.degraded, { reason: "unavailable" });
        assert.equal(body.data.point_count, null);
        assert.deepEqual(body.data.points, []);
        return;
      }
      assert.equal(body.data.point_count, body.data.points.length);
      const days = body.data.points.map((p: { day: string }) => p.day);
      assert.deepEqual(days, [...days].sort());
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/autostake",
    (body) => {
      // No autostake store is bound in this harness, so the one honest body
      // is the decline: empty lists with NULL counts (never 0: an unread map
      // is not a measured account without autostake).
      assert.deepEqual(body.data.destinations, []);
      assert.equal(body.data.destination_count, null);
      assert.deepEqual(body.data.incoming, []);
      assert.equal(body.data.incoming_count, null);
      assert.equal(body.data.observed_block, null);
    },
  ],
  [
    "/api/v1/accounts/pending-coldkey-swaps",
    (body) => {
      // #13166: no coldkey-swaps store is bound in this harness, so the one
      // honest body is the decline -- an empty list with a NULL count (never
      // 0: an empty list is not a measured swap-free chain) and a null
      // policy.
      assert.deepEqual(body.data.swaps, []);
      assert.equal(body.data.swap_count, null);
      assert.equal(body.data.policy, null);
      assert.equal(body.data.captured_at, null);
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/coldkey-swap",
    (body) => {
      // #13166: same decline through the same unbound seam -- a null
      // announcement and coldkey-swap lineage, an empty hotkey lineage with a
      // NULL count.
      assert.equal(body.data.announcement, null);
      assert.equal(body.data.lineage.coldkey, null);
      assert.deepEqual(body.data.lineage.hotkey, []);
      assert.equal(body.data.lineage.hotkey_count, null);
      assert.equal(body.data.captured_at, null);
      assert.equal(
        body.data.ss58,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
    },
  ],
  [
    "/api/v1/gamma/spends",
    (body) => {
      // No state store is bound in this harness, so the one honest body is
      // the decline: nothing observed, so no count and no total.
      assert.equal(body.data.observed_block, null);
      assert.equal(body.data.spend_count, null);
      assert.equal(body.data.total_amount, null);
      assert.deepEqual(body.data.spends, []);
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/gamma",
    (body) => {
      // The same decline for one account: neither map observed.
      assert.equal(
        body.data.ss58,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
      assert.equal(body.data.deposits_observed_block, null);
      assert.equal(body.data.spent, null);
      assert.deepEqual(body.data.deposits, []);
      assert.deepEqual(body.data.spends, []);
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/proxies",
    (body) => {
      // #13166: no proxies store is bound in this harness, so the one honest
      // body is the decline -- an empty list with a NULL count (never 0: an
      // empty list is not a measured delegation-free account).
      assert.deepEqual(body.data.proxies, []);
      assert.equal(body.data.proxy_count, null);
      assert.equal(body.data.deposit, null);
      assert.equal(body.data.captured_at, null);
      assert.equal(
        body.data.ss58,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/multisigs",
    (body) => {
      // #13166: same decline through the unbound multisigs seam.
      assert.deepEqual(body.data.multisigs, []);
      assert.equal(body.data.multisig_count, null);
      assert.equal(body.data.captured_at, null);
      assert.equal(
        body.data.ss58,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
    },
  ],
  [
    "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/relations",
    (body) => {
      // ADR 0029 phase 5: no relations store is bound in this harness, so the
      // decline -- no coverage, no count and no rows, never an empty history
      // that would say the account has no relations.
      assert.equal(
        body.data.account,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
      assert.equal(body.data.family, null);
      assert.equal(body.data.coverage, null);
      assert.equal(body.data.limit, 50);
      assert.equal(body.data.next_cursor, null);
      assert.equal(body.data.event_count, null);
      assert.deepEqual(body.data.events, []);
    },
  ],
  [
    "/api/v1/admin-actions",
    (body) => {
      // ADR 0029 phase 5: the same decline through the same unbound seam.
      assert.equal(body.data.netuid, null);
      assert.equal(body.data.coverage, null);
      assert.equal(body.data.limit, 50);
      assert.equal(body.data.next_cursor, null);
      assert.equal(body.data.action_count, null);
      assert.deepEqual(body.data.actions, []);
    },
  ],
  [
    "/api/v1/chain/subnet-price-share-composition",
    (body) => {
      assert.equal(body.data.quality, "estimated_observed_price_set");
      assert.equal(Array.isArray(body.data.points), true);
      assert.equal(body.data.points.length <= 56, true);
      assert.equal(body.data.series.length <= 6, true);
      assert.equal(
        body.data.point_count,
        body.data.degraded ? null : body.data.points.length,
      );
    },
  ],
  [
    "/api/v1/subnets/74/emission-pipeline/history",
    (body) => {
      // #9625. An empty series is a MEASUREMENT: only a failed read declines.
      if (body.data.degraded) {
        assert.equal(body.data.point_count, null);
        assert.equal(body.data.distinct_observations, null);
        return;
      }
      assert.equal(Array.isArray(body.data.points), true);
      assert.equal(body.data.point_count, body.data.points.length);
      // The depth the series BEGINS at rides on every response, so a short
      // series reads as a start rather than as dropped days.
      assert.equal(typeof body.data.first_captured_day, "string");
      // A carried-forward day is the same observation twice, so the count of
      // independent samples can never exceed the rows returned.
      assert.equal(
        body.data.distinct_observations <= body.data.point_count,
        true,
      );
      let previousBlock: number | null = null;
      let distinct = 0;
      for (const p of body.data.points as Array<{
        day: string;
        pipeline_block: number;
        repeats_previous_observation: boolean;
      }>) {
        // Every point is pinned: without a block it cannot say which chain
        // state it describes.
        assert.equal(Number.isInteger(p.pipeline_block), true);
        const repeats: boolean =
          previousBlock !== null && p.pipeline_block === previousBlock;
        assert.equal(p.repeats_previous_observation, repeats);
        if (!repeats) distinct += 1;
        previousBlock = p.pipeline_block;
      }
      // The published count is the one a reader would compute themselves.
      assert.equal(body.data.distinct_observations, distinct);
      // Oldest first, so a caller plotting the series need not reverse it.
      const days = body.data.points.map((p: { day: string }) => p.day);
      assert.deepEqual(days, [...days].sort());
    },
  ],
  [
    "/api/v1/subnets/74/deregistration-ranking/history",
    (body) => {
      // #10296. The same honesty contract as the pipeline series above, over a
      // REPLAYED rank rather than a stored one.
      if (body.data.degraded) {
        assert.equal(body.data.point_count, null);
        assert.equal(body.data.distinct_observations, null);
        return;
      }
      assert.equal(Array.isArray(body.data.points), true);
      assert.equal(body.data.point_count, body.data.points.length);
      assert.equal(typeof body.data.first_captured_day, "string");
      assert.equal(
        body.data.distinct_observations <= body.data.point_count,
        true,
      );
      let previousBlock: number | null = null;
      let distinct = 0;
      for (const p of body.data.points as Array<{
        day: string;
        pinned_block: number;
        repeats_previous_observation: boolean;
        rank: number | null;
        immune: boolean;
        ranked_count: number;
      }>) {
        assert.equal(Number.isInteger(p.pinned_block), true);
        // THE INVARIANT THIS ROUTE LIVES OR DIES ON: an immune subnet holds no
        // position in the prunable order, and a prunable one always holds a
        // position inside the field it was ranked against. A rank on an immune
        // day is a standing the pallet never granted.
        if (p.immune) assert.equal(p.rank, null);
        else {
          assert.equal(Number.isInteger(p.rank), true);
          assert.equal((p.rank as number) >= 1, true);
          assert.equal((p.rank as number) <= p.ranked_count, true);
        }
        const repeats: boolean =
          previousBlock !== null && p.pinned_block === previousBlock;
        assert.equal(p.repeats_previous_observation, repeats);
        if (!repeats) distinct += 1;
        previousBlock = p.pinned_block;
      }
      assert.equal(body.data.distinct_observations, distinct);
      const days = body.data.points.map((p: { day: string }) => p.day);
      assert.deepEqual(days, [...days].sort());
    },
  ],
  [
    "/api/v1/review/attribution-candidates",
    (body) => {
      // #11227. A candidate is a LEAD, and the two things that make it
      // reviewable are the address and the page it came from -- a row missing
      // either is not something a human can adjudicate.
      if (body.data.degraded) {
        assert.equal(body.data.candidate_count, null);
        assert.equal(body.data.reviewable_count, null);
        return;
      }
      assert.equal(Array.isArray(body.data.candidates), true);
      assert.equal(body.data.candidate_count, body.data.candidates.length);
      // THE RULE IS PUBLISHED, so a caller can reproduce the split rather than
      // trust it. Without this the suppression is invisible.
      assert.equal(Number.isInteger(body.data.listing_address_cap), true);
      assert.equal(body.data.listing_address_cap >= 1, true);
      // A BOUNDED PAGE MUST NEVER READ AS THE POPULATION. This is the defect
      // the older registry list routes have: no total, so counting a limited
      // fetch reports the limit.
      assert.equal(
        body.data.candidate_count <= body.data.reviewable_count,
        true,
      );
      for (const c of body.data.candidates as Array<{
        ss58: string;
        source_url: string;
        netuid: number;
        source_address_count: number | null;
      }>) {
        assert.equal(typeof c.ss58, "string");
        assert.equal(c.ss58.length > 0, true);
        assert.equal(typeof c.source_url, "string");
        assert.equal(c.source_url.length > 0, true);
        assert.equal(Number.isInteger(c.netuid), true);
        // The listing rule, verified on the served rows rather than assumed:
        // anything over the cap must have been suppressed, not shown.
        if (c.source_address_count !== null) {
          assert.equal(
            c.source_address_count <= body.data.listing_address_cap,
            true,
            `${c.source_url} yielded ${c.source_address_count} addresses`,
          );
        }
      }
    },
  ],
  [
    "/api/v1/chain/holders",
    (body) => {
      // #9607. Never 404s and never serves a bare empty ranking: either
      // `subnets` is real, or it is empty WITH a degraded.reason. An empty array
      // alone would read as "no subnet has any holders".
      assert.equal(Array.isArray(body.data.subnets), true);
      if (body.data.subnets.length === 0) {
        assert.equal(typeof body.data.degraded?.reason, "string");
      }
      // Ranked by the requested sort, descending, nulls last.
      const shares = body.data.subnets
        .map((s: { top1_share: number | null }) => s.top1_share)
        .filter((v: number | null) => v !== null);
      assert.deepEqual(
        shares,
        [...shares].sort((a: number, b: number) => b - a),
      );
      // The network rollup carries NO cross-subnet alpha sum -- adding different
      // subnets' alpha is the #8803 dimensional bug, and its absence is the
      // contract, not an omission.
      assert.equal("total_alpha" in (body.data.network ?? {}), false);
      // subnet_count describes the network, so it is never bounded by the page.
      if (body.data.subnet_count !== null) {
        assert.equal(body.data.subnet_count >= body.data.subnets.length, true);
      }
    },
  ],
  [
    "/api/v1/chain/burn",
    (body) => {
      // #9399. The two counts stay separate on purpose: subnet_count is what the
      // chain reports exists, read_count is how many were read, and a gap between
      // them is how a partial read announces itself.
      assert.equal("subnet_count" in body.data, true);
      assert.equal(typeof body.data.read_count, "number");
      assert.equal(Array.isArray(body.data.subnets), true);
      // Ranked cheapest-first, and a genuine zero burn is a real entry rather than
      // an absence -- so this asserts ordering, not truthiness.
      const burns = body.data.subnets.map(
        (s: { burn_tao: number }) => s.burn_tao,
      );
      assert.deepEqual(
        burns,
        [...burns].sort((a, b) => a - b),
      );
      for (const entry of body.data.subnets) {
        assert.equal(typeof entry.netuid, "number");
        assert.equal(typeof entry.burn_tao, "number");
      }
    },
  ],
  [
    "/api/v1/subnets/7/ownership-history",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.ownership_changes), true);
      assert.equal(typeof body.data.count, "number");
    },
  ],
  [
    "/api/v1/subnets/7/conviction",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.leaderboard), true);
      assert.equal(typeof body.data.count, "number");
    },
  ],
  [
    "/api/v1/subnets/7/lease",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.ok(
        body.data.leased === null || typeof body.data.leased === "boolean",
      );
    },
  ],
  [
    "/api/v1/crowdloans",
    (body) => {
      assert.ok(Array.isArray(body.data.crowdloans));
      // `crowdloan_count` is null when the chain read did not land (#9898) --
      // the same nullable-on-RPC-failure discipline as `leased` just above and
      // `exists` on /crowdloans/{id}. It is NOT 0, which this route's contract
      // documents as "every allocated id was dissolved". Nothing is asserted
      // about the array in that case: an empty list is all a failed read can
      // produce, and asserting it would assert the failure rather than the
      // contract.
      if (body.data.crowdloan_count === null) {
        assert.equal(typeof body.data.degraded?.reason, "string");
        return;
      }
      assert.equal(body.data.degraded, undefined);
      assert.equal(body.data.crowdloan_count, body.data.crowdloans.length);
      // A dissolved record is omitted while NextCrowdloanId keeps counting,
      // so the count is bounded by it rather than equal to it.
      assert.ok(
        body.data.next_crowdloan_id === null ||
          body.data.crowdloan_count <= body.data.next_crowdloan_id,
      );
    },
  ],
  [
    "/api/v1/crowdloans/0",
    (body) => {
      assert.equal(body.data.crowdloan_id, 0);
      assert.ok(
        body.data.exists === null || typeof body.data.exists === "boolean",
      );
    },
  ],
  [
    "/api/v1/subnets/7/lease/history",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.lease_events), true);
      assert.equal(typeof body.data.count, "number");
    },
  ],
  [
    "/api/v1/blocks",
    (body) => {
      assert.equal(Array.isArray(body.data.blocks), true);
      assert.equal(typeof body.data.block_count, "number");
    },
  ],
  [
    "/api/v1/blocks/summary",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(typeof body.data.block_count, "number");
      // block_time / throughput are an object or null on a cold store.
      assert.ok(
        body.data.block_time === null ||
          typeof body.data.block_time === "object",
      );
      assert.ok(
        body.data.throughput === null ||
          typeof body.data.throughput === "object",
      );
    },
  ],
  [
    "/api/v1/blocks/1000000",
    (body) => {
      assert.equal(body.data.ref, "1000000");
      assert.equal("block" in body.data, true);
    },
  ],
  [
    "/api/v1/blocks/1000000/extrinsics",
    (body) => {
      assert.equal(body.data.ref, "1000000");
      assert.equal(Array.isArray(body.data.extrinsics), true);
      assert.equal(typeof body.data.extrinsic_count, "number");
    },
  ],
  [
    "/api/v1/blocks/1000000/events",
    (body) => {
      assert.equal(body.data.ref, "1000000");
      assert.equal(Array.isArray(body.data.events), true);
      assert.equal(typeof body.data.event_count, "number");
    },
  ],
  [
    "/api/v1/extrinsics",
    (body) => {
      assert.equal(Array.isArray(body.data.extrinsics), true);
      assert.equal(typeof body.data.extrinsic_count, "number");
    },
  ],
  [
    `/api/v1/extrinsics/0x${"a".repeat(64)}`,
    (body) => {
      assert.equal(body.data.ref, `0x${"a".repeat(64)}`);
      assert.equal("extrinsic" in body.data, true);
    },
  ],
  [
    "/api/v1/sudo",
    (body) => {
      assert.equal(Array.isArray(body.data.extrinsics), true);
      assert.equal(typeof body.data.extrinsic_count, "number");
    },
  ],
  [
    "/api/v1/governance/config-changes",
    (body) => {
      assert.equal(Array.isArray(body.data.extrinsics), true);
      assert.equal(typeof body.data.extrinsic_count, "number");
    },
  ],
  [
    // #8699: the capability matrix. Asserted on the SHAPE an agent plans
    // against — every network reports three family lists, and mainnet reports
    // nothing unserved.
    "/api/v1/networks",
    (body) => {
      assert.equal(typeof body.data.default_network, "string");
      assert.equal(Array.isArray(body.data.networks), true);
      assert.ok(body.data.networks.length > 0);
      for (const network of body.data.networks as Row[]) {
        assert.equal(Array.isArray(network.served_families), true);
        assert.equal(Array.isArray(network.unserved_families), true);
        assert.equal(Array.isArray(network.partial_families), true);
        assert.equal(Array.isArray(network.aliases), true);
      }
      const mainnet = body.data.networks.find((n: Row) => n.is_default);
      assert.ok(mainnet, "no default network reported");
      assert.deepEqual(mainnet.unserved_families, []);
    },
  ],
  [
    "/api/v1/runtime",
    (body) => {
      assert.equal(Array.isArray(body.data.transitions), true);
      assert.equal(typeof body.data.transition_count, "number");
    },
  ],
  [
    // A paid export fails closed when this credential-free harness has no
    // payment configuration: disabling settlement must not grant the paid
    // work for free. Configured quotes and settlement are covered by the x402
    // protocol and router tests (tests/x402-*.test.ts).
    "/api/v1/export/chain-events",
    (body) => assert.equal((body.error as Row).code, "x402_unavailable"),
    { expect_status: 503 },
  ],
  [
    // Postgres-backed all-events tier (ADR 0013): DATA_API is mocked above; api.ts
    // rewraps the bare body in the canonical envelope, so the data shape is asserted.
    "/api/v1/chain-events",
    (body) => {
      assert.equal(Array.isArray(body.data.events), true);
      assert.equal(typeof body.data.count, "number");
    },
  ],
  [
    "/api/v1/chain-events/stats",
    (body) => {
      assert.equal(Array.isArray(body.data.activity), true);
      assert.equal(typeof body.data.window_blocks, "number");
      assert.equal(typeof body.data.groups, "number");
    },
  ],
  [
    "/api/v1/blocks/100/chain-events",
    (body) => {
      assert.equal(Array.isArray(body.data.events), true);
      assert.equal(typeof body.data.count, "number");
    },
  ],
  [
    "/api/v1/chain/activity",
    (body) => {
      assert.equal(Array.isArray(body.data.days), true);
      assert.equal(typeof body.data.day_count, "number");
      assert.equal(typeof body.data.window, "string");
    },
  ],
  [
    "/api/v1/chain/calls",
    (body) => {
      assert.equal(Array.isArray(body.data.calls), true);
      assert.equal(typeof body.data.total_extrinsics, "number");
      assert.equal(typeof body.data.group_by, "string");
    },
  ],
  [
    "/api/v1/chain/signers",
    (body) => {
      assert.equal(Array.isArray(body.data.signers), true);
      assert.equal(typeof body.data.signer_count, "number");
    },
  ],
  [
    "/api/v1/chain/transfers?window=7d&limit=5",
    (body) => {
      assert.equal(typeof body.data.total_volume_tao, "number");
      assert.equal(typeof body.data.transfer_count, "number");
      assert.equal(Array.isArray(body.data.top_senders), true);
      assert.equal(Array.isArray(body.data.top_receivers), true);
    },
  ],
  [
    "/api/v1/chain/transfer-pairs?window=7d&limit=5",
    (body) => {
      assert.equal(typeof body.data.total_volume_tao, "number");
      assert.equal(typeof body.data.transfer_count, "number");
      assert.equal(typeof body.data.unique_pairs, "number");
      assert.equal(Array.isArray(body.data.pairs), true);
    },
  ],
  [
    "/api/v1/chain/stake-flow?window=7d&limit=5",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(typeof body.data.network, "object");
      assert.equal(
        body.data.net_flow_distribution === null ||
          typeof body.data.net_flow_distribution === "object",
        true,
      );
      assert.equal(Array.isArray(body.data.subnets), true);
    },
  ],
  [
    "/api/v1/chain/alpha-volume?limit=5",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(body.data.window, "24h");
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(typeof body.data.network, "object");
      assert.equal(
        body.data.volume_distribution === null ||
          typeof body.data.volume_distribution === "object",
        true,
      );
      assert.equal(Array.isArray(body.data.subnets), true);
    },
  ],
  [
    "/api/v1/chain/fees",
    (body) => {
      assert.equal(Array.isArray(body.data.daily), true);
      assert.equal(Array.isArray(body.data.top_fee_payers), true);
      assert.equal(typeof body.data.day_count, "number");
    },
  ],
  [
    "/api/v1/chain/weights",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(typeof body.data.network, "object");
      assert.equal(
        body.data.intensity_distribution === null ||
          typeof body.data.intensity_distribution === "object",
        true,
      );
      assert.equal(Array.isArray(body.data.subnets), true);
    },
  ],
  [
    "/api/v1/chain/weights/setters",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(typeof body.data.distinct_setters, "number");
      assert.equal(typeof body.data.weight_sets, "number");
      assert.equal(typeof body.data.setter_count, "number");
      assert.equal(Array.isArray(body.data.setters), true);
    },
  ],
  [
    "/api/v1/chain/serving",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(typeof body.data.network, "object");
      assert.equal(
        body.data.intensity_distribution === null ||
          typeof body.data.intensity_distribution === "object",
        true,
      );
      assert.equal(Array.isArray(body.data.subnets), true);
    },
  ],
  [
    "/api/v1/chain/prometheus",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(typeof body.data.network, "object");
      assert.equal(
        body.data.intensity_distribution === null ||
          typeof body.data.intensity_distribution === "object",
        true,
      );
      assert.equal(Array.isArray(body.data.subnets), true);
    },
  ],
  [
    "/api/v1/chain/axon-removals",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(typeof body.data.network, "object");
      assert.equal(
        body.data.intensity_distribution === null ||
          typeof body.data.intensity_distribution === "object",
        true,
      );
      assert.equal(Array.isArray(body.data.subnets), true);
    },
  ],
  [
    "/api/v1/chain/registrations",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(typeof body.data.network, "object");
      assert.equal(
        body.data.intensity_distribution === null ||
          typeof body.data.intensity_distribution === "object",
        true,
      );
      assert.equal(Array.isArray(body.data.subnets), true);
    },
  ],
  [
    "/api/v1/chain/deregistrations",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(typeof body.data.network, "object");
      assert.equal(
        body.data.intensity_distribution === null ||
          typeof body.data.intensity_distribution === "object",
        true,
      );
      assert.equal(Array.isArray(body.data.subnets), true);
    },
  ],
  [
    "/api/v1/chain/stake-moves",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(typeof body.data.network, "object");
      assert.equal(
        body.data.intensity_distribution === null ||
          typeof body.data.intensity_distribution === "object",
        true,
      );
      assert.equal(Array.isArray(body.data.subnets), true);
    },
  ],
  [
    "/api/v1/chain/stake-transfers",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(typeof body.data.network, "object");
      assert.equal(typeof body.data.network.transfers, "number");
      assert.equal(
        body.data.intensity_distribution === null ||
          typeof body.data.intensity_distribution === "object",
        true,
      );
      assert.equal(Array.isArray(body.data.subnets), true);
    },
  ],
  [
    "/api/v1/chain/performance",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(typeof body.data.neuron_count, "number");
      // each lens is a metrics/distribution object or null on a cold store.
      assert.equal(
        body.data.incentive === null || typeof body.data.incentive === "object",
        true,
      );
      assert.equal(
        body.data.trust === null || typeof body.data.trust === "object",
        true,
      );
    },
  ],
  [
    "/api/v1/chain/idle-stake",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(typeof body.data.total_idle_stake_alpha, "number");
      assert.equal(Array.isArray(body.data.subnets), true);
    },
  ],
  [
    "/api/v1/chain/identity-history",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(typeof body.data.count, "number");
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(Array.isArray(body.data.changes), true);
    },
  ],
  [
    "/api/v1/self-health",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(
        ["operational", "degraded", "outage"].includes(body.data.verdict),
        true,
      );
      assert.equal(Array.isArray(body.data.components), true);
      // Three components always present, even before the poller has written
      // anything -- their current_ok is null in that case, never false.
      assert.equal(body.data.components.length, 3);
      assert.equal(typeof body.data.measured_component_count, "number");
      for (const c of body.data.components) {
        assert.equal(typeof c.component, "string");
        assert.equal(
          c.current_ok === null || typeof c.current_ok === "boolean",
          true,
        );
        assert.equal(Array.isArray(c.days), true);
      }
    },
  ],
  [
    "/api/v1/chain/yield",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(typeof body.data.neuron_count, "number");
      // aggregate yield + distribution are a number/object or null on cold store.
      assert.equal(
        body.data.network_yield === null ||
          typeof body.data.network_yield === "number",
        true,
      );
      assert.equal(
        body.data.distribution === null ||
          typeof body.data.distribution === "object",
        true,
      );
    },
  ],
  [
    "/api/v1/chain/concentration",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(typeof body.data.neuron_count, "number");
      assert.equal(typeof body.data.entity_count, "number");
      // each lens is a metrics object or null on a cold store.
      assert.equal(
        body.data.stake === null || typeof body.data.stake === "object",
        true,
      );
    },
  ],
  [
    "/api/v1/chain/concentration/subnets",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      // The query is echoed back, so a caller can tell which ordering they are
      // reading -- and so a cold-tier response says what it WOULD have ranked.
      assert.equal(typeof body.data.lens, "string");
      assert.equal(typeof body.data.sort, "string");
      assert.equal(
        body.data.order === "asc" || body.data.order === "desc",
        true,
      );
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(typeof body.data.measured_subnet_count, "number");
      assert.equal(typeof body.data.network, "object");
      assert.equal(Array.isArray(body.data.subnets), true);
      // A row always carries `unmeasured`, because "nobody earned anything
      // measurable here" and "we did not measure" are different facts and the
      // nulls alone cannot tell them apart.
      for (const row of body.data.subnets) {
        assert.equal(typeof row.netuid, "number");
        assert.equal(typeof row.unmeasured, "boolean");
      }
    },
  ],
  [
    "/api/v1/chain/turnover",
    (body) => {
      assert.equal(body.data.schema_version, 1);
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(typeof body.data.comparable, "boolean");
      assert.equal(typeof body.data.network, "object");
      assert.equal(
        body.data.stability_distribution === null ||
          typeof body.data.stability_distribution === "object",
        true,
      );
      assert.equal(Array.isArray(body.data.subnets), true);
    },
  ],
  [
    "/api/v1/chain/tokenomics",
    (body) => {
      assert.equal(body.data.block, PINNED_BLOCK);
      assert.equal(body.data.max_supply_tao, 21_000_000);
      // The schedule's steps are the runtime's: halving n begins at
      // 21M x (1 - 2^-n) and emits 1 / 2^n TAO a block.
      const schedule = body.data.schedule as Row[];
      schedule.forEach((step, n) => {
        assert.equal(step.halving, n);
        assert.equal(step.starts_at_issuance_tao, 21_000_000 * (1 - 2 ** -n));
        assert.equal(step.block_emission_tao, 2 ** -n);
      });
      assert.equal(
        body.data.block_emission_tao,
        schedule[body.data.halvings as number]!.block_emission_tao,
      );
      // The holdings partition the issuance, to the rao.
      const holdings = body.data.holdings as Row | null;
      if (holdings !== null) {
        const sum =
          (holdings.subnet_reserves_tao as number) +
          (holdings.root_reserve_tao as number) +
          (holdings.outside_reserves_tao as number);
        assert.ok(
          Math.abs(sum - (body.data.total_issuance_tao as number)) < 1e-6,
        );
      }
    },
  ],
  [
    "/api/v1/chain/emission-pipeline",
    (body) => {
      assert.equal(body.data.chain_state.block, PINNED_BLOCK);
      assert.equal(Array.isArray(body.data.subnets), true);
      // The identities are evaluated on the rows being served, so a green
      // fixture must come back green -- a false here would mean the
      // reconstruction disagrees with the emission it was handed.
      assert.equal(
        body.data.verification.verified,
        true,
        `emission-pipeline identities failed: ${JSON.stringify(
          (body.data.verification.checks as Row[]).filter((c) => !c.ok),
        )}`,
      );
      assert.equal(body.data.field_sources.final_share.kind, "reconstructed");
    },
  ],
  [
    "/api/v1/chain/deregistration-ranking",
    (body) => {
      assert.equal(body.data.chain_state.block, PINNED_BLOCK);
      // The two lists PARTITION the subnets: an immune subnet is not ranked,
      // and a ranked one is not immune. Asserting only "ranked is an array"
      // would pass on a body that put every subnet in both.
      const ranked = body.data.ranked as Row[];
      const immune = body.data.immune as Row[];
      assert.equal(Array.isArray(ranked), true);
      assert.equal(Array.isArray(immune), true);
      assert.equal(
        ranked.some((r) => r.immune) || immune.some((r) => !r.immune),
        false,
        "ranked and immune must partition: no subnet may appear in both",
      );
      // Ranks are 1..n contiguous, and the order is non-decreasing in the
      // price the PALLET compares -- not in moving_price, which differs on a
      // Stable subnet.
      ranked.forEach((row, index) => assert.equal(row.rank, index + 1));
      for (let i = 1; i < ranked.length; i += 1) {
        assert.ok(
          (ranked[i - 1]!.comparison_price as number) <=
            (ranked[i]!.comparison_price as number),
          "ranked must be non-decreasing in comparison_price",
        );
      }
      assert.equal(
        body.data.next_to_deregister,
        ranked[0]?.netuid ?? null,
        "next_to_deregister must be rank 1",
      );
      assert.equal(
        body.data.field_sources.comparison_price.kind,
        "reconstructed",
      );
    },
  ],
  [
    "/api/v1/economics/trends",
    (body) => {
      assert.equal(Array.isArray(body.data.days), true);
      assert.equal(typeof body.data.day_count, "number");
      assert.equal(typeof body.data.window, "string");
    },
  ],
  [
    "/api/v1/subnets/7/uptime",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.surfaces), true);
      assert.equal(body.data.source, "live-cron-prober");
    },
  ],
  [
    "/api/v1/registry/leaderboards",
    (body) => {
      assert.equal(typeof body.data.boards, "object");
      assert.equal(Array.isArray(body.data.boards["most-complete"]), true);
    },
  ],
  [
    "/api/v1/compare?netuids=1",
    (body) => {
      assert.equal(Array.isArray(body.data.subnets), true);
      assert.equal(body.data.subnets.length, 1);
      assert.equal(body.data.subnets[0].netuid, 1);
      assert.equal(Array.isArray(body.data.requested_netuids), true);
    },
  ],
  [
    "/api/v1/compare/validators?hotkeys=5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
    (body) => {
      assert.equal(Array.isArray(body.data.validators), true);
      assert.equal(body.data.validators.length, 1);
      assert.equal(
        body.data.validators[0].hotkey,
        "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      );
      // Cold harness (no store) → zeroed detail, never 404.
      assert.equal(body.data.validators[0].subnet_count, 0);
      assert.equal(body.data.netuid, null);
      assert.equal(typeof body.data.validator_count, "number");
    },
  ],
  [
    "/api/v1/domains",
    (body) => {
      assert.equal(typeof body.data.domain_count, "number");
      assert.equal(Array.isArray(body.data.domains), true);
      assert.equal(body.data.domains.length, body.data.domain_count);
    },
  ],
  [
    "/api/v1/domains/inference/summary",
    (body) => {
      assert.equal(body.data.domain, "inference");
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(Array.isArray(body.data.netuids), true);
    },
  ],
  [
    "/api/v1/rpc/usage",
    (body) => {
      assert.equal(body.data.source, "rpc-proxy");
      assert.equal(typeof body.data.summary.total_requests, "number");
      assert.equal(typeof body.data.bucket_granularity, "string");
      assert.equal(Array.isArray(body.data.buckets), true);
      assert.equal(Array.isArray(body.data.endpoints), true);
      assert.equal(Array.isArray(body.data.networks), true);
    },
  ],
  [
    "/api/v1/profiles?profile_level=adapter-backed",
    (body) =>
      assert.equal(
        (body.data.profiles as Row[]).every(
          (profile) => profile.profile_level === "adapter-backed",
        ),
        true,
      ),
  ],
  [
    "/api/v1/subnets/7/profile",
    (body) => assert.equal(body.data.profile.netuid, 7),
  ],
  [
    "/api/v1/subnets/7/overview",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(typeof body.data.counts, "object");
      assert.equal(typeof body.data.profile, "object");
    },
  ],
  [
    "/api/v1/agent-catalog",
    (body) => {
      assert.equal(Array.isArray(body.data.subnets), true);
      assert.equal(typeof body.data.callable_service_count, "number");
    },
  ],
  [
    "/api/v1/agent-catalog/7",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.services), true);
    },
  ],
  [
    "/api/v1/subnets/7/surfaces?kind=subnet-api&limit=3",
    (body) =>
      assert.equal(
        (body.data.surfaces as Row[]).every(
          (surface) => surface.netuid === 7 && surface.kind === "subnet-api",
        ),
        true,
      ),
  ],
  [
    "/api/v1/endpoints?layer=bittensor-base&limit=2",
    (body) =>
      assert.equal(
        (body.data.endpoints as Row[]).every(
          (endpoint) => endpoint.layer === "bittensor-base",
        ),
        true,
      ),
  ],
  [
    "/api/v1/subnets/7/endpoints?kind=subnet-api",
    (body) =>
      assert.equal(
        (body.data.endpoints as Row[]).every(
          (endpoint) => endpoint.netuid === 7 && endpoint.kind === "subnet-api",
        ),
        true,
      ),
  ],
  [
    "/api/v1/subnets/7/candidates?limit=2",
    (body) =>
      assert.equal(
        (body.data.candidates as Row[]).every(
          (candidate) => candidate.netuid === 7,
        ),
        true,
      ),
  ],
  [
    "/api/v1/subnets/7/health?status=ok",
    (body) =>
      assert.equal(
        (body.data.surfaces as Row[]).every(
          (surface) => surface.netuid === 7 && surface.status === "ok",
        ),
        true,
      ),
  ],
  [
    "/api/v1/surfaces?kind=openapi",
    (body) =>
      assert.equal(
        (body.data.surfaces as Row[]).every(
          (surface) => surface.kind === "openapi",
        ),
        true,
      ),
  ],
  [
    "/api/v1/candidates?state=schema-valid",
    (body) =>
      assert.equal(
        (body.data.candidates as Row[]).every(
          (candidate) => candidate.state === "schema-valid",
        ),
        true,
      ),
  ],
  [
    "/api/v1/providers",
    (body) => assert.equal(Array.isArray(body.data.providers), true),
  ],
  [
    "/api/v1/providers/allways",
    (body) => assert.equal(body.data.provider.id, "allways"),
  ],
  [
    "/api/v1/providers/allways/endpoints",
    (body) =>
      assert.equal(
        (body.data.endpoints as Row[]).every(
          (endpoint) => endpoint.provider === "allways",
        ),
        true,
      ),
  ],
  [
    "/api/v1/coverage",
    (body) =>
      assert.equal(Number.isInteger(body.data.chain_subnet_count), true),
  ],
  [
    "/api/v1/coverage-depth?tier=machine-usable&limit=3",
    (body) => {
      assert.equal(Number.isInteger(body.data.subnet_count), true);
      assert.equal(Array.isArray(body.data.rows), true);
      assert.equal(body.data.rows.length <= 3, true);
      assert.equal(
        (body.data.rows as Row[]).every((row) => row.tier === "machine-usable"),
        true,
      );
      assert.equal(Array.isArray(body.data.ranked_queue), true);
    },
  ],
  [
    "/api/v1/economics",
    (body) => {
      assert.equal(Array.isArray(body.data.subnets), true);
      assert.equal(Number.isInteger(body.data.summary.total_validators), true);
      // Rows are ordered by emission share, highest first.
      assert.equal(
        (body.data.subnets as Row[]).every(
          (row, i) =>
            i === 0 ||
            (row.emission_share ?? -1) <=
              (body.data.subnets[i - 1].emission_share ?? -1),
        ),
        true,
      );
    },
  ],
  [
    "/api/v1/curation?coverage_level=probed",
    (body) =>
      assert.equal(
        (body.data.curation as Row[]).every(
          (entry) => entry.coverage_level === "probed",
        ),
        true,
      ),
  ],
  ["/api/v1/gaps", (body) => assert.equal(Array.isArray(body.data.gaps), true)],
  [
    "/api/v1/registry/summary",
    (body) => {
      assert.equal(typeof body.data.subnet_count, "number");
      assert.equal(Array.isArray(body.data.top_subnets), true);
    },
  ],
  [
    "/api/v1/lineage",
    (body) => {
      assert.equal(typeof body.data.link_count, "number");
      assert.equal(Array.isArray(body.data.links), true);
    },
  ],
  [
    "/api/v1/fixtures",
    (body) => {
      assert.equal(typeof body.data.fixture_count, "number");
      assert.equal(Array.isArray(body.data.fixtures), true);
    },
  ],
  [
    "/api/v1/fixtures/7:subnet-api:new_v2",
    (body) => {
      assert.equal(body.data.surface_id, "7:subnet-api:new_v2");
      assert.equal(body.data.response.status, 200);
      assert.deepEqual(body.data.response.body, { ok: true });
    },
  ],
  [
    "/api/v1/agent-resources",
    (body) => {
      assert.equal(Array.isArray(body.data.resources), true);
      assert.equal(Array.isArray(body.data.mcp.tools), true);
    },
  ],
  [
    "/api/v1/review/gaps?limit=3",
    (body) => assert.equal(body.data.priorities.length <= 3, true),
  ],
  [
    "/api/v1/subnets/7/gaps",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(Array.isArray(body.data.priorities), true);
      assert.equal(Array.isArray(body.data.enrichment_queue), true);
      assert.equal(
        (body.data.priorities as Row[]).every(
          (priority) => priority.netuid === 7,
        ),
        true,
      );
    },
  ],
  [
    // identity_promotion is a drainable queue — once every subnet's source-repo
    // identity is curated it is legitimately empty. Assert the filter only ever
    // returns matching profiles, not that any remain.
    "/api/v1/review/profile-completeness?identity_promotion_kinds=source-repo&sort=identity_promotion_kind_count&order=desc",
    (body) => {
      assert.equal(Array.isArray(body.data.profiles), true);
      assert.equal(
        (body.data.profiles as Row[]).every((profile) =>
          profile.identity_promotion_kinds.includes("source-repo"),
        ),
        true,
      );
    },
  ],
  [
    "/api/v1/review/adapter-candidates?limit=3",
    (body) => assert.equal(body.data.candidates.length <= 3, true),
  ],
  [
    "/api/v1/review/enrichment-queue?lane=direct-submission&direct_submission_kinds=openapi&limit=3",
    (body) => {
      assert.equal(body.data.queue.length <= 3, true);
      assert.equal(
        (body.data.queue as Row[]).every(
          (entry) =>
            entry.lane === "direct-submission" &&
            entry.direct_submission_kinds.includes("openapi"),
        ),
        true,
      );
    },
  ],
  [
    "/api/v1/review/enrichment-evidence?evidence_action=replace-stale-evidence&missing_kinds=openapi&limit=3",
    (body) => {
      assert.equal(body.data.entries.length <= 3, true);
      assert.equal(
        (body.data.entries as Row[]).every(
          (entry) =>
            entry.evidence_action === "replace-stale-evidence" &&
            entry.missing_kinds.includes("openapi"),
        ),
        true,
      );
    },
  ],
  [
    "/api/v1/review/enrichment-targets?target_type=surface-candidate&kind=openapi&limit=3",
    (body) => {
      assert.equal(body.data.targets.length <= 3, true);
      assert.equal(
        (body.data.targets as Row[]).every(
          (target) =>
            target.target_type === "surface-candidate" &&
            target.kind === "openapi",
        ),
        true,
      );
    },
  ],
  [
    "/api/v1/health",
    (body) => assert.equal(Array.isArray(body.data.subnets), true),
  ],
  [
    "/api/v1/incidents",
    (body) => {
      assert.equal(Array.isArray(body.data.surfaces), true);
      assert.equal(typeof body.data.summary.incident_count, "number");
    },
  ],
  [
    `/api/v1/health/history/${latestHealthHistoryDate}?limit=2`,
    (body) => {
      assert.equal(Array.isArray(body.data.surfaces), true);
      assert.equal(body.data.date, latestHealthHistoryDate);
      assert.equal(body.data.surfaces.length <= 2, true);
    },
  ],
  [
    "/api/v1/freshness",
    (body) =>
      assert.equal(
        Boolean(body.data.summary.native_snapshot_captured_at),
        true,
      ),
  ],
  [
    "/api/v1/source-health",
    (body) => assert.equal(Array.isArray(body.data.providers), true),
  ],
  [
    "/api/v1/evidence?q=allways",
    (body) => assert.equal(Array.isArray(body.data.claims), true),
  ],
  [
    "/api/v1/subnets/7/evidence?limit=3",
    (body) => {
      assert.equal(body.data.netuid, 7);
      assert.equal(body.data.claims.length <= 3, true);
    },
  ],
  [
    "/api/v1/changelog",
    (body) => assert.equal(body.data.source, "generated-artifact-diff"),
  ],
  [
    "/api/v1/source-snapshots",
    (body) => assert.equal(Array.isArray(body.data.sources), true),
  ],
  [
    "/api/v1/rpc/endpoints",
    (body) => assert.equal(Array.isArray(body.data.endpoints), true),
  ],
  [
    "/api/v1/rpc/pools",
    (body) => assert.equal(Array.isArray(body.data.pools), true),
  ],
  [
    "/api/v1/endpoint-pools",
    (body) => assert.equal(Array.isArray(body.data.pools), true),
  ],
  [
    "/api/v1/endpoint-incidents?severity=critical",
    (body) =>
      assert.equal(
        (body.data.incidents as Row[]).every(
          (incident) => incident.severity === "critical",
        ),
        true,
      ),
  ],
  [
    "/api/v1/schemas",
    (body) => assert.equal(Array.isArray(body.data.schemas), true),
  ],
  ["/api/v1/adapters/gm", (body) => assert.equal(body.data.slug, "gm")],
  [
    "/api/v1/search?q=saygm",
    (body) => assert.equal(body.data.documents.length > 0, true),
  ],
  [
    "/api/v1/search-index?q=allways",
    (body) =>
      assert.equal(
        body.data.documents.length > 0 &&
          (body.data.documents as Row[]).every(
            (document) => !("tokens" in document),
          ),
        true,
      ),
  ],
  [
    "/api/v1/contracts",
    (body) => assert.equal(body.data.primary_domain, "api.metagraph.sh"),
  ],
  ["/api/v1/openapi.json", (body) => assert.equal(body.data.openapi, "3.1.0")],
  [
    "/api/v1/build",
    (body) => assert.equal(Number.isInteger(body.data.artifact_count), true),
  ],
  // --- The AI-native layer (#9092) ----------------------------------------
  // These three are why CheckOptions exists. Two need the AI binding, which
  // production has and this harness does not, so 503 ai_unavailable IS the
  // correct behaviour here -- asserting it proves the route is registered and
  // routed without pretending the binding exists.
  [
    "/api/v1/ask",
    (body) => assert.equal((body.error as Row).code, "ai_unavailable"),
    {
      method: "POST",
      body: { question: "which subnets expose public APIs?" },
      expect_status: 503,
    },
  ],
  [
    "/api/v1/search/semantic?q=developer%20tooling",
    (body) => assert.equal((body.error as Row).code, "ai_unavailable"),
    { expect_status: 503 },
  ],
  // --- The three routes #9967 documented ----------------------------------
  // Each was SERVED and absent from the contract, which meant this table --
  // and check-response-conformance, which skips a route with no spec entry --
  // never looked at them. Probed with ids that resolve nowhere, the same
  // posture as the surface-verify check below: the error still proves the
  // route is registered and routed.
  // The subscription store is a KV namespace this harness does not bind, so
  // `webhooks_unavailable` IS the correct behaviour here -- same argument the
  // two AI routes above make for their 503. It still proves the route is
  // registered and routed.
  [
    "/api/v1/webhooks/subscriptions/3f2a1c6e-9b7d-4e21-8c5a-2d4f6b8e0a13",
    (body) => assert.equal((body.error as Row).code, "webhooks_unavailable"),
    { expect_status: 503 },
  ],
  // The proxy target is a service binding this harness does not stand up, so
  // an upstream-unavailable verdict IS the correct behaviour here -- the same
  // argument the two AI routes above make for their 503.
  [
    "/api/v1/alerts/triggers/definitely-not-a-trigger",
    (body) => assert.equal((body.error as Row).code, "alert_trigger_not_found"),
    { expect_status: 404 },
  ],
  // Probed with an id that resolves NOWHERE, on purpose. A real surface id
  // makes this a live outbound request to a third-party host (measured 252ms
  // against ~4ms here), which would put someone else's uptime in CI's critical
  // path. The 404 still proves the route is registered, routed, and resolving
  // ids against the catalogue; probe behaviour itself has its own coverage.
  [
    "/api/v1/surfaces/definitely-not-a-surface/verify",
    (body) => assert.equal((body.error as Row).code, "surface_not_found"),
    { expect_status: 404 },
  ],
];

assert.equal(
  checks.length,
  API_ROUTES.length,
  "API validation checks must cover every configured API route",
);

for (const [route, assertion, options = {}] of checks) {
  const expectStatus = options.expect_status ?? 200;
  const response = await handleRequest(
    new Request(
      `https://metagraph.sh${route}`,
      options.body === undefined
        ? { method: options.method ?? "GET" }
        : {
            method: options.method ?? "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(options.body),
          },
    ),
    apiEnv(env),
    {},
  );
  assert.equal(
    response.status,
    expectStatus,
    `${route}: expected ${expectStatus}`,
  );
  // CORS is universal -- an error must be readable cross-origin too.
  assert.equal(
    response.headers.get("access-control-allow-origin"),
    "*",
    `${route}: missing CORS`,
  );
  const body = (await response.json()) as Row;
  if (expectStatus !== 200) {
    // The route is registered and routed; it just cannot produce a body in
    // this environment. Assert the error envelope is well-formed and hand the
    // whole thing to the check, which knows which error code it expects.
    //
    // ETag and the contract-version header are deliberately NOT asserted
    // here: measured across the existing catalogue, no error response carries
    // either -- a 404 on /api/v1/subnets/999999 and a 400 on a malformed
    // ?limit both omit them. They are properties of a cacheable success body,
    // not of every response.
    assert.equal(body.ok, false, `${route}: expected an error envelope`);
    assert.equal(body.schema_version, 1, `${route}: expected schema_version 1`);
    assert.ok(body.error, `${route}: error envelope must carry an error`);
    assertion(body);
    continue;
  }
  assert.ok(response.headers.get("etag"), `${route}: missing ETag`);
  assert.equal(
    response.headers.get("x-metagraph-contract-version"),
    CONTRACT_VERSION,
    `${route}: missing contract header`,
  );
  assert.equal(body.ok, true, `${route}: expected ok envelope`);
  assert.equal(body.schema_version, 1, `${route}: expected schema_version 1`);
  validateWorkerResponse(route, body);
  assertion(body);
}

// #6359: eight METAGRAPH_*_SOURCE flags make the live Worker serve their routes
// via tryDataApiTier → DATA_API rather than answering from the cold artifact.
// The cold harness above never sets them, so AJV only ever saw the empty
// fallback. Validate one representative route per flag with a DATA_API mock
// whose body is built by the same src/* builders workers/data-api.ts uses.
//
// THE VALUE USED BELOW IS "postgres", WHICH NO DEPLOYMENT SETS. Measured
// 2026-08-11 against the deployed Workers, not just the configs: metagraphed
// reads "retired" x8 and "d1" x5, metagraphed-data-api reads "d1" x3, and
// nothing anywhere reads "postgres". So this exercises the forwarding path
// through the one disjunct production cannot take -- the three flags that
// really forward do so via "d1" plus FORWARDABLE_TIER_FLAGS membership, which
// no case here covers. The AJV shapes it proves are still worth proving; the
// gap is that the gate does not test the branch production runs. #10223.
{
  const SS58 = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";
  const OBSERVED_AT_MS = 1_750_009_000_000;
  const BLOCK_NUM = 1_000_000;
  // `HASH` went with the block/extrinsic fixtures it keyed (#10190).

  // `blockRow` went with the METAGRAPH_BLOCKS_SOURCE case (#10190) -- it was
  // the only fixture that used it.
  // `extrinsicRow` went with its postgres-tier case (#10190).
  // `accountEventRow` went with its postgres-tier case (#10190).
  const neuronRow = {
    uid: 3,
    hotkey: SS58,
    coldkey: "5ColdkeyExample123456789012345678901234567890",
    active: 1,
    validator_permit: 1,
    rank: 0.5,
    trust: 0.9,
    validator_trust: 0.8,
    consensus: 0.7,
    incentive: 0.6,
    dividends: 0.4,
    emission_tao: 1.23,
    stake_tao: 456.7,
    registered_at_block: 100,
    is_immunity_period: 0,
    axon: "1.2.3.4:9000",
    take: null,
    block_number: BLOCK_NUM,
    captured_at: OBSERVED_AT_MS,
  };
  const hyperparamsRow = {
    netuid: 7,
    tempo: 360,
    registration_allowed: 1,
    commit_reveal_enabled: 0,
    liquid_alpha_enabled: 0,
    subnet_is_active: 1,
    transfers_enabled: 1,
    bonds_reset_enabled: 0,
    user_liquidity_enabled: 0,
    owner_cut_enabled: 0,
    owner_cut_auto_lock_enabled: 0,
    block_number: BLOCK_NUM,
    captured_at: OBSERVED_AT_MS,
  };
  const identityRow = {
    account: SS58,
    name: "Example Operator",
    url: "https://example.com",
    github: null,
    image: null,
    discord: null,
    description: null,
    additional: null,
    captured_at: OBSERVED_AT_MS,
  };
  // `identityHistoryRow` went with the METAGRAPH_SUBNET_IDENTITY_SOURCE case
  // (#10190) -- it was the only fixture that used it.

  interface DataApiTierCheck {
    flag: string;
    route: string;
    upstreamPath: string;
    data: unknown;
    assertion: (body: Row) => void;
  }

  const dataApiTierChecks: DataApiTierCheck[] = [
    // METAGRAPH_BLOCKS_SOURCE's case was REMOVED (#10190): every tryDataApiTier
    // call under that flag is gone across REST, GraphQL and MCP, so there is no
    // forward left to prove. The blocks family's real legs are the lakehouse
    // cold tier (list/detail/runtime) and the archived blocks-summary
    // projection -- covered by tests/blocks-cold-tier.test.ts,
    // tests/runtime-versions-cold-tier.test.ts and
    // tests/blocks-summary-artifact.test.ts.
    // METAGRAPH_EXTRINSICS_SOURCE's and METAGRAPH_ACCOUNT_EVENTS_SOURCE's cases
    // were REMOVED (#10190), with METAGRAPH_HEALTH_SOURCE's (which never had one).
    // Every tryDataApiTier call under those three flags is gone across REST,
    // GraphQL and MCP -- 174 sites -- so there is no forward left to prove. Their
    // real legs are the lakehouse cold tiers and the #9146 projections, covered by
    // the per-reader suites.
    //
    // THREE FLAGS REMAIN, and they are exactly FORWARDABLE_TIER_FLAGS. That is not
    // a coincidence to preserve by hand: a flag that gates a DATA_API leg must be
    // in that set, or it cannot forward at all, which is what made the other eight
    // families dead.
    {
      flag: "METAGRAPH_NEURONS_SOURCE",
      route: "/api/v1/subnets/7/metagraph",
      upstreamPath: "/api/v1/subnets/7/metagraph",
      data: buildSubnetMetagraph([neuronRow], 7),
      assertion: (body) => assert.equal(body.data.neurons[0].uid, 3),
    },
    {
      flag: "METAGRAPH_SUBNET_HYPERPARAMS_SOURCE",
      route: "/api/v1/subnets/7/hyperparameters",
      upstreamPath: "/api/v1/subnets/7/hyperparameters",
      data: buildSubnetHyperparams(hyperparamsRow, 7),
      assertion: (body) => assert.equal(body.data.hyperparameters.tempo, 360),
    },
    {
      flag: "METAGRAPH_ACCOUNT_IDENTITY_SOURCE",
      route: `/api/v1/accounts/${SS58}/identity`,
      upstreamPath: `/api/v1/accounts/${SS58}/identity`,
      data: buildAccountIdentity(identityRow, SS58),
      assertion: (body) => assert.equal(body.data.name, "Example Operator"),
    },
    // METAGRAPH_SUBNET_IDENTITY_SOURCE's case was REMOVED (#10190): every
    // tryDataApiTier call under that flag is gone, so there is no forward left to
    // prove. The route's real leg is the lakehouse cold tier, and nothing writes
    // subnet_identity_history at all until #10710 restores it as a Neon lane.
    // METAGRAPH_RPC_USAGE_SOURCE's case was REMOVED (#10190): src/rpc-usage-answer.ts
    // no longer has a Postgres arm at all, so there is no forward left to prove.
    // The route's cascade is Analytics Engine, then the lakehouse, then the zeroed
    // floor -- covered by tests/rpc-usage-answer.test.ts and tests/rpc-usage.test.ts.
  ];

  assert.equal(
    dataApiTierChecks.length,
    3,
    "data-api-tier AJV coverage must include all 3 flags that gate a DATA_API leg",
  );

  for (const {
    flag,
    route,
    upstreamPath,
    data,
    assertion,
  } of dataApiTierChecks) {
    let capturedPath: string | null = null;
    const forwardingEnv = createLocalArtifactEnv({
      [flag]: "data-api",
      DATA_API: {
        async fetch(request: Request) {
          const url = new URL(request.url);
          capturedPath = `${url.pathname}${url.search}`;
          return new Response(JSON.stringify(data), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
    });
    const response = await handleRequest(
      new Request(`https://metagraph.sh${route}`),
      apiEnv(forwardingEnv),
      {},
    );
    assert.equal(response.status, 200, `${flag} ${route}: expected 200`);
    assert.equal(
      capturedPath,
      upstreamPath,
      `${flag}: DATA_API must receive the forwarded path`,
    );
    const body = (await response.json()) as Row;
    assert.equal(body.ok, true, `${flag} ${route}: expected ok envelope`);
    assert.equal(body.schema_version, 1, `${flag} ${route}: schema_version`);
    validateWorkerResponse(route, body);
    assertion(body);
  }

  // THE ONE VALUE PRODUCTION RUNS. #10660 caught this gate proving the
  // forward through "postgres" -- a disjunct no deployment set -- while the
  // live spelling had no coverage. #10223 collapsed the disjunction: the tier
  // forwards on exactly "data-api", which is what every deployed config now
  // sets, so the loop above drives the branch production takes and there is no
  // second spelling left to miss.
  //
  // Both directions matter, and the negative is the load-bearing one:
  //
  //   forwards     the three flags in the set must forward on "data-api", or
  //                three live routes silently start serving the empty fallback.
  //   does NOT     a flag outside the set must not forward even on "data-api"
  //                -- the swept-family loop below. Widening the set (or
  //                fat-fingering a flag name into it) would make those routes
  //                forward, take a non-2xx, and fire captureDataApiTierFallback
  //                on every request -- with this gate still green.
  //
  // Mirrored rather than imported because the real set is module-private to
  // workers/data-api-tier.ts. The membership assertion below is what keeps the
  // mirror honest: add a flag there without adding a case here and it fails.
  const forwardableTierFlags = new Set<string>([
    "METAGRAPH_NEURONS_SOURCE",
    "METAGRAPH_SUBNET_HYPERPARAMS_SOURCE",
    "METAGRAPH_ACCOUNT_IDENTITY_SOURCE",
  ]);
  assert.deepEqual(
    dataApiTierChecks.map((check) => check.flag).sort(),
    [...forwardableTierFlags].sort(),
    "data-api-tier cases and FORWARDABLE_TIER_FLAGS must be the SAME set: a " +
      "flag in the set with no case here is an unproven forward, and a case " +
      "here for a flag outside it is a route reading a tier that cannot answer",
  );

  const sweptFamilyRoutes: { flag: string; route: string }[] = [
    { flag: "METAGRAPH_BLOCKS_SOURCE", route: "/api/v1/blocks" },
    { flag: "METAGRAPH_EXTRINSICS_SOURCE", route: "/api/v1/extrinsics" },
    {
      flag: "METAGRAPH_ACCOUNT_EVENTS_SOURCE",
      route: `/api/v1/accounts/${SS58}/events`,
    },
    { flag: "METAGRAPH_HEALTH_SOURCE", route: "/api/v1/health/trends" },
  ];
  for (const { flag, route } of sweptFamilyRoutes) {
    assert.equal(
      forwardableTierFlags.has(flag),
      false,
      `${flag}: a swept family's flag must not be in FORWARDABLE_TIER_FLAGS`,
    );
    let asked: string | null = null;
    // Driven at "data-api" -- the ONE value that forwards -- so passing here
    // proves the family has no tier read at all, not that it declined a
    // spelling nothing answers to.
    const sweptEnv = createLocalArtifactEnv({
      [flag]: "data-api",
      DATA_API: {
        async fetch(request: Request) {
          asked = new URL(request.url).pathname;
          return new Response(JSON.stringify({ schema_version: 1 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
    });
    await handleRequest(
      new Request(`https://metagraph.sh${route}`),
      apiEnv(sweptEnv),
      {},
    );
    assert.equal(
      asked,
      null,
      `${flag} ${route}: the tier read is retired (#10190) -- DATA_API must ` +
        `not be asked even with the flag set to "data-api"`,
    );
  }

  console.log(
    `Validated ${dataApiTierChecks.length} data-api-tier Worker API route(s) ` +
      `forwarding at "data-api", plus ${sweptFamilyRoutes.length} swept ` +
      `famil(ies) proven to read no tier even at "data-api".`,
  );
}

const paginated = await handleRequest(
  new Request(
    "https://metagraph.sh/api/v1/subnets?limit=2&sort=netuid&order=desc",
  ),
  apiEnv(env),
  {},
);
const paginatedBody = (await paginated.json()) as Row;
assert.equal(paginated.status, 200, "paginated subnets should return 200");
assert.equal(paginatedBody.data.subnets.length, 2);
assert.equal(paginatedBody.meta.pagination.returned, 2);
assert.equal(paginatedBody.meta.pagination.next_cursor, 2);
assert.equal(
  paginatedBody.data.subnets[0].netuid > paginatedBody.data.subnets[1].netuid,
  true,
);

for (const route of [
  "/api/v1/subnets?limit=0",
  "/api/v1/subnets?cursor=-1",
  "/api/v1/subnets?order=sideways",
  "/api/v1/subnets?sort=unknown_field",
  "/api/v1/subnets?netuid=not-a-number",
  "/api/v1/subnets/64/weight-matrix?setter=65536",
  "/api/v1/review/enrichment-targets?target_type=unknown",
]) {
  const response = await handleRequest(
    new Request(`https://metagraph.sh${route}`),
    apiEnv(env),
    {},
  );
  assert.equal(response.status, 400, `${route}: expected invalid query`);
  assert.equal(
    response.headers.get("x-metagraph-error-code"),
    "invalid_query",
    `${route}: expected invalid_query code`,
  );
}

const etagSource = await handleRequest(
  new Request("https://metagraph.sh/api/v1/subnets/7"),
  apiEnv(env),
  {},
);
const cached = await handleRequest(
  new Request("https://metagraph.sh/api/v1/subnets/7", {
    headers: {
      "if-none-match": etagSource.headers.get("etag")!,
    },
  }),
  apiEnv(env),
  {},
);
assert.equal(cached.status, 304, "matching ETag should return 304");

const missing = await handleRequest(
  new Request("https://metagraph.sh/api/v1/subnets/9999"),
  apiEnv(env),
  {},
);
assert.equal(missing.status, 404, "missing subnet should return 404");
assert.equal(
  validateErrorEnvelope((await missing.json()) as Row).ok,
  false,
  "missing subnet should return error envelope",
);

const proxy = await handleRequest(
  new Request("https://metagraph.sh/rpc/v1/finney", { method: "POST" }),
  apiEnv(env),
  {},
);
assert.equal(proxy.status, 501, "RPC proxy should be disabled by default");

const blockedRpc = await handleRequest(
  new Request("https://metagraph.sh/rpc/v1/finney", {
    method: "POST",
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "author_submitExtrinsic",
      params: [],
    }),
  }),
  apiEnv({
    ...env,
    METAGRAPH_ENABLE_RPC_PROXY: "true",
  }),
  {},
);
assert.equal(
  blockedRpc.status,
  403,
  "unsafe RPC methods must be blocked when proxy flag is enabled",
);

// #358: surface verify-now endpoint. A valid-format but unknown surface_id 404s
// at lookup, before any outbound probe, so this exercises routing + the error
// envelope without a network call. The probe/mapping path is covered by
// tests/surface-verify.test.ts.
const verifyMissing = await handleRequest(
  new Request(
    "https://metagraph.sh/api/v1/surfaces/zzz-not-a-real-surface/verify",
  ),
  apiEnv(env),
  {},
);
assert.equal(
  verifyMissing.status,
  404,
  "verify on an unknown surface_id should 404 before probing",
);
assert.equal(
  verifyMissing.headers.get("x-metagraph-error-code"),
  "surface_not_found",
  "verify 404 should carry the surface_not_found error code",
);

const r2Fallback = await handleRequest(
  new Request("https://metagraph.sh/api/v1/changelog"),
  apiEnv({
    ASSETS: {
      async fetch() {
        return new Response("not found", { status: 404 });
      },
    },
    METAGRAPH_CONTROL: {
      async get(key: string) {
        assert.equal(key, "metagraph:latest");
        return { latest_prefix: "latest/" };
      },
    },
    METAGRAPH_ARCHIVE: {
      async get(key: string) {
        assert.equal(key, "latest/changelog.json");
        return {
          async json() {
            return {
              schema_version: 1,
              contract_version: CONTRACT_VERSION,
              generated_at: "1970-01-01T00:00:00.000Z",
              source: "generated-artifact-diff",
            };
          },
        };
      },
    },
  }),
  {},
);
assert.equal(
  r2Fallback.status,
  200,
  "Worker should fall back to R2 with KV latest pointer",
);

console.log(`Validated ${checks.length} Worker API route(s).`);

function validateWorkerResponse(route: string, body: Row): void {
  const url = new URL(`https://metagraph.sh${route}`);
  const routeContract = API_ROUTES.find((entry) =>
    compileRoutePattern(entry.path).test(url.pathname),
  );
  assert.ok(routeContract, `${route}: missing route contract`);

  const operation =
    openapi.paths?.[routeContract.path]?.[routeContract.method.toLowerCase()];
  const responseSchema =
    operation?.responses?.["200"]?.content?.["application/json"]?.schema;
  assert.ok(responseSchema, `${route}: missing OpenAPI 200 schema`);

  const validator = compileResponseValidator(responseSchema);
  assert.equal(
    validator(body),
    true,
    `${route}: Worker response must match generated OpenAPI schema: ${ajv.errorsText(
      validator.errors,
    )}`,
  );
}

function validateErrorEnvelope(body: Row): Row {
  const validator = compileResponseValidator({
    $ref: "#/components/schemas/ErrorEnvelope",
  });
  assert.equal(
    validator(body),
    true,
    `error envelope must match generated OpenAPI schema: ${ajv.errorsText(
      validator.errors,
    )}`,
  );
  return body;
}
