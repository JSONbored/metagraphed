// Bounded production witnesses for the two archive readers. A changing
// finalized head is fine. A missing control or a different closed day is not.
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

type Row = Record<string, unknown>;
type Args = Record<string, number | string>;
type Triplet = [Row, Row, Row];
type Reader = (
  field: string,
  path: string,
  args: Args,
  selection: string,
) => Promise<Triplet>;

const evidence = [
  "netuid",
  "kind",
  "block_number",
  "observed_at",
  "registered_at_block",
  "block_exact",
  "first_observed_block",
  "event_method",
  "event_index",
  "owner_coldkey",
  "previous_owner_coldkey",
  "owner_hotkey",
  "previous_owner_hotkey",
  "token_symbol",
  "previous_token_symbol",
  "changes",
];

function project(row: Row, fields: string[]) {
  return Object.fromEntries(fields.map((key) => [key, row[key] ?? null]));
}

function entries(page: Row, key: string): Row[] {
  const values = page[key];
  assert(Array.isArray(values), `missing ${key}`);
  return values as Row[];
}

export function compareChange(
  pages: Triplet,
  id: number,
  height: number,
  kind: string,
  expectedTotal: number,
) {
  const label = `SN${id} ${kind} at ${height}`;
  const result = pages.map((page) => {
    assert.equal(page.complete_from, 0, label);
    assert.equal(page.total, expectedTotal, label);
    assert.equal(page.count, 1, label);
    const rows = entries(page, "entries");
    assert.equal(rows.length, 1, label);
    const entry = project(rows[0]!, evidence);
    assert.equal(entry.netuid, id, label);
    assert.equal(entry.block_exact, true, label);
    assert.equal(entry.block_number, height, label);
    assert.equal(entry.kind, kind, label);
    assert(Number.isFinite(Date.parse(String(entry.observed_at))), label);
    return { entry, cursor: page.next_cursor };
  });
  const [rest, graphql, mcp] = result;
  assert(isDeepStrictEqual(rest, graphql), `${label} GraphQL mismatch`);
  assert(isDeepStrictEqual(rest, mcp), `${label} MCP mismatch`);
  return rest!;
}

export function compareDays(pages: Triplet, days: number, metric: string) {
  const history = pages.map((page) => {
    assert.equal(page.window, `${days}d`);
    assert.equal(page.resolution, "utc_day");
    const rows = entries(page, "history");
    assert(rows.length > 1 && rows.length <= days, "unobserved market");
    assert.equal(page.point_count, rows.length);
    assert.equal(page.window_truncated, rows.length < days);
    assert.equal(page.captured_from, rows.at(-1)!.observed_at);
    assert.equal(page.captured_to, rows[0]!.observed_at);
    const newest = Date.parse(String(page.captured_to));
    let previousDay = Infinity;
    let previousBlock = Infinity;
    const day = (ms: number) => Math.floor(ms / 86_400_000);
    for (const row of rows) {
      const current = day(Date.parse(String(row.observed_at)));
      assert(current < previousDay, "repeated or disordered UTC date");
      assert(day(newest) - current < days, "outside requested window");
      assert(
        Number.isSafeInteger(row.block_number) &&
          Number(row.block_number) < previousBlock,
        "disordered market blocks",
      );
      previousDay = current;
      previousBlock = Number(row.block_number);
    }
    assert.equal(typeof rows[0]![metric], "string", "missing latest amount");
    return rows.map((row) =>
      project(row, ["block_number", "observed_at", metric]),
    );
  });
  // The partial UTC day can legitimately change between the three calls.
  const [rest, graphql, mcp] = history.map((rows) => rows.slice(1));
  assert(isDeepStrictEqual(rest, graphql), "GraphQL closed days differ");
  assert(isDeepStrictEqual(rest, mcp), "MCP closed days differ");
  return `${rest!.length} closed days, first sample ${pages[0].captured_from}`;
}

export async function verifyActivity(read: Reader) {
  const changes = (args: Args) =>
    read(
      "chain_subnet_changes",
      "/api/v1/chain/subnet-changes",
      { ...args, limit: 1 },
      `complete_from total count next_cursor entries {
        ${evidence.slice(0, -1).join(" ")} changes { field from to }
      }`,
    );
  const tied = {
    netuid: 7,
    since: "2026-11-23T08:51:36.000Z",
    until: "2026-11-23T08:51:36.000Z",
  };
  const first = compareChange(
    await changes(tied),
    7,
    9568319,
    "owner_changed",
    2,
  );
  assert(typeof first.cursor === "string" && first.cursor);
  const last = compareChange(
    await changes({ ...tied, cursor: first.cursor }),
    7,
    9568319,
    "registered",
    2,
  );
  assert.equal(last.cursor, null);
  console.log("Matched both SN7 changes at 9568319 across one-entry pages.");
  for (const [netuid, block, kind, method, index, seen] of [
    [92, 9722595, "owner_changed", "ColdkeySwapped", 344, 9722602],
    [136, 9718884, "identity_changed", "SubnetIdentitySet", 178, 9718896],
  ] as const) {
    const pages = await changes({
      netuid,
      kind,
      from_block: block,
      to_block: block,
    });
    const { entry, cursor } = compareChange(pages, netuid, block, kind, 1);
    assert.equal(cursor, null);
    assert.equal(entry.event_method, method);
    assert.equal(entry.event_index, index);
    assert.equal(entry.first_observed_block, seen);
    console.log(
      `Matched SN${netuid} ${method} at ${block} event ${index}, seen ${seen}.`,
    );
  }

  for (const days of [30, 90]) {
    const window = `${days}d`;
    for (const [field, path, metric] of [
      ["chain_economics", "/api/v1/chain/economics", "total_issuance"],
      ["subnet_pool", "/api/v1/subnets/7/pool", "tao_in"],
    ] as const) {
      const pages = await read(
        field,
        path,
        field === "subnet_pool" ? { netuid: 7, window } : { window },
        `window resolution point_count captured_from captured_to window_truncated
         history { observed_at block_number ${metric} }`,
      );
      const summary = compareDays(pages, days, metric);
      console.log(`Matched ${field} ${window} with ${summary}.`);
    }
  }
}
