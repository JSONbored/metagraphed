import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { decodeLeU64 } from "../../src/network-parameters.ts";
import { TIMELINE_ENTRY_CAP } from "../../src/subnet-timeline.ts";
import {
  CHAIN_TURNOVER_LIMIT_DEFAULT,
  CHAIN_TURNOVER_LIMIT_MAX,
  SURFACE_HISTORY_LIMIT_MAX,
} from "../../src/route-limits.ts";

type Row = Record<string, unknown>;
type Surface = "graphql" | "mcp";

// A single missing response on a long serial walk gets one paced retry.
// Never retry a value disagreement, partial page or incomplete history.
export async function readWithRetry(
  label: string,
  read: () => Promise<Row | null>,
  wait: (ms: number) => Promise<unknown>,
): Promise<Row | null> {
  const first = await read();
  if (first) return first;
  process.stderr.write(`${label} did not answer. Retrying once in 60s.\n`);
  await wait(60_000);
  return read();
}

export async function catalogRead(
  label: string,
  read: () => Promise<Row | null>,
  wait: (ms: number) => Promise<unknown>,
): Promise<Row> {
  const result = await readWithRetry(label, read, wait);
  assert(result, `${label} declined twice`);
  return result;
}

const fields = [
  "slug",
  "name",
  "registered_at_block",
  "subnet_type",
  "status",
  "integration_readiness",
  "surface_count",
];

export function subnetPageQuery(cursor: string | null): string {
  const after = cursor === null ? "" : `, cursor: ${JSON.stringify(cursor)}`;
  return `{ subnets(limit: 100${after}) { total next_cursor items { netuid ${fields.join(" ")} } } }`;
}

export function surfaceHistoryQuery(netuid: number): string {
  return `{ subnet_surface_history(netuid: ${netuid}, limit: ${SURFACE_HISTORY_LIMIT_MAX}) {
    schema_version netuid limit change_count surface_count latest_change_at
    changes { surface_id action kind url name source_commit recorded_at }
  } }`;
}

// Each of these reused slots has recorded changes. Three empty arrays can
// agree after a failed store read. Require a real trail, including deletions
// when present, and keep the URLs out of error messages.
export function compareSurfaceHistory(
  netuid: number,
  rest: Row,
  graphql: Row,
  mcp: Row,
): number {
  const label = `SN${netuid} surface history`;
  const changes = rest.changes;
  assert(Array.isArray(changes) && changes.length > 0, `${label} empty`);
  assert(changes.length <= SURFACE_HISTORY_LIMIT_MAX, `${label} over limit`);
  assert.equal(rest.netuid, netuid, `${label} netuid`);
  assert.equal(rest.limit, SURFACE_HISTORY_LIMIT_MAX, `${label} limit`);
  assert.equal(rest.change_count, changes.length, `${label} count`);
  const latest = changes[0].recorded_at;
  assert.equal(rest.latest_change_at, latest, `${label} latest`);
  let previous = Infinity;
  for (const change of changes) {
    const time = Date.parse(change.recorded_at);
    assert(time <= previous, `${label} timestamp order`);
    previous = time;
  }
  assert(isDeepStrictEqual(graphql, rest), `${label} GraphQL mismatch`);
  assert(isDeepStrictEqual(mcp, rest), `${label} MCP mismatch`);
  return changes.length;
}

export function turnoverPageQuery(offset?: number): string {
  const args =
    offset === undefined
      ? ""
      : `(limit: ${CHAIN_TURNOVER_LIMIT_MAX}, offset: ${offset})`;
  const counts =
    "validators_start validators_end validators_entered validators_exited validator_retention stability_score";
  return `{ chain_turnover${args} {
    schema_version window start_date end_date covered_days requested_days window_truncated comparable subnet_count
    network { ${counts} }
    stability_distribution { count mean min p25 p50 p75 p90 max }
    subnets { netuid ${counts} }
  } }`;
}

// Check the default page against the full sorted result, including ties
// across a page boundary. An empty final page must retain the same rollup.
export async function compareTurnoverPages(
  defaults: Row[],
  read: (offset: number, limit: number) => Promise<Row[]>,
): Promise<number> {
  const [first, mcp, graphql] = defaults;
  assert(first && isDeepStrictEqual(first, mcp), "MCP default ranking");
  assert(isDeepStrictEqual(first, graphql), "GraphQL default ranking");
  const { subnets, ...summary } = first;
  const count = summary.subnet_count;
  assert(
    typeof count === "number" &&
      Number.isSafeInteger(count) &&
      count > 0 &&
      count <= 65_536,
    "Invalid subnet count",
  );
  const limit = CHAIN_TURNOVER_LIMIT_MAX;
  const seen = new Set<number>();
  const ranking: Row[] = [];
  let churn = Infinity;
  let netuid = -1;
  for (;;) {
    const offset = ranking.length;
    const [page, tool, field] = await read(offset, limit);
    assert(page && isDeepStrictEqual(page, tool), `MCP page at ${offset}`);
    assert(isDeepStrictEqual(page, field), `GraphQL page at ${offset}`);
    const { subnets: rows, ...rollup } = page;
    assert(isDeepStrictEqual(rollup, summary), `Rollup changed at ${offset}`);
    assert(Array.isArray(rows), "Missing turnover rows");
    assert.equal(rows.length, Math.min(limit, count - offset));
    if (!rows.length) break;
    for (const row of rows) {
      const id = row.netuid;
      const gross = row.validators_entered + row.validators_exited;
      assert(
        Number.isSafeInteger(id) && id >= 0 && id < 65_536 && !seen.has(id),
        "Invalid or repeated subnet",
      );
      assert(
        Number.isSafeInteger(gross) &&
          (gross < churn || (gross === churn && id > netuid)),
        "Unexpected turnover order",
      );
      seen.add(id);
      ranking.push(row);
      churn = gross;
      netuid = id;
    }
  }
  assert(
    isDeepStrictEqual(subnets, ranking.slice(0, CHAIN_TURNOVER_LIMIT_DEFAULT)),
    "Default ranking differs from the first rows",
  );
  return ranking.length;
}

export function catalogIndex(data: Row | null): Map<number, Row> {
  const index = new Map<number, Row>();
  const entries = data?.subnets;
  assert(Array.isArray(entries) && entries.length > 0, "Empty REST directory");
  for (const row of entries) {
    const id = row?.netuid;
    assert(Number.isSafeInteger(id) && id >= 0, "Invalid REST netuid");
    assert(!index.has(id), `Duplicate REST subnet SN${id}`);
    index.set(id, row);
  }
  return index;
}

// A stale directory can agree perfectly with every one of its mirrors.
// Check both membership and the registration that occupies each slot.
export function compareRegistrations(
  index: Map<number, Row>,
  active: readonly number[],
  registrations: ReadonlyMap<number, string>,
) {
  const expected = new Set(active);
  for (const id of expected) {
    const row = index.get(id);
    assert(row, `Missing active registration SN${id}`);
    const raw = registrations.get(id);
    const block = raw === undefined && id === 0 ? 0n : decodeLeU64(raw);
    assert(block !== null, `Invalid NetworkRegisteredAt SN${id}`);
    assert.equal(
      row.registered_at_block,
      Number(block),
      `Stale registration SN${id}`,
    );
  }
  for (const id of index.keys()) {
    assert(expected.has(id), `Unexpected directory registration SN${id}`);
  }
}

// GraphQL uses an opaque string, MCP a numeric offset. Walk each cursor to
// its own end. Every page must contribute at least one new, expected netuid.
export async function compareDirectory(
  index: Map<number, Row>,
  surface: Surface,
  read: (cursor: string | number | null) => Promise<Row | null>,
): Promise<number> {
  let cursor: string | number | null = null;
  let pages = 0;
  const seen = new Set<number>();
  const cursors = new Set<string | number>();
  for (;;) {
    const page = await read(cursor);
    assert(page, `${surface} directory declined on page ${pages + 1}`);
    assert.equal(page.total, index.size, `${surface} directory total`);
    const rows = surface === "mcp" ? page.subnets : page.items;
    assert(Array.isArray(rows) && rows.length, `${surface} empty page`);
    if (surface === "mcp") assert.equal(page.returned, rows.length);
    for (const row of rows) {
      const id = row?.netuid;
      const expected = index.get(id);
      assert(expected, `${surface} unexpected netuid ${id}`);
      assert(!seen.has(id), `${surface} duplicate SN${id}`);
      seen.add(id);
      for (const field of fields) {
        const key = surface === "mcp" && field === "name" ? "title" : field;
        assert.equal(row[key], expected[field], `${surface} SN${id} ${field}`);
      }
    }
    pages++;
    const next = page.next_cursor;
    if (next === null) break;
    if (surface === "mcp") {
      assert(typeof next === "number" && next === seen.size, "MCP offset");
    } else {
      assert(typeof next === "string" && next.length > 0, "GraphQL cursor");
    }
    assert(!cursors.has(next), `${surface} repeated cursor`);
    cursors.add(next);
    cursor = next;
  }
  assert.equal(seen.size, index.size, `${surface} incomplete directory`);
  return pages;
}

// Captures can advance between calls. Compare the ordered changes and the
// coverage claims, without including owners or identity contents in errors.
export function compareTimeline(
  id: number,
  rest: Row | null,
  graphql: Row | null,
  mcp: Row | null,
): number {
  assert(rest, `SN${id} timeline declined on REST`);
  assert(graphql, `SN${id} timeline declined on GraphQL`);
  assert(mcp, `SN${id} timeline declined on MCP`);
  for (const row of [rest, graphql, mcp]) {
    assert.equal(row.netuid, id, `SN${id} timeline netuid`);
    assert.equal(row.walked, true, `SN${id} walked`);
    assert.equal(row.complete_from, 0, `SN${id} complete_from`);
    assert.equal(row.exact_from, 0, `SN${id} exact_from`);
    const count = row.entry_count;
    assert(
      typeof count === "number" && Number.isSafeInteger(count),
      `SN${id} invalid entry count`,
    );
    assert(count >= 0 && Array.isArray(row.entries), `SN${id} entries`);
    const expected = Math.min(count, TIMELINE_ENTRY_CAP);
    assert.equal(row.entries.length, expected, `SN${id} timeline length`);
  }
  assert.equal(rest.entry_count, mcp.entry_count, `SN${id} event count`);
  assert(isDeepStrictEqual(rest.entries, mcp.entries), `SN${id} event payload`);
  assert.equal(rest.entry_count, graphql.entry_count, `SN${id} GraphQL count`);
  // GraphQL materializes the three optional event fields as null when an
  // observation has no matching event. All other fields compare verbatim.
  const selected = (rest.entries as Row[]).map((entry) => ({
    first_observed_block: null,
    event_method: null,
    event_index: null,
    ...entry,
  }));
  assert(
    isDeepStrictEqual(selected, graphql.entries),
    `SN${id} GraphQL event payload`,
  );
  return (rest.entries as unknown[]).length;
}
