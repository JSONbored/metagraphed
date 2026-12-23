#!/usr/bin/env node
// A local, deterministic stand-in for api.metagraph.sh, replaying the same
// HAR fixtures the browser-level replay uses.
//
// WHY THIS EXISTS
//
// `page.routeFromHAR` intercepts requests the BROWSER makes. It cannot see a
// request the server makes, and this app makes plenty: router.tsx wires
// `setupRouterSsrQueryIntegration`, so a route's `useSuspenseQuery` runs
// during SSR and fetches before any HTML is streamed. Those fetches went
// straight to live production, which made the supposedly-deterministic sweep
// depend on the health of a real API. Caught in the act:
//
//   ✘ [ERROR] Error in renderToReadableStream: ApiError: The event history
//   for 5Gsb... could not be read right now ... status: 503,
//   code: 'account_summary_unavailable',
//   url: 'https://api.metagraph.sh/api/v1/accounts/5Gsb...'
//
// -- a genuine production tier failure, surfacing as an SSR error inside a
// test run that had nothing to do with it. The overflow sweep's own comment
// claimed "this app fetches everything client-side -- no SSR loaders,
// confirmed empirically"; that stopped being true.
//
// Pointing the build's VITE_METAGRAPH_API_BASE at this server closes the
// hole for BOTH sides at once: SSR and the browser hit the same recorded
// bytes, and the run no longer touches the network.
import { createServer } from "node:http";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildValidatorOperatorDirectory } from "../../../../src/validator-operator-directory.ts";
import { HAR_DIR, DATED_ENDPOINT_PATTERNS } from "./har-path.ts";
import { matchedCatalogFixture } from "./catalog-fixture.ts";
import { measured } from "./fixtures/account-performance.ts";
import { emissionRecipients } from "./fixtures/emission-recipients.ts";

const port = Number(process.argv[2] ?? 8081);
// `--record` fills gaps from live production and writes them to the
// supplement below. Needed because the HARs cannot contain SSR-only
// endpoints: they were captured through a browser, and a request the SERVER
// makes never passes through one. /api/v1/accounts/{ss58} is the worked
// example -- its eight sub-resources are all recorded, and the summary the
// page's SSR `useSuspenseQuery` actually blocks on is not.
const recording = process.argv.includes("--record");
const SUPPLEMENT = path.join(HAR_DIR, "ssr-supplement.json");
const OPENAPI_ARTIFACT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../public/metagraph/openapi.json",
);
const UPSTREAM = "https://api.metagraph.sh";

type Recorded = { status: number; contentType: string; body: Buffer };

// The validator detail record has an intentionally independent nominator
// movement read. It was added after the original detail HAR and has no
// browser-captured counterpart because its fixture route used to stop before
// secondary requests settled. Keep this narrowly scoped test record here
// instead of treating its deterministic 404 as a product error in the
// responsive matrix.
const VALIDATOR_NOMINATOR_FIXTURE_PATH =
  "/api/v1/validators/5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u/nominators";
const RATE_LIMITED_TEST_API_PATHS = new Set([
  "/api/v1/blocks/429429429",
  "/api/v1/blocks/429429429/chain-events",
  "/api/v1/extrinsics/429429429-0",
]);
const validatorNominatorsFixture: Recorded = {
  status: 200,
  contentType: "application/json",
  body: Buffer.from(
    JSON.stringify({
      ok: true,
      data: {
        nominators: [
          {
            coldkey: "5GsbTgfvgCH4xdqSkiPb7EaBBFLHjWH5vfEALhJaewSFpZX9",
            staked_tao: 214_000,
            unstaked_tao: 2_400,
            net_staked_tao: 211_600,
            gross_staked_tao: 216_400,
            event_count: 14,
            last_observed_at: "2026-08-22T10:00:00.000Z",
          },
          {
            coldkey: "5CUbyC1234567890abcdefghijklmnopqrstuvwxyzxi2XSG",
            staked_tao: 97_500,
            unstaked_tao: 0,
            net_staked_tao: 97_500,
            gross_staked_tao: 97_500,
            event_count: 6,
            last_observed_at: "2026-08-21T10:00:00.000Z",
          },
        ],
      },
      meta: { generated_at: "2026-08-22T10:00:00.000Z" },
    }),
  ),
};

/** pathname + search -> response, the precise match. */
const byUrl = new Map<string, Recorded>();
/** pathname -> response, for a query string that differs from the recording. */
const byPath = new Map<string, Recorded>();
/** Endpoints whose PATH carries a volatile segment (a date); matched by regex. */
const byPattern: { pattern: RegExp; recorded: Recorded }[] = [];

// Exercise the independent Lending observation, including a one-rao
// allocation and one missing clock, on the account route in the sweep.
const locksAccount = "5GsbTgfvgCH4xdqSkiPb7EaBBFLHjWH5vfEALhJaewSFpZX9";
const locksHotkey = "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u";
const lendingPositions = {
  block_number: 9768079,
  shorts: [
    {
      netuid: 7,
      opened_at_block: 9767541,
      charge_by_block: 9768300,
      lifted_tao_rao: "2000000000",
      collateral_tao_rao: "9007199254740992",
      proceeds_tao_rao: "850000000",
      owed_alpha_rao: "1200000001",
      funding: "lift",
      interest_base_tao_rao: null,
    },
    {
      netuid: 8,
      opened_at_block: 9767600,
      charge_by_block: 9768450,
      lifted_tao_rao: "0",
      collateral_tao_rao: "1700000000",
      proceeds_tao_rao: "320000000",
      owed_alpha_rao: "700000000",
      funding: "mint",
      interest_base_tao_rao: "0",
    },
  ],
  longs: [
    {
      netuid: 19,
      hotkey: locksHotkey,
      opened_at_block: 9767901,
      charge_by_block: 9768500,
      lifted_tao_rao: "8000000000",
      collateral_alpha_rao: "16100000001",
      lifted_alpha_rao: "990000000",
    },
  ],
  buy_longs: [
    {
      netuid: 21,
      hotkey: locksHotkey,
      opened_at_block: 9768030,
      charge_by_block: 9768650,
      lifted_tao_rao: "230000000",
      collateral_alpha_rao: "9007199254740993",
      lifted_alpha_rao: "1600000000",
    },
  ],
} as const;
function rated(
  row: (typeof lendingPositions.longs)[number] | (typeof lendingPositions.buy_longs)[number],
) {
  return {
    ...row,
    rate_bps: 1800,
    subnet_rate_bps: null,
    ends_from_block: 12404911,
    ends_by_block: 12411599,
    sale_value_tao_rao: "5913693664",
  };
}
// The same positions with the rates the runtime gives them.
const accountLendingFixture: Recorded = {
  status: 200,
  contentType: "application/json",
  body: Buffer.from(
    JSON.stringify({
      ok: true,
      data: {
        schema_version: 1,
        ss58: locksAccount,
        block_number: 9768080,
        block_hash: `0x${"a".repeat(64)}`,
        queried_at: "2026-08-22T10:00:12.000Z",
        shorts: lendingPositions.shorts.map((row, index) => ({
          ...row,
          rate_bps: 7960 + index * 12040,
          subnet_rate_bps: 7960,
          ends_from_block: 12379174,
          ends_by_block: 12385799,
          debt_value_tao_rao: "813429193",
          interest_due_tao_rao: "0",
        })),
        longs: lendingPositions.longs.map(rated),
        buy_longs: lendingPositions.buy_longs.map(rated),
      },
    }),
  ),
};
const accountLocksFixture: Recorded = {
  status: 200,
  contentType: "application/json",
  body: Buffer.from(
    JSON.stringify({
      ok: true,
      data: {
        schema_version: 1,
        ss58: locksAccount,
        captured_at: "2026-08-22T10:00:00.000Z",
        lock_count: 0,
        locks: [],
        lending_positions: lendingPositions,
        lending: {
          block_number: 9768079,
          short_root_collateral: [
            { netuid: 7, hotkey: locksHotkey, locked_rao: "9007199254740992" },
            { netuid: 8, hotkey: locksHotkey, locked_rao: "1" },
          ],
          root_stake_locked_totals: [{ hotkey: locksHotkey, locked_rao: "9007199254740993" }],
          flow_clocks: [
            {
              netuid: 7,
              short_opened_u64f64_bits: "27670116110564327424",
              long_opened_u64f64_bits: null,
            },
            {
              netuid: 8,
              short_opened_u64f64_bits: "0",
              long_opened_u64f64_bits: "18446744073709551617",
            },
          ],
        },
      },
    }),
  ),
};

function decode(entry: {
  response: { status: number; content?: Record<string, unknown> };
}): Recorded {
  const content = (entry.response.content ?? {}) as {
    encoding?: string;
    text?: string;
    mimeType?: string;
  };
  return {
    status: entry.response.status,
    contentType: content.mimeType || "application/json",
    body:
      content.encoding === "base64"
        ? Buffer.from(content.text ?? "", "base64")
        : Buffer.from(content.text ?? "", "utf8"),
  };
}

/**
 * A recorded response this server can actually replay.
 *
 * Playwright writes `status: -1` for a request that never completed -- an
 * abort, a navigation that cancelled it, a connection dropped mid-flight. 28
 * such entries sit across 8 committed fixtures, and they are not responses:
 * there is nothing to replay.
 *
 * Skipping them is not tidiness. `res.writeHead(-1)` throws
 * ERR_HTTP_INVALID_STATUS_CODE, which is UNCAUGHT here and kills the process --
 * so the first aborted entry a sweep happened to request took the whole stub
 * down, and every SSR fetch after it failed with "Network connection lost".
 * That is what the run looked like from the outside: 68 of 92 overflow tests
 * failing on "rendered an error state", which reads exactly like an unreliable
 * loopback and is why this approach was abandoned once already.
 */
function replayable(entry: { response: { status: number } }): boolean {
  const status = entry.response?.status;
  return Number.isInteger(status) && status >= 100 && status <= 599;
}

let entryCount = 0;
let skipped = 0;
for (const file of readdirSync(HAR_DIR).filter((f) => f.endsWith(".har"))) {
  const har = JSON.parse(readFileSync(path.join(HAR_DIR, file), "utf8"));
  for (const entry of har.log.entries) {
    if (!replayable(entry)) {
      skipped += 1;
      continue;
    }
    const url = new URL(entry.request.url);
    const recorded = decode(entry);
    entryCount += 1;
    // First recording of a URL wins. Fixtures overlap heavily (every route
    // pulls /api/v1/icon, /coverage, /health), and picking one consistently
    // beats letting readdir order decide which route's copy a given run gets.
    const withQuery = url.pathname + url.search;
    if (!byUrl.has(withQuery)) byUrl.set(withQuery, recorded);
    if (!byPath.has(url.pathname)) byPath.set(url.pathname, recorded);
    for (const pattern of DATED_ENDPOINT_PATTERNS) {
      if (pattern.test(entry.request.url) && !byPattern.some((p) => p.pattern === pattern)) {
        byPattern.push({ pattern, recorded });
      }
    }
  }
}

// The generated API-reference page slices the OpenAPI document during SSR.
// No browser request exists to capture in a HAR, and duplicating the 3.5 MB
// generated document as base64 in ssr-supplement.json would make the fixture
// larger and easier to let drift. Replay the same committed artifact the docs
// build consumes instead, keeping this route hermetic without a second copy.
if (!existsSync(OPENAPI_ARTIFACT)) {
  throw new Error(`[api-stub] committed OpenAPI artifact is missing: ${OPENAPI_ARTIFACT}`);
}
const openapiRecorded: Recorded = {
  status: 200,
  contentType: "application/json",
  body: readFileSync(OPENAPI_ARTIFACT),
};
entryCount += 1;
byUrl.set("/metagraph/openapi.json", openapiRecorded);
byPath.set("/metagraph/openapi.json", openapiRecorded);

// The SSR-only supplement, recorded by `--record` and committed alongside
// the HARs. Loaded last so a real HAR always wins.
type Supplement = Record<string, { status: number; contentType: string; bodyBase64: string }>;
const supplement: Supplement = existsSync(SUPPLEMENT)
  ? (JSON.parse(readFileSync(SUPPLEMENT, "utf8")) as Supplement)
  : {};
for (const [key, value] of Object.entries(supplement)) {
  entryCount += 1;
  const recorded = {
    status: value.status,
    contentType: value.contentType,
    body: Buffer.from(value.bodyBase64, "base64"),
  };
  if (!byUrl.has(key)) byUrl.set(key, recorded);
  // Also index by bare pathname. Recording captures the exact query a route
  // happened to send; the app varies them (sort, limit, window), and without
  // this a recorded endpoint still 404s the moment a parameter differs.
  // /api/v1/validators did exactly that -- recorded, and still missing at
  // test time, which left /validators with no table at all.
  const pathname = key.split("?")[0]!;
  if (!byPath.has(pathname)) byPath.set(pathname, recorded);
}

// The compact operator route is a projection of the same complete validator
// snapshot already committed below. It cannot be recorded from production
// until the API change deploys, but replaying a 404 makes every responsive
// /validators check test an error screen instead of the page. Derive the
// fixture with the production builder so the test does not carry a second,
// hand-maintained grouping rule or another 1.2 MB validator snapshot.
const VALIDATOR_OPERATORS_PATH = "/api/v1/validators/operators";
const RICH_VALIDATORS_FIXTURE = "/api/v1/validators?sort=total_stake&limit=2000";
if (!byPath.has(VALIDATOR_OPERATORS_PATH)) {
  const rich = byUrl.get(RICH_VALIDATORS_FIXTURE);
  if (!rich) {
    throw new Error(
      `[api-stub] ${VALIDATOR_OPERATORS_PATH} needs the committed ${RICH_VALIDATORS_FIXTURE} fixture`,
    );
  }
  const payload = JSON.parse(rich.body.toString("utf8")) as {
    data?: Record<string, unknown>;
    [key: string]: unknown;
  };
  const recorded: Recorded = {
    status: 200,
    contentType: "application/json",
    body: Buffer.from(
      JSON.stringify({
        ...payload,
        data: buildValidatorOperatorDirectory(payload.data),
      }),
    ),
  };
  entryCount += 1;
  byUrl.set(VALIDATOR_OPERATORS_PATH, recorded);
  byPath.set(VALIDATOR_OPERATORS_PATH, recorded);
}

// The compact account directory is derived from the same committed account
// fixtures until the new endpoint is deployed and can be recorded directly.
// This keeps the responsive sweep on the real page instead of replaying a 404.
const ACCOUNT_DIRECTORY_PATH = "/api/v1/accounts/directory";
const STAKE_ACCOUNTS_FIXTURE = "/api/v1/accounts?sort=total_stake&limit=20";
const EMISSION_ACCOUNTS_FIXTURE = "/api/v1/accounts?sort=total_emission&limit=10";
if (!byPath.has(ACCOUNT_DIRECTORY_PATH)) {
  const stake = byUrl.get(STAKE_ACCOUNTS_FIXTURE);
  const emission = byUrl.get(EMISSION_ACCOUNTS_FIXTURE) ?? stake;
  if (!stake || !emission) {
    throw new Error(`[api-stub] ${ACCOUNT_DIRECTORY_PATH} needs the committed account fixtures`);
  }
  const stakePayload = JSON.parse(stake.body.toString("utf8")) as {
    data?: { accounts?: Array<Record<string, unknown>>; [key: string]: unknown };
    [key: string]: unknown;
  };
  const emissionPayload = JSON.parse(emission.body.toString("utf8")) as {
    data?: { accounts?: Array<Record<string, unknown>> };
  };
  const stakeAccounts = stakePayload.data?.accounts ?? [];
  const emissionAccounts = emissionPayload.data?.accounts ?? [];
  const compact = (account: Record<string, unknown>) => ({
    hotkey: account.hotkey,
    coldkey: account.coldkey ?? null,
    subnet_count: account.subnet_count ?? 0,
    uid_count: account.uid_count ?? 0,
    total_stake_tao: account.total_stake_tao ?? 0,
    total_emission_tao: account.total_emission_tao ?? 0,
    stake_dominance: account.stake_dominance ?? null,
  });
  const recorded: Recorded = {
    status: 200,
    contentType: "application/json",
    body: Buffer.from(
      JSON.stringify({
        ...stakePayload,
        data: {
          schema_version: 1,
          captured_at: stakePayload.data?.captured_at ?? null,
          block_number: stakePayload.data?.block_number ?? null,
          account_count: stakePayload.data?.account_count ?? stakeAccounts.length,
          limit: 20,
          priced_registered_stake_tao: stakeAccounts.reduce(
            (sum, account) => sum + Number(account.total_stake_tao ?? 0),
            0,
          ),
          rankings: {
            stake: stakeAccounts.map(compact),
            emission: emissionAccounts.map(compact),
            // No committed reach-ranked fixture exists. A stake-selected
            // slice cannot establish the independent reach ranking.
            reach: [],
          },
        },
      }),
    ),
  };
  entryCount += 1;
  byUrl.set(ACCOUNT_DIRECTORY_PATH, recorded);
  byPath.set(ACCOUNT_DIRECTORY_PATH, recorded);
}

// The committed HAR predates the block-economics contract. SSR requests never
// pass through Playwright's page.route interception, so decorate the recorded
// block responses here until a post-deployment fixture refresh captures these
// fields directly. Keep the values deterministic and visibly non-zero so the
// responsive detail test proves the ledger rather than an unavailable state.
function withBlockEconomicsFixture(recorded: Recorded): Recorded {
  try {
    const payload = JSON.parse(recorded.body.toString("utf8")) as {
      data?: {
        block?: Record<string, unknown>;
        blocks?: Array<Record<string, unknown>>;
      };
    };
    const decorate = (block: Record<string, unknown>) => ({
      ...block,
      decode_status: "complete",
      native_transfer_tao: 1.25,
      stake_flow_tao: 2.5,
      economic_activity_tao: 3.75,
      fee_tao: 0.001,
      tip_tao: 0,
      issuance_tao: 1,
      subnet_ids: [7, 19],
      economic_activity_usd: 900,
      usd_per_tao: 240,
      tao_usd_block: 8_948_000,
      tao_usd_observed_at: "2026-08-29T05:00:00.000Z",
      tao_usd_basis: "wrapped_onchain_median",
    });
    if (payload.data?.block) payload.data.block = decorate(payload.data.block);
    if (Array.isArray(payload.data?.blocks)) {
      payload.data.blocks = payload.data.blocks.map(decorate);
    }
    return { ...recorded, body: Buffer.from(JSON.stringify(payload)) };
  } catch {
    return recorded;
  }
}

const BLOCK_DETAIL_PATH = /^\/api\/v1\/blocks\/(?:\d+|0x[0-9a-f]+)$/i;
for (const [key, recorded] of byUrl) {
  const pathname = key.split("?")[0]!;
  if (pathname === "/api/v1/blocks" || BLOCK_DETAIL_PATH.test(pathname)) {
    byUrl.set(key, withBlockEconomicsFixture(recorded));
  }
}
for (const [key, recorded] of byPath) {
  if (key === "/api/v1/blocks" || BLOCK_DETAIL_PATH.test(key)) {
    byPath.set(key, withBlockEconomicsFixture(recorded));
  }
}

/**
 * A hit, and whether it answered the exact URL asked for.
 *
 * The distinction only matters while recording, but it has to be made here:
 * the path/pattern fallbacks below are indistinguishable from a real hit once
 * they return, which is precisely how a wrong-shaped fixture hides.
 */
type Match = { recorded: Recorded; exact: boolean };

function recordedBlockCount(recorded: Recorded): number {
  try {
    const payload = JSON.parse(recorded.body.toString("utf8")) as {
      data?: { blocks?: unknown };
    };
    return Array.isArray(payload.data?.blocks) ? payload.data.blocks.length : 0;
  } catch {
    return 0;
  }
}

/**
 * Return the richest recorded blocks feed for a non-exact bounded request.
 *
 * The app asks for a deliberate display window (the homepage asks for 12),
 * while HAR capture often only contains a one-row poll and a larger directory
 * response. Serving the one-row path fallback makes the visual fixture lie:
 * it appears that the application only has one block to render. The product
 * component owns the final windowing, so a larger recorded payload is the
 * faithful deterministic fallback until this exact query is captured.
 */
function recordedBlocksWindow(url: URL): Recorded | null {
  if (url.pathname !== "/api/v1/blocks") return null;

  const requestedLimit = Number(url.searchParams.get("limit"));
  if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) return null;

  const candidates = [...byUrl.entries()]
    .filter(([key]) => new URL(key, "http://fixture.local").pathname === url.pathname)
    .map(([, recorded]) => ({ recorded, count: recordedBlockCount(recorded) }))
    .filter(({ count }) => count > 0)
    .sort((left, right) => right.count - left.count);

  return (
    candidates.find(({ count }) => count >= requestedLimit)?.recorded ??
    candidates[0]?.recorded ??
    null
  );
}

function lookup(rawUrl: string): Match | null {
  const url = new URL(rawUrl, `http://127.0.0.1:${port}`);
  const exact = byUrl.get(url.pathname + url.search);
  if (exact) return { recorded: exact, exact: true };
  const blocksWindow = recordedBlocksWindow(url);
  if (blocksWindow) return { recorded: blocksWindow, exact: false };
  const fallback =
    byPath.get(url.pathname) ??
    byPattern.find((p) => p.pattern.test(url.pathname))?.recorded ??
    null;
  return fallback ? { recorded: fallback, exact: false } : null;
}

// Guarded reads use a declared finite fixture catalog, rather than an old
// offset page masquerading as a checked generation. Its rows are the complete
// TEST dataset; original production totals describe a different recorded world
// and must not be attached to these rows. Prefer a matching provider recording
// and the richest available rowset for that scope. Legacy replay is unchanged.
const catalogPayloads = new Map<Recorded, Record<string, unknown>>();
function checkedCatalogRecord(url: URL): Recorded | null {
  if (!url.searchParams.has("page_snapshot")) return null;
  const collection =
    url.pathname === "/api/v1/endpoints"
      ? "endpoints"
      : url.pathname === "/api/v1/surfaces"
        ? "surfaces"
        : null;
  if (!collection) return null;
  const provider = url.searchParams.get("provider");
  const candidates = [...byUrl.entries()]
    .flatMap(([key, recorded]) => {
      const recordedUrl = new URL(key, "http://fixture.local");
      if (recordedUrl.pathname !== url.pathname || recorded.status !== 200) return [];
      const recordedProvider = recordedUrl.searchParams.get("provider");
      if (recordedProvider && recordedProvider !== provider) return [];
      let payload = catalogPayloads.get(recorded);
      if (!payload) {
        payload = JSON.parse(recorded.body.toString("utf8")) as Record<string, unknown>;
        catalogPayloads.set(recorded, payload);
      }
      const rows = (payload.data as Record<string, unknown> | undefined)?.[collection];
      if (!Array.isArray(rows)) return [];
      return [
        {
          recorded,
          payload,
          rows: rows as Record<string, unknown>[],
          exactScope: recordedProvider === provider,
        },
      ];
    })
    .sort((a, b) => Number(b.exactScope) - Number(a.exactScope) || b.rows.length - a.rows.length);
  const candidate = candidates[0];
  if (!candidate) return null;
  const q = (url.searchParams.get("q") ?? "").toLowerCase().trim();
  const rows = candidate.rows.filter(
    (row) =>
      ["provider", "kind", "status", "netuid"].every(
        (key) => !url.searchParams.has(key) || String(row[key]) === url.searchParams.get(key),
      ) &&
      (url.searchParams.get("known_status") !== "true" ||
        ["ok", "degraded", "failed"].includes(String(row.status))) &&
      (!q || q.split(/\s+/).every((term) => JSON.stringify(row).toLowerCase().includes(term))),
  );
  const response = matchedCatalogFixture(url, collection, rows, candidate.payload);
  return {
    status: response.status,
    contentType: response.contentType,
    body: Buffer.from(response.body),
  };
}

// Misses are reported once each. A route that starts requesting an endpoint
// no fixture covers should be loud about it -- that is the signal to
// re-record, and the alternative (silently serving a 404 the app renders as
// an empty state) is how a stale fixture hides for weeks.
const reportedMisses = new Set<string>();

/**
 * Fetches a missing endpoint from live production and persists it, so the
 * next run is hermetic. Only 2xx is stored: baking in a transient 503 would
 * enshrine exactly the failure this whole layer exists to keep out of test
 * runs (and that endpoint really was 503ing when this was written).
 */
async function record(pathAndQuery: string): Promise<Recorded | null> {
  try {
    const upstream = await fetch(UPSTREAM + pathAndQuery);
    const body = Buffer.from(await upstream.arrayBuffer());
    const contentType = upstream.headers.get("content-type") ?? "application/json";
    if (!upstream.ok) {
      console.error(
        `[api-stub] REFUSING to record ${pathAndQuery}: upstream returned ${upstream.status}. ` +
          `Re-run --record when it is healthy; a recorded error is worse than a gap.`,
      );
      return null;
    }
    supplement[pathAndQuery] = {
      status: upstream.status,
      contentType,
      bodyBase64: body.toString("base64"),
    };
    writeFileSync(SUPPLEMENT, `${JSON.stringify(supplement, null, 2)}\n`);
    const recorded = { status: upstream.status, contentType, body };
    byUrl.set(pathAndQuery, recorded);
    console.log(`[api-stub] recorded ${pathAndQuery} (${body.length} bytes)`);
    return recorded;
  } catch (error) {
    console.error(`[api-stub] failed to record ${pathAndQuery}: ${String(error)}`);
    return null;
  }
}

const server = createServer((req, res) => {
  const origin = req.headers.origin ?? "*";
  const cors = {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "*",
    vary: "Origin",
  };
  if (req.method === "OPTIONS") {
    res.writeHead(204, cors);
    res.end();
    return;
  }

  const serve = (recorded: Recorded) => {
    res.writeHead(recorded.status, { ...cors, "content-type": recorded.contentType });
    res.end(recorded.body);
  };

  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  if (!recording && RATE_LIMITED_TEST_API_PATHS.has(url.pathname)) {
    res.writeHead(429, { ...cors, "content-type": "application/json", "retry-after": "60" });
    res.end(
      JSON.stringify({
        ok: false,
        error: { code: "data_rate_limited", message: "Rate-limited test response" },
      }),
    );
    return;
  }
  if (url.pathname === VALIDATOR_NOMINATOR_FIXTURE_PATH) {
    serve(validatorNominatorsFixture);
    return;
  }
  if (!recording && url.pathname === `/api/v1/accounts/${locksAccount}/locks`) {
    serve(accountLocksFixture);
    return;
  }
  if (!recording && url.pathname === `/api/v1/accounts/${measured.ss58}/performance`) {
    serve({
      status: 200,
      contentType: "application/json",
      body: Buffer.from(JSON.stringify({ ok: true, data: measured })),
    });
    return;
  }
  const recipientsOf = /^\/api\/v1\/subnets\/(\d+)\/emission-recipients$/.exec(url.pathname);
  if (!recording && recipientsOf) {
    serve({
      status: 200,
      contentType: "application/json",
      body: Buffer.from(
        JSON.stringify({ ok: true, data: emissionRecipients(Number(recipientsOf[1])) }),
      ),
    });
    return;
  }
  if (!recording && url.pathname === `/api/v1/accounts/${locksAccount}/lending`) {
    serve(accountLendingFixture);
    return;
  }

  const checked = !recording ? checkedCatalogRecord(url) : null;
  if (checked) {
    serve(checked);
    return;
  }

  const hit = lookup(req.url ?? "/");
  // While recording, only an EXACT hit is a hit. The path fallback answers
  // `?limit=50` with whatever `?limit=1` returned, so a recording run saw no
  // gap and could never fill one -- /chain/blocks got a 1-row table, which
  // renders but cannot scroll, and the sticky-header spec correctly refused
  // to measure it. A fallback that suppresses its own repair is worse than a
  // miss, because the miss at least prints.
  if (hit && (hit.exact || !recording)) {
    serve(hit.recorded);
    return;
  }

  const pathAndQuery = url.pathname + url.search;
  if (recording) {
    void record(pathAndQuery).then((recorded) => {
      // Upstream refused (non-2xx, or unreachable). An approximate answer
      // beats a 404 here -- it is what replay would have served anyway -- so
      // the run continues and `record` has already said why it declined.
      if (recorded ?? hit) return serve(recorded ?? hit!.recorded);
      res.writeHead(404, { ...cors, "content-type": "application/json" });
      res.end(JSON.stringify({ error: "record_failed", path: url.pathname }));
    });
    return;
  }

  if (!reportedMisses.has(url.pathname)) {
    reportedMisses.add(url.pathname);
    console.error(
      `[api-stub] MISS ${url.pathname} -- no fixture covers it. Re-record with ` +
        `\`node tests/e2e/api-stub.ts ${port} --record\` and replay the routes.`,
    );
  }
  res.writeHead(404, { ...cors, "content-type": "application/json" });
  res.end(JSON.stringify({ error: "no_fixture", path: url.pathname }));
});

// Node closes an idle keep-alive socket after 5s by default. workerd pools
// connections and will happily reuse one at the moment Node is retiring it,
// and the loser of that race is the request: it surfaces inside the app as
// `ApiError: Network connection lost` with status 0. Sequential traffic never
// shows it -- a `curl` pass over every route produced zero -- but a run with
// two Playwright workers produced 222, which read as the API being broken
// when it was purely a socket-lifetime race.
//
// Keep sockets open far longer than any single run needs, and keep
// headersTimeout above keepAliveTimeout so Node never times out a socket it
// is still willing to keep.
server.keepAliveTimeout = 120_000;
server.headersTimeout = 125_000;
server.maxRequestsPerSocket = 0; // unlimited
server.on("clientError", (_error, socket) => {
  if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
});

server.listen(port, "127.0.0.1", () => {
  console.log(
    `[api-stub] replaying ${entryCount} recorded responses ` +
      `(${byUrl.size} urls, ${byPath.size} paths) on http://127.0.0.1:${port}` +
      (skipped ? ` -- ${skipped} unreplayable entr${skipped === 1 ? "y" : "ies"} skipped` : ""),
  );
});
