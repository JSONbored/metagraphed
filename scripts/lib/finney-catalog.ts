import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { TIMELINE_ENTRY_CAP } from "../../src/subnet-timeline.ts";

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
  "subnet_type",
  "status",
  "integration_readiness",
  "surface_count",
];

export function subnetPageQuery(cursor: string | null): string {
  const after = cursor === null ? "" : `, cursor: ${JSON.stringify(cursor)}`;
  return `{ subnets(limit: 100${after}) { total next_cursor items { netuid ${fields.join(" ")} } } }`;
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
  mcp: Row | null,
): number {
  assert(rest && mcp, `SN${id} timeline declined on ${rest ? "MCP" : "REST"}`);
  for (const row of [rest, mcp]) {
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
  return (rest.entries as unknown[]).length;
}
