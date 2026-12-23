// What changed across a watchlist: the classification of each source, false
// changes that must not appear, thresholds, pages, and one answer everywhere.
import assert from "node:assert/strict";
import { describe, test, vi } from "vitest";
import { WatchlistChangesArtifactSchema } from "../schemas-src/routes/watchlist-changes.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import type { WatchMove, WatchRange } from "../src/watch-change-store.ts";
import {
  movementChanges,
  readWatchChanges,
  registryChanges,
  watchlistChanges,
  WATCH_MOVE_CAP,
  WATCH_TAKE_CAP,
  WATCH_RUNNING,
  WATCH_WAITING,
  type WatchQuery,
} from "../src/watch-changes.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { handleRequest } from "../workers/api.ts";
import { at, NOW, timeline, watchEnv } from "./helpers/watch-changes.ts";
import type { Row } from "./row-type.ts";

const DAY = 86_400_000;

async function ask(env: unknown, query: Partial<WatchQuery> = {}) {
  const result = await watchlistChanges(env, { netuids: "7", ...query }, NOW);
  assert.ok(result.data, result.error?.message);
  WatchlistChangesArtifactSchema.parse(result.data);
  return result.data;
}
const source = (data: Awaited<ReturnType<typeof ask>>, name: string) =>
  data.sources.find((row) => row.source === name)!;

describe("registryChanges", () => {
  const kinds = (read = timeline()) =>
    registryChanges(7, read).map((change) => [
      change.block,
      change.kind,
      change.changes.map((row) =>
        `${row.field}:${row.before}>${row.after}`.replaceAll(
          "https://github.com/",
          "",
        ),
      ),
    ]);

  test("a reused netuid is one new registration, never an edit of the old", () => {
    assert.deepEqual(kinds(), [
      [100, "registered", ["owner_coldkey:null>A", "token_symbol:null>a"]],
      [100, "identity_changed", ["subnet_name:null>Old"]],
      [100, "repository_changed", ["github_repo:null>old/repo"]],
      [700, "deregistered", ["registered_at_block:100>null"]],
      [700, "reregistered", ["owner_coldkey:A>B", "token_symbol:null>b"]],
      // B's first identity: A's name and repository are not its "before".
      [
        710,
        "identity_changed",
        ["subnet_name:null>New", "github_repo:null>new/repo"],
      ],
      [800, "rebranded", ["subnet_name:New>Newer"]],
      [800, "repository_changed", ["github_repo:new/repo>newer/repo"]],
      [800, "identity_changed", ["discord:null>team"]],
      [850, "owner_changed", ["owner_coldkey:B>C"]],
      [850, "rebranded", ["token_symbol:b>c"]],
      [900, "repository_changed", ["github_repo:newer/repo>newest/repo"]],
    ]);
  });

  test("evidence says whether the block is exact, and ids survive confirmation", () => {
    const read = timeline();
    const last = () => registryChanges(7, read).at(-1)!;
    const seen = last();
    assert.equal(seen.evidence, "first_observed");
    assert.equal(seen.first_observed_block, 900);
    assert.match(seen.source_url, /\/blocks\/900$/);
    read.times[895] = at(895);
    read.confirmations = new Map([
      [
        "identity_changed:900",
        {
          block_number: 895,
          first_observed_block: 900,
          event_index: 4,
          event_method: "SubnetIdentitySet",
        },
      ],
    ]);
    const confirmed = last();
    assert.equal(confirmed.block, 895);
    assert.equal(confirmed.evidence, "exact");
    assert.equal(confirmed.first_observed_block, 900);
    assert.match(confirmed.source_url, /\/events\/895\/4$/);
    assert.equal(confirmed.id, seen.id);
    const [first] = registryChanges(7, read);
    assert.equal(first!.first_observed_block, null);
  });

  test("an identity removed with its subnet is not an edit", () => {
    const [first] = timeline().subnets;
    const removed = kinds(
      timeline({
        subnets: [first!],
        identities: [timeline().identities[0]!],
      }),
    );
    assert.deepEqual(removed.at(-1), [
      700,
      "deregistered",
      ["registered_at_block:100>null"],
    ]);
    // A clearing seen only after the next owner registered leaves its first
    // identity the first.
    const late = timeline();
    late.identities = [
      { ...late.identities[0]!, valid_to: 705 },
      late.identities[1]!,
    ];
    assert.deepEqual(
      kinds(late).filter(([block]) => (block as number) > 700),
      [
        [
          710,
          "identity_changed",
          ["subnet_name:null>New", "github_repo:null>new/repo"],
        ],
        [800, "rebranded", ["subnet_name:New>null"]],
        [800, "repository_changed", ["github_repo:new/repo>null"]],
        [850, "owner_changed", ["owner_coldkey:B>C"]],
        [850, "rebranded", ["token_symbol:b>c"]],
      ],
    );
  });
});

const move = (
  kind: WatchMove["kind"],
  event: number,
  rest: Partial<WatchMove> = {},
): WatchMove => ({
  block: 950,
  event,
  extrinsic: 2,
  ms: at(950),
  kind,
  netuid: 7,
  coldkey: "K",
  tao: 200,
  alpha: 1000,
  ...rest,
});

describe("movementChanges", () => {
  const moved = (rows: WatchMove[]) =>
    movementChanges(rows, () => 700).map((change) => [
      change.account,
      change.counterparty,
      change.amount_tao,
    ]);

  test("stake moved within a subnet is a movement only between two coldkeys", () => {
    assert.deepEqual(
      moved([move("StakeAdded", 5), move("StakeRemoved", 4)]),
      [],
    );
    assert.deepEqual(
      moved([move("StakeAdded", 5, { coldkey: "L" }), move("StakeRemoved", 4)]),
      [["K", "L", 200]],
    );
  });

  test("anything but the exact pair is two movements", () => {
    for (const rest of [
      { event: 6 },
      { block: 951, ms: at(951) },
      { extrinsic: 3 },
      { netuid: 8 },
      { tao: 201 },
      { alpha: 1001 },
    ])
      assert.deepEqual(
        moved([move("StakeRemoved", 4), move("StakeAdded", 5, rest)]),
        [
          ["K", null, -200],
          ["K", null, rest.tao ?? 200],
        ],
      );
    assert.deepEqual(moved([move("StakeRemoved", 4)]), [["K", null, -200]]);
  });
});

describe("watchlistChanges", () => {
  test("answers since yesterday from every source, newest first", async () => {
    const env = watchEnv({
      moves: async () => ({
        rows: [move("StakeAdded", 5), move("StakeRemoved", 9, { tao: 50 })],
        from: 0,
        through: NOW,
      }),
      takes: async () => ({
        rows: [
          {
            netuid: 7,
            hotkey: "V",
            block: 940,
            ms: at(940),
            before: 0.18,
            after: 0.09,
          },
          {
            netuid: 7,
            hotkey: "W",
            block: 939,
            ms: null,
            before: 0,
            after: 0.18,
          },
        ],
        through: NOW,
      }),
      flows: async () => ({
        rows: [{ netuid: 7, net_tao: -500, from_block: 720, to_block: 980 }],
        from: 0,
        through: NOW,
      }),
      pools: async () => [
        {
          netuid: 7,
          side: "from",
          block: 720,
          ms: NOW - DAY,
          liquidity_tao: 100,
          emission_tao: 0,
        },
        {
          netuid: 7,
          side: "to",
          block: 990,
          ms: NOW,
          liquidity_tao: 80,
          emission_tao: 0.5,
        },
      ],
    });
    const data = await ask(env);
    assert.ok(data.sources.every((row) => row.status === "measured"));
    assert.equal(data.since, new Date(NOW - DAY).toISOString());
    assert.deepEqual(
      data.entries
        .filter((entry) => entry.block > 900)
        .map((entry) => [entry.kind, entry.amount_tao, entry.change_pct]),
      [
        ["emission_changed", null, null],
        ["liquidity_changed", null, -20],
        ["net_flow", -500, null],
        ["holder_moved", 200, null],
        ["take_changed", null, null],
        ["take_changed", null, null],
      ],
    );
    assert.equal(data.entries.at(-1)!.block, 100);
    assert.equal(
      data.total,
      data.by_kind.reduce((sum, row) => sum + row.count, 0),
    );
    const liquidity = data.entries.find(
      (entry) => entry.kind === "liquidity_changed",
    )!;
    assert.equal(liquidity.registered_at_block, 700);
    assert.equal(liquidity.from_block, 720);
    assert.deepEqual(liquidity.changes, [
      { field: "liquidity_tao", before: "100", after: "80" },
    ]);
    // Thresholds and kinds narrow the same read.
    const strict = await ask(env, {
      min_flow_tao: 501,
      min_move_tao: 201,
      min_change_pct: 21,
      kinds: "net_flow,holder_moved,liquidity_changed,emission_changed",
    });
    assert.deepEqual(
      strict.entries.map((entry) => entry.kind),
      // From nothing there is no percentage to fall short of.
      ["emission_changed"],
    );
  });

  test("a measured change never spans two registrations", async () => {
    const flows = async () => ({
      rows: [{ netuid: 7, net_tao: 900, from_block: 690, to_block: 980 }],
      from: 0,
      through: NOW,
    });
    const pools = async () =>
      (["from", "to"] as const).map((side) => ({
        netuid: 7,
        side,
        block: side === "from" ? 690 : 990,
        ms: NOW,
        liquidity_tao: side === "from" ? 1 : 900,
        emission_tao: null,
      }));
    const data = await ask(watchEnv({ flows, pools }), {
      kinds: "net_flow,liquidity_changed",
    });
    assert.equal(data.total, 0);
    assert.equal(source(data, "stake_flows").status, "partial");
    assert.equal(source(data, "daily_pools").status, "partial");
    // Without the timelines no comparison is known to be fair.
    const blind = await ask(watchEnv({ flows, pools }, null));
    assert.equal(blind.total, 0);
    assert.equal(source(blind, "registry").status, "unavailable");
  });

  test("each source says what it could not cover", async () => {
    const early = NOW - 20 * 3_600_000;
    const data = await ask(
      watchEnv({
        moves: async () => ({ rows: [], from: early, through: NOW }),
        takes: async () => ({ rows: [], through: early }),
        flows: async () => ({ rows: [], from: early, through: NOW }),
        pools: async () => [],
      }),
      { netuids: "7,9" },
    );
    assert.match(source(data, "registry").note!, /No record of 9/);
    assert.match(source(data, "stake_events").note!, /^Read from/);
    assert.match(source(data, "validator_takes").note!, /^Read through/);
    assert.match(source(data, "stake_flows").note!, /^Read from/);
    assert.equal(source(data, "daily_pools").status, "unavailable");
    assert.notEqual(data.total, null);
    const many = await ask(
      watchEnv({
        moves: async () => ({
          // The cap falls between the two events of one transfer.
          rows: [
            ...Array.from({ length: WATCH_MOVE_CAP - 1 }, (_, i) =>
              move("StakeAdded", 1, { block: 999 - i, ms: at(999 - i) }),
            ),
            move("StakeAdded", 2, { block: 0, ms: at(0), coldkey: "L" }),
            move("StakeRemoved", 1, { block: 0, ms: at(0) }),
          ],
          from: 0,
          through: NOW,
        }),
        takes: async () => ({
          rows: Array.from({ length: WATCH_TAKE_CAP + 1 }, (_, i) => ({
            netuid: 7,
            hotkey: `H${i}`,
            block: 2000 - i,
            ms: null,
            before: 0.1,
            after: 0.2,
          })),
          through: NOW,
        }),
      }),
    );
    const count = (kind: string) =>
      many.by_kind.find((row) => row.kind === kind)!.count;
    assert.equal(
      source(many, "stake_events").note,
      `Only the newest movements, after ${new Date(at(0)).toISOString()}.`,
    );
    assert.equal(count("holder_moved"), WATCH_MOVE_CAP - 1);
    // The first change left out has no time yet, so none is claimed for it.
    assert.equal(
      source(many, "validator_takes").note,
      `Only the newest take changes, after ${many.until}.`,
    );
    assert.equal(count("take_changed"), WATCH_TAKE_CAP);
  });

  test("nothing read is unknown, never nothing changed", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const fail = async () => {
      throw new Error("offline");
    };
    const broken = watchEnv(
      { moves: fail, takes: fail, flows: fail, pools: fail },
      null,
    );
    for (const env of [{}, broken]) {
      const data = await ask(env);
      assert.equal(data.total, null);
      assert.deepEqual(data.entries, []);
      assert.ok(data.sources.every((row) => row.status === "unavailable"));
    }
    assert.equal(logged.mock.calls.length, 4);
    logged.mockRestore();
    const throwing = watchEnv();
    throwing.SUBNET_STATE_STORE.timelines = fail;
    assert.equal(source(await ask(throwing), "registry").status, "unavailable");
  });

  test("same-block pages resume without a repeat or a gap", async () => {
    const env = watchEnv({}, [
      [7, timeline()],
      [3, timeline()],
      [5, timeline({ times: { 100: at(100) } })],
    ]);
    const whole = await ask(env, { netuids: "7,3,5" });
    const paged = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof ask>> = await ask(env, {
        netuids: "7,3,5",
        until: whole.until,
        cursor,
        limit: 2,
      });
      assert.equal(page.total, whole.total);
      paged.push(...page.entries);
      cursor = page.next_cursor;
    } while (cursor);
    assert.deepEqual(paged, whole.entries);
    assert.equal(new Set(paged.map((entry) => entry.id)).size, paged.length);
    // Netuid 5's later changes have no time to place them by.
    assert.ok(
      paged.every((entry) => entry.netuid !== 5 || entry.block === 100),
    );
  });

  test("refuses what it cannot read", async () => {
    const refused = async (query: Partial<WatchQuery>) =>
      (await watchlistChanges({}, { netuids: "7", ...query }, NOW)).error
        ?.parameter;
    const list = Array.from({ length: 65 }, (_, i) => i).join(",");
    assert.equal(await refused({ netuids: list }), "netuids");
    assert.equal(await refused({ netuids: "70000" }), "netuids");
    assert.equal(await refused({ kinds: "net_flow,bogus" }), "kinds");
    assert.equal(await refused({ cursor: "no" }), "cursor");
    const now = new Date(NOW).toISOString();
    assert.equal(await refused({ since: now }), "since");
    assert.equal(
      await refused({ since: new Date(NOW - 8 * DAY).toISOString() }),
      "since",
    );
    assert.equal(await refused({ until: now }), undefined);
  });

  test("requests for one list share a read, and a queue bounds the rest", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const takes = vi.fn(async () => {
      await held;
      return { rows: [], through: NOW };
    });
    const env = watchEnv({ takes });
    const both = [ask(env, { netuids: "7,9" }), ask(env, { netuids: "9,7" })];
    const others = Array.from(
      { length: WATCH_RUNNING + WATCH_WAITING },
      (_, i) => ask(env, { netuids: String(20 + i) }),
    );
    release();
    const [first, second] = await Promise.all(both);
    assert.deepEqual(first!.sources, second!.sources);
    const refused = (await Promise.all(others)).filter(
      (data) => data.total === null,
    );
    assert.equal(refused.length, 1);
    assert.match(refused[0]!.sources[0]!.note!, /Try again/);
    assert.equal(takes.mock.calls.length, WATCH_RUNNING + WATCH_WAITING);
  });

  test("a second or a few TAO of difference makes no new read", async () => {
    const floors: number[] = [];
    const moves = async ({ minMoveTao }: WatchRange) => {
      floors.push(minMoveTao);
      return {
        rows: [move("StakeAdded", 5, { tao: 270 })],
        from: 0,
        through: NOW,
      };
    };
    const env = watchEnv({ moves });
    const counts = [];
    for (const [i, min_move_tao] of [200, 260, 280, 499].entries())
      counts.push(
        (
          await ask(env, {
            kinds: "holder_moved",
            since: new Date(NOW - DAY + i * 1_001).toISOString(),
            until: new Date(NOW - 60_000 + i * 1_001).toISOString(),
            min_move_tao,
          })
        ).total,
      );
    // Each is still held to the size it asked for.
    assert.deepEqual(counts, [1, 1, 0, 0]);
    assert.deepEqual(floors, [200]);
    await ask(env, { min_move_tao: 500 });
    await ask(env, { min_move_tao: 10 });
    assert.deepEqual(floors, [200, 500, 10]);
  });

  test("a part asked for alone leaves the other unread", async () => {
    const range = {
      netuids: [7],
      sinceMs: NOW - DAY,
      untilMs: NOW,
      minMoveTao: 1,
    };
    const status = async (only: "events" | "measured") =>
      (await readWatchChanges(watchEnv(), { ...range, only })).sources.map(
        (row) => row.status,
      );
    assert.deepEqual(await status("events"), [
      "measured",
      "measured",
      "measured",
      "unavailable",
      "unavailable",
    ]);
    assert.deepEqual(await status("measured"), [
      "measured",
      "unavailable",
      "unavailable",
      "measured",
      "measured",
    ]);
  });
});

describe("the three interfaces", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  const until = new Date(NOW).toISOString();

  test("REST, GraphQL and MCP list the same changes", async () => {
    const env = watchEnv();
    const get = (query: string, method = "GET") =>
      handleRequest(
        new Request(
          `https://api.metagraph.sh/api/v1/chain/watchlist-changes?${query}`,
          { method },
        ),
        env as unknown as Env,
        ctx,
      );
    const res = await get(`netuids=7&until=${until}`);
    assert.equal(res.status, 200);
    const rest = ((await res.json()) as Row).data as Row;
    assert.equal((rest.entries as Row[]).length, 12);
    assert.equal((await get(`netuids=7&until=${until}`, "HEAD")).status, 200);
    for (const bad of [
      "",
      "netuids=x",
      "netuids=7&kinds=bogus",
      "netuids=7&min_move_tao=1",
    ])
      assert.equal((await get(bad)).status, 400, bad);
    const limited = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/chain/watchlist-changes?netuids=7",
        { headers: { "cf-connecting-ip": "203.0.113.7" } },
      ),
      {
        ...env,
        DATA_RATE_LIMITER: { limit: async () => ({ success: false }) },
      } as unknown as Env,
      ctx,
    );
    assert.equal(limited.status, 429);

    const graph = async (args: string) => {
      const answer = await handleGraphQLRequest(
        new Request("https://api.metagraph.sh/api/v1/graphql", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            query: `{ watchlist_changes(${args}) {
              total sources { source status }
              entries { id kind changes { field before after } }
            } }`,
          }),
        }),
        env as unknown as Env,
      );
      return (await answer.json()) as Row;
    };
    const shared = await graph(`netuids: "7", until: "${until}"`);
    assert.equal(shared.errors, undefined);
    const listed = (shared.data as Row).watchlist_changes as Row;
    assert.equal(listed.total, rest.total);
    assert.deepEqual(
      (listed.entries as Row[]).map((entry) => entry.id),
      (rest.entries as Row[]).map((entry) => entry.id),
    );
    const bad = await graph('netuids: "7", kinds: "bogus"');
    assert.match(String((bad.errors as Row[])[0]!.message), /Kinds are/);

    const call = async (args: Row) => {
      const answer = await handleMcpRequest(
        new Request("https://api.metagraph.sh/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "get_watchlist_changes", arguments: args },
          }),
        }),
        { ...createLocalArtifactEnv(), ...env } as never,
        ctx as never,
      );
      return ((await answer.json()) as { result: Row }).result;
    };
    const tool = await call({ netuids: "7", until });
    assert.deepEqual(tool.structuredContent, rest);
    assert.equal((await call({ netuids: "7", since: "x" })).isError, true);
    assert.equal((await call({ netuids: "7", kinds: "bogus" })).isError, true);
  });
});
