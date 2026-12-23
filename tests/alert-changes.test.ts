// Which changes each subnet_change alert is owed: resuming, repeats, retries,
// lost time, and one trigger never moving another. Nothing here sends.
import assert from "node:assert/strict";
import { afterEach, describe, test, vi } from "vitest";
import { subnetChangePayload } from "../src/alert-change-payload.ts";
import {
  ALERT_CHANGE_DAY_DELAY_MS,
  ALERT_CHANGE_LIST_MAX,
  ALERT_CHANGE_MAX_ATTEMPTS,
  ALERT_CHANGE_OWN_READS,
  dueSubnetChanges,
  settleSubnetChanges,
} from "../src/alert-changes.ts";
import type { AlertTriggerRow } from "../src/alert-state-pg.ts";
import type { SubnetChangeCondition } from "../src/alert-triggers.ts";
import type { AppKv } from "../src/app-kv-types.ts";
import type { WatchMove, WatchRange } from "../src/watch-change-store.ts";
import { WATCH_MOVE_CAP } from "../src/watch-changes.ts";
import { at, NOW, timeline, watchEnv } from "./helpers/watch-changes.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function memoryKv() {
  const data = new Map<string, string>();
  const kv = {
    get: async (key: string) => JSON.parse(data.get(key) ?? "null") as unknown,
    put: async (key: string, value: string) => void data.set(key, value),
  } as unknown as AppKv;
  return { data, kv };
}

const trigger = (
  id: number,
  condition: Partial<SubnetChangeCondition> = {},
  created = at(750),
) =>
  ({
    id,
    created_at: created,
    condition: { metric: "subnet_change", netuids: [7], ...condition },
  }) as unknown as AlertTriggerRow;

const move = (block: number, event = 1): WatchMove => ({
  block,
  event,
  extrinsic: 1,
  ms: at(block),
  kind: "StakeAdded",
  netuid: 7,
  coldkey: "K",
  tao: 500,
  alpha: 1,
});
const moving = (rows: () => WatchMove[]) => ({
  moves: async () => ({ rows: rows(), from: 0, through: NOW }),
});

/** The movements a range asks for, as the event index answers it. */
const indexed = (rows: readonly WatchMove[]) => {
  const asked: WatchRange[] = [];
  return {
    asked,
    moves: async (range: WatchRange, limit: number) => {
      asked.push(range);
      return {
        rows: rows
          .filter(
            (row) =>
              range.netuids.includes(row.netuid) &&
              row.tao >= range.minMoveTao &&
              row.ms >= range.sinceMs &&
              row.ms <= range.untilMs,
          )
          .slice(0, limit),
        from: 0,
        through: NOW,
      };
    },
  };
};
/** More small movements than one read returns, six in a block from 960 down,
 * and one large movement before all of them. */
const crowded = [
  ...Array.from({ length: WATCH_MOVE_CAP + 200 }, (_, i) => ({
    ...move(960 - Math.floor(i / 6), 6 - (i % 6)),
    tao: 20,
  })),
  move(755),
];
/** Row 1,001 of them is in this block, so the read is whole after it. */
const CUT = 960 - Math.floor(WATCH_MOVE_CAP / 6);

afterEach(() => vi.restoreAllMocks());

describe("dueSubnetChanges", () => {
  test("a trigger is owed what changed since it was made, once", async () => {
    const { kv } = memoryKv();
    const env = watchEnv();
    const [due, ...rest] = await dueSubnetChanges(env, kv, [trigger(1)], NOW);
    assert.deepEqual(rest, []);
    assert.equal(due!.change_count, 6);
    assert.equal(due!.since, new Date(at(750)).toISOString());
    assert.equal(due!.missed, null);
    assert.ok(due!.changes.every((change) => change.block >= 800));
    await settleSubnetChanges(kv, "1", true);
    // The overlap reads them again, and the ids already sent keep them out.
    assert.deepEqual(
      await dueSubnetChanges(env, kv, [trigger(1)], NOW + 300_000),
      [],
    );
    // An outcome reported twice changes nothing.
    await settleSubnetChanges(kv, "1", false);
    assert.deepEqual(await dueSubnetChanges(env, kv, [trigger(1)], NOW), []);
  });

  test("a failed delivery is owed again, with what came since, until the last attempt", async () => {
    const { kv } = memoryKv();
    const rows: WatchMove[] = [move(900)];
    const env = watchEnv(moving(() => rows));
    const watch = [trigger(1, { kinds: ["holder_moved"] })];
    const count = async () =>
      (await dueSubnetChanges(env, kv, watch, NOW))[0]?.change_count ?? 0;
    assert.equal(await count(), 1);
    await settleSubnetChanges(kv, "1", false);
    rows.push(move(950));
    for (let i = 1; i < ALERT_CHANGE_MAX_ATTEMPTS; i++) {
      assert.equal(await count(), 2);
      await settleSubnetChanges(kv, "1", false);
    }
    assert.equal(await count(), 0);
  });

  test("a change observed late is still sent", async () => {
    const { kv } = memoryKv();
    const rows: WatchMove[] = [];
    const env = watchEnv(moving(() => rows));
    const watch = [trigger(1, { kinds: ["holder_moved"] }, NOW - DAY)];
    assert.deepEqual(await dueSubnetChanges(env, kv, watch, NOW), []);
    rows.push(move(300));
    const [due] = await dueSubnetChanges(env, kv, watch, NOW + 300_000);
    assert.equal(due!.changes[0]!.block, 300);
    assert.equal(due!.since, new Date(NOW).toISOString());
  });

  test("a source that did not answer holds the place it was read to", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { kv, data } = memoryKv();
    const since = () =>
      JSON.parse(data.get("alerts:subnet-changes:1")!).cursor.since;
    const broken = watchEnv({
      moves: async () => {
        throw new Error("offline");
      },
    });
    const watch = [trigger(1, { kinds: ["holder_moved"] })];
    assert.deepEqual(await dueSubnetChanges(broken, kv, watch, NOW), []);
    assert.equal(since(), at(750));
    const back = watchEnv(moving(() => [move(760)]));
    const [due] = await dueSubnetChanges(back, kv, watch, NOW + 6 * HOUR);
    assert.equal(due!.changes[0]!.block, 760);
    await settleSubnetChanges(kv, "1", true);
    assert.equal(since(), NOW);
  });

  test("time too old to read is reported, not passed over", async () => {
    const { kv, data } = memoryKv();
    data.set("alerts:subnet-changes:1", '{"cursor":1}');
    const created = NOW - 10 * DAY;
    const [due] = await dueSubnetChanges(
      watchEnv(),
      kv,
      [trigger(1, { kinds: ["rebranded"] }, created)],
      NOW,
    );
    assert.deepEqual(due!.missed, {
      from: new Date(created).toISOString(),
      to: new Date(NOW - 7 * DAY).toISOString(),
    });
    assert.equal(due!.change_count, 2);
  });

  test("another trigger's small movements never cost one a large movement", async () => {
    const { kv } = memoryKv();
    const { asked, moves } = indexed(crowded);
    const env = watchEnv({ moves });
    const watch = [
      trigger(1, { kinds: ["holder_moved"], min_move_tao: 400 }),
      trigger(2, { kinds: ["holder_moved"], min_move_tao: 10 }),
      trigger(3, { kinds: ["owner_changed"] }),
    ];
    const due = await dueSubnetChanges(env, kv, watch, NOW);
    assert.deepEqual(
      due.map((row) => [row.trigger_id, row.change_count, row.missed]),
      [
        ["1", 1, null],
        [
          "2",
          (960 - CUT) * 6,
          {
            from: new Date(at(750)).toISOString(),
            to: new Date(at(CUT)).toISOString(),
          },
        ],
        ["3", 1, null],
      ],
    );
    assert.equal(due[0]!.changes[0]!.block, 755);
    // A push shows the sentence alone.
    assert.equal(
      subnetChangePayload(due[1]!).action_sentence,
      `${(960 - CUT) * 6} changes on SN7; some may be missing`,
    );
    // The shared read already was the second trigger's own.
    assert.deepEqual(
      asked.map((range) => range.minMoveTao),
      [10, 400],
    );
    for (const id of ["1", "2", "3"]) await settleSubnetChanges(kv, id, true);
    // Up to date, no trigger loses anything to the same crowd again.
    assert.deepEqual(await dueSubnetChanges(env, kv, watch, NOW), []);
    assert.equal(asked.length, 3);
  });

  test("a trigger past the reads of one pass keeps its place for the next", async () => {
    const { kv } = memoryKv();
    const env = watchEnv({ moves: indexed(crowded).moves });
    const last = ALERT_CHANGE_OWN_READS + 1;
    const watch = [
      ...Array.from({ length: last }, (_, i) =>
        trigger(i + 1, { kinds: ["holder_moved"], min_move_tao: 401 + i }),
      ),
      trigger(last + 1, { kinds: ["holder_moved"], min_move_tao: 10 }),
    ];
    const ids = async () => {
      const due = await dueSubnetChanges(env, kv, watch, NOW);
      for (const row of due)
        await settleSubnetChanges(kv, row.trigger_id, true);
      return due.map((row) => Number(row.trigger_id));
    };
    assert.deepEqual(
      await ids(),
      Array.from({ length: ALERT_CHANGE_OWN_READS }, (_, i) => i + 1),
    );
    assert.deepEqual(await ids(), [last, last + 1]);
    assert.deepEqual(await ids(), []);
  });

  test("lost time with nothing to list is still stated, once its place moves", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { kv } = memoryKv();
    // One block with more than a read returns: none of it can be listed.
    const { moves } = indexed(
      Array.from({ length: WATCH_MOVE_CAP + 1 }, (_, i) =>
        move(900, WATCH_MOVE_CAP - i),
      ),
    );
    const watch = [trigger(1, { kinds: ["holder_moved"] })];
    const takes = async () => {
      throw new Error("offline");
    };
    assert.deepEqual(
      await dueSubnetChanges(watchEnv({ moves, takes }), kv, watch, NOW),
      [],
    );
    const [due] = await dueSubnetChanges(watchEnv({ moves }), kv, watch, NOW);
    assert.equal(due!.change_count, 0);
    const from = new Date(at(750)).toISOString();
    const to = new Date(at(900)).toISOString();
    assert.deepEqual(due!.missed, { from, to });
    assert.deepEqual(subnetChangePayload(due!).lines, [
      "Some changes could not be read",
      `Changes from ${from} to ${to} may be missing: too many or too old to read.`,
    ]);
    await settleSubnetChanges(kv, "1", true);
    assert.deepEqual(
      await dueSubnetChanges(watchEnv({ moves }), kv, watch, NOW),
      [],
    );
  });

  test("each trigger keeps its own subnets, kinds and progress", async () => {
    const { kv } = memoryKv();
    const env = watchEnv(
      moving(() => [move(900)]),
      [
        [7, timeline()],
        [9, timeline()],
      ],
    );
    const watch = [
      trigger(1, { kinds: ["owner_changed"] }),
      trigger(2, { netuids: [9], kinds: ["owner_changed", "holder_moved"] }),
      trigger(3, { min_move_tao: 501, kinds: ["holder_moved"] }),
      {
        id: 4,
        created_at: 0,
        condition: {
          metric: "subnet_alpha_price_rank",
          operator: "lt",
          threshold: 1,
        },
      } as unknown as AlertTriggerRow,
    ];
    const first = await dueSubnetChanges(env, kv, watch, NOW);
    assert.deepEqual(
      first.map((due) => [due.trigger_id, due.changes.map((c) => c.netuid)]),
      [
        ["1", [7]],
        ["2", [9]],
      ],
    );
    await settleSubnetChanges(kv, "1", true);
    await settleSubnetChanges(kv, "2", false);
    const second = await dueSubnetChanges(env, kv, watch, NOW);
    assert.deepEqual(
      second.map((due) => due.trigger_id),
      ["2"],
    );
    assert.deepEqual(await dueSubnetChanges(env, kv, [], NOW), []);
  });

  test("a whole day's flow is judged once, when its source has it", async () => {
    const { kv } = memoryKv();
    const midnight = Math.floor(NOW / DAY) * DAY + DAY;
    const ready = midnight + ALERT_CHANGE_DAY_DELAY_MS;
    const flows = async () => ({
      rows: [{ netuid: 7, net_tao: 500, from_block: 720, to_block: 980 }],
      from: 0,
      through: ready,
    });
    const env = watchEnv({ flows });
    const watch = [
      trigger(1, { kinds: ["net_flow"] }),
      trigger(2, { kinds: ["net_flow"], min_flow_tao: 501 }),
    ];
    const due = (from: unknown, now: number) =>
      dueSubnetChanges(from, kv, watch, now);
    assert.deepEqual(await due(env, ready - 1), []);
    const missing = watchEnv({ flows: async () => null });
    assert.deepEqual(await due(missing, ready), []);
    const [sent, ...rest] = await due(env, ready);
    assert.equal(sent!.trigger_id, "1");
    assert.equal(sent!.changes[0]!.amount_tao, 500);
    assert.deepEqual(rest, []);
    await settleSubnetChanges(kv, "1", true);
    assert.deepEqual(await due(env, ready + 300_000), []);
  });

  test("a delivery lists a bounded number and counts every one", async () => {
    const { kv } = memoryKv();
    const rows = Array.from({ length: 60 }, (_, i) => move(900, i));
    const [due] = await dueSubnetChanges(
      watchEnv(moving(() => rows)),
      kv,
      [trigger(1, { kinds: ["holder_moved"] })],
      NOW,
    );
    assert.equal(due!.change_count, 60);
    assert.equal(due!.changes.length, ALERT_CHANGE_LIST_MAX);
  });
});

test("the payload names every change it lists and how many it does not", async () => {
  const env = watchEnv(
    {
      ...moving(() => Array.from({ length: 9 }, (_, i) => move(950 + i, i))),
      pools: async () =>
        (["from", "to"] as const).map((side) => ({
          netuid: 7,
          side,
          block: side === "from" ? 720 : 990,
          ms: NOW,
          liquidity_tao: side === "from" ? 100 : 80,
          emission_tao: null,
        })),
    },
    [
      [7, timeline()],
      [9, timeline()],
    ],
  );
  const { kv } = memoryKv();
  const [all] = await dueSubnetChanges(
    env,
    kv,
    [trigger(1, { netuids: [7, 9] })],
    Math.floor(NOW / DAY) * DAY + DAY + ALERT_CHANGE_DAY_DELAY_MS,
  );
  const payload = subnetChangePayload(all!);
  const lines = payload.lines as string[];
  assert.equal(payload.change_count, 22);
  assert.equal(payload.action_sentence, "22 changes on SN7, SN9");
  assert.equal("netuid" in payload, false);
  assert.equal(lines.length, 11);
  assert.equal(lines[0], payload.action_sentence);
  assert.match(
    lines[1]!,
    /^SN7 liquidity changed · -20% · liquidity_tao `100` -> `80` · https:/,
  );
  assert.match(lines[2]!, /^SN7 large stake movement · 500\.00 TAO · https:/);

  const one = subnetChangePayload({
    ...all!,
    change_count: 1,
    changes: [
      {
        ...all!.changes[0]!,
        kind: "deregistered",
        changes: [{ field: "registered_at_block", before: "9", after: null }],
      },
      {
        ...all!.changes[0]!,
        kind: "registered",
        changes: [{ field: "owner_coldkey", before: null, after: "A" }],
      },
    ],
  });
  assert.equal(one.netuid, 7);
  assert.equal(one.action_sentence, "1 change on SN7");
  assert.match((one.lines as string[])[1]!, /registered_at_block `9` -> none/);
  assert.match((one.lines as string[])[2]!, /owner_coldkey none -> `A`/);
});

test("a value set on chain stays inert text on one line", async () => {
  const [due] = await dueSubnetChanges(
    watchEnv(),
    memoryKv().kv,
    [trigger(1, { kinds: ["rebranded"] })],
    NOW,
  );
  const { lines } = subnetChangePayload({
    ...due!,
    changes: [
      {
        ...due!.changes[0]!,
        changes: [
          {
            field: "subnet_name",
            before: "`@everyone`\n[claim](https://example.com)",
            after: "x".repeat(200),
          },
        ],
      },
    ],
  });
  assert.ok(
    (lines as string[])[1]!.startsWith(
      `SN7 rebranded · subnet_name \` @everyone [claim](https://example.com)\` -> \`${"x".repeat(59)}…\` · https://`,
    ),
  );
});
