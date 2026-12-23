// Account-event alerts: that only a new block alerts, at most once, whoever
// writes the index and whatever is missing from it. Nothing here sends.
import assert from "node:assert/strict";
import { beforeEach, describe, test, vi } from "vitest";
import { accountEventsPayload } from "../src/alert-event-payload.ts";
import {
  ALERT_EVENT_BLOCK_READS,
  ALERT_EVENT_LIST_MAX,
  ALERT_EVENT_MAX_AGE_MS,
  ALERT_EVENT_ROWS_MAX,
  accountEventDailyLimit,
  claimAccountEvents,
} from "../src/alert-events.ts";
import {
  selectedAlertEventStore,
  type AlertEventRow,
} from "../src/alert-event-store.ts";
import type { AlertTriggerRow } from "../src/alert-state-pg.ts";
import type { AppKv } from "../src/app-kv-types.ts";
import type { DueAccountEvents } from "../schemas-src/alert-event-wire.ts";

const BLOCK_MS = 12_000;
const NOW = Date.UTC(2026, 11, 23, 12);
/** The head at NOW; every block 12 s after the one before it. */
const HEAD = 1_000;
const at = (block: number) => NOW - (HEAD - block) * BLOCK_MS;
const LIMIT = 50;

const row = (
  block: number,
  event = 1,
  changes: Partial<AlertEventRow> = {},
): AlertEventRow => ({
  block,
  event,
  extrinsic: 2,
  ms: at(block),
  pallet: "SubtensorModule",
  kind: "StakeAdded",
  hotkey: "HOT",
  coldkey: "COLD",
  netuid: 7,
  tao: 5,
  alpha: 9,
  ...changes,
});

const alert = (id: number, changes: Record<string, unknown> = {}) =>
  ({
    id,
    name: null,
    table_filter: null,
    netuid: null,
    event_kind: null,
    account: "COLD",
    min_amount_tao: null,
    condition: null,
    channel: "webhook",
    destination: "https://example.com/hook",
    created_at: 0,
    ...changes,
  }) as unknown as AlertTriggerRow;

/** The index as the chain core keeps it: which blocks are stored, the newest
 * contiguous range of them, and their rows. */
class Index {
  stored = new Set<number>();
  rows: AlertEventRow[] = [];
  low = 0;
  high = 0;
  reads: { from: number; to: number; after?: number }[] = [];
  data = new Map<string, string>();
  now = NOW;

  constructor(from: number, to: number) {
    this.store(from, to);
  }
  /** One batch of the writer: a run past a gap starts the range again. */
  store(from: number, to: number, rows: AlertEventRow[] = []) {
    for (let block = from; block <= to; block += 1) this.stored.add(block);
    this.rows.push(...rows);
    if (from > this.high + 1 || this.high === 0) this.low = from;
    this.high = Math.max(this.high, to);
    while (this.stored.has(this.low - 1)) this.low -= 1;
  }
  kv = {
    get: async (key: string) =>
      JSON.parse(this.data.get(key) ?? "null") as unknown,
    put: async (key: string, value: string) => void this.data.set(key, value),
  } as unknown as AppKv;
  env = {
    ALERT_EVENT_STORE: {
      reach: async (sinceMs: number) => ({
        low: this.low,
        high: this.high,
        fresh:
          [...this.stored]
            .sort((a, b) => a - b)
            .find((b) => at(b) >= sinceMs) ?? null,
      }),
      events: async (
        range: { from: number; to: number; after?: number },
        _filters: unknown,
        limit: number,
      ) => {
        this.reads.push(range);
        return this.rows
          .filter(
            (one) =>
              one.block >= range.from &&
              one.block <= range.to &&
              one.event > (range.after ?? -1),
          )
          .sort((a, b) => a.block - b.block || a.event - b.event)
          .slice(0, limit);
      },
    },
  };
  claim(alerts: AlertTriggerRow[] = [alert(1)], limit = LIMIT) {
    return claimAccountEvents(this.env, this.kv, alerts, limit, this.now);
  }
  through() {
    return JSON.parse(this.data.get("alerts:account-events")!)
      .through as number;
  }
}
const blocksOf = (due: DueAccountEvents[]) =>
  due.flatMap((one) => one.events.map((event) => event.block_number));

/** An index whose alerts have read to 990, ten blocks behind the head. */
async function started() {
  const index = new Index(1, 990);
  assert.deepEqual(await index.claim(), []);
  return index;
}

let warned: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.restoreAllMocks();
  warned = vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("only a new block alerts", () => {
  test("the first claim starts at the head and owes nothing", async () => {
    const index = new Index(1, 990);
    index.rows = [row(989), row(990)];
    assert.deepEqual(await index.claim(), []);
    assert.equal(index.through(), 990);
    assert.deepEqual(index.reads, []);
  });

  test("a new block's event is owed once, also after a restart", async () => {
    const index = await started();
    index.store(991, 992, [row(991), row(992)]);
    assert.deepEqual(blocksOf(await index.claim()), [991, 992]);
    // Nothing but the control store is left of a process that stopped.
    assert.deepEqual(await index.claim(), []);
    assert.equal(index.through(), 992);
  });

  test("a refill, a replay and a block sent again owe nothing", async () => {
    const index = await started();
    index.store(991, 992);
    await index.claim();
    // Old history, blocks minutes old, and the newest block itself.
    index.store(5, 40, [row(5), row(40)]);
    index.store(985, 985, [row(985)]);
    index.store(992, 992, [row(992)]);
    assert.deepEqual(await index.claim(), []);
    index.store(993, 993, [row(993)]);
    assert.deepEqual(blocksOf(await index.claim()), [993]);
  });

  test("a block above the saved height but too old is passed over and counted", async () => {
    const index = await started();
    index.store(991, 1000, [row(991), row(1000)]);
    index.now = at(1000) + ALERT_EVENT_MAX_AGE_MS - BLOCK_MS / 2;
    assert.deepEqual(blocksOf(await index.claim()), [1000]);
    assert.deepEqual(JSON.parse(String(warned.mock.calls[0]![0])), {
      event: "account-event-alerts-passed-over",
      blocks: 9,
      first: 991,
      last: 999,
    });
    // After a long outage with nothing recent, the height waits.
    const idle = await started();
    idle.store(991, 992, [row(991)]);
    idle.now = NOW + 3_600_000;
    assert.deepEqual(await idle.claim(), []);
    assert.equal(idle.through(), 990);
  });

  test("an alert is owed nothing from before it was made", async () => {
    const index = await started();
    index.store(991, 992, [row(991), row(992)]);
    const due = await index.claim([alert(1, { created_at: at(992) })]);
    assert.deepEqual(blocksOf(due), [992]);
  });
});

describe("a gap", () => {
  test("is waited for, and its events are owed once it closes", async () => {
    const index = await started();
    // 991 to 993 failed to store; the head went on.
    index.store(994, 996, [row(994)]);
    assert.deepEqual([index.low, index.high], [994, 996]);
    assert.deepEqual(await index.claim(), []);
    assert.equal(index.through(), 990);
    index.store(991, 993, [row(992)]);
    assert.deepEqual(blocksOf(await index.claim()), [992, 994]);
    assert.equal(warned.mock.calls.length, 0);
  });

  test("that never closes is passed over once its blocks are too old", async () => {
    const index = await started();
    index.store(994, 996, [row(994)]);
    index.now = at(994) + ALERT_EVENT_MAX_AGE_MS;
    assert.deepEqual(blocksOf(await index.claim()), [994]);
    assert.match(String(warned.mock.calls[0]![0]), /"blocks":3/);
    // Repaired later, it is behind the height.
    index.store(991, 993, [row(992)]);
    assert.deepEqual(await index.claim(), []);
  });
});

describe("a busy range", () => {
  const many = (block: number, count: number) =>
    Array.from({ length: count }, (_, event) => row(block, event));

  test("ends at the last whole block and goes on from there", async () => {
    const index = await started();
    index.store(991, 993, [
      ...many(991, ALERT_EVENT_ROWS_MAX - 10),
      ...many(992, 100),
      row(993),
    ]);
    const [first] = await index.claim();
    assert.equal(first!.event_count, ALERT_EVENT_ROWS_MAX - 10);
    assert.equal(first!.events.length, ALERT_EVENT_LIST_MAX);
    assert.deepEqual([first!.to_block, index.through()], [991, 991]);
    const [second] = await index.claim();
    assert.deepEqual([second!.event_count, second!.to_block], [101, 993]);
  });

  test("a block that fills a page alone is counted whole and left behind", async () => {
    const index = await started();
    index.store(991, 992, [
      ...many(991, ALERT_EVENT_ROWS_MAX * 2 + 3),
      row(992),
    ]);
    const [due] = await index.claim();
    assert.equal(due!.event_count, ALERT_EVENT_ROWS_MAX * 2 + 3);
    assert.equal(due!.count_exact, true);
    assert.equal(index.through(), 991);
    assert.deepEqual(index.reads.slice(1), [
      { from: 991, to: 991, after: ALERT_EVENT_ROWS_MAX - 1 },
      { from: 991, to: 991, after: ALERT_EVENT_ROWS_MAX * 2 - 1 },
    ]);
    assert.deepEqual(blocksOf(await index.claim()), [992]);
  });

  test("past the reads one block may take, the count says it is a minimum", async () => {
    const index = await started();
    const most = ALERT_EVENT_ROWS_MAX * ALERT_EVENT_BLOCK_READS;
    index.store(991, 991, many(991, most + 1));
    const [due] = await index.claim();
    assert.deepEqual([due!.event_count, due!.count_exact], [most, false]);
    assert.equal(index.through(), 991);
    assert.match(
      String(accountEventsPayload(due!).action_sentence),
      /^At least 20000 /,
    );
  });
});

describe("what an alert takes", () => {
  test("its own filters, and never another table's alert or a metric's", async () => {
    const index = await started();
    index.store(991, 991, [
      row(991, 1),
      row(991, 2, { kind: "Transfer", netuid: null, tao: 0.5 }),
      row(991, 3, { hotkey: "OTHER", coldkey: null, netuid: 8, tao: null }),
    ]);
    const due = await index.claim([
      alert(1),
      alert(2, { account: "HOT" }),
      alert(3, { account: null, event_kind: "Transfer" }),
      alert(4, { account: null, netuid: 8 }),
      alert(5, { account: null, min_amount_tao: 1 }),
      alert(6, { table_filter: ["account_events", "blocks"] }),
      alert(7, { table_filter: ["blocks"] }),
      alert(8, { table_filter: ["chain_events"] }),
      alert(9, { account: null }),
      alert(10, {
        netuid: 7,
        condition: {
          metric: "subnet_alpha_price_rank",
          operator: "gt",
          threshold: 0,
        },
      }),
      alert(11, { account: "NOBODY" }),
    ]);
    assert.deepEqual(
      due.map((one) => [
        one.trigger.id,
        one.events.map((event) => event.event_index),
      ]),
      [
        ["1", [1, 2]],
        ["2", [1, 2]],
        ["3", [2]],
        ["4", [3]],
        ["5", [1]],
        ["6", [1, 2]],
      ],
    );
  });

  test("no such alert reads no rows, and the height still moves", async () => {
    const index = await started();
    index.store(991, 991, [row(991)]);
    assert.deepEqual(
      await index.claim([alert(7, { table_filter: ["blocks"] })]),
      [],
    );
    assert.deepEqual(index.reads, []);
    assert.equal(index.through(), 991);
  });
});

describe("the daily limit", () => {
  test("ends an alert's day, says so in the last message, and starts again at 00:00 UTC", async () => {
    const index = await started();
    const next = async (block: number) => {
      index.store(block, block, [row(block)]);
      return index.claim([alert(1)], 2);
    };
    const [first] = await next(991);
    assert.equal(first!.last_today, false);
    const [last] = await next(992);
    assert.equal(last!.last_today, true);
    assert.match(
      (accountEventsPayload(last!).lines as string[]).join("\n"),
      /daily limit/,
    );
    assert.deepEqual(await next(993), []);
    index.data.set(
      "alerts:account-events",
      JSON.stringify({ through: 993, day: "2026-12-22", sent: { 1: 2 } }),
    );
    assert.equal((await next(994)).length, 1);
  });

  test("is what switches the alerts on", () => {
    assert.equal(accountEventDailyLimit("50"), 50);
    for (const off of [undefined, "", "0", "-1", "1.5", "true", "123456", 50])
      assert.equal(accountEventDailyLimit(off), null);
  });
});

describe("two claims at once", () => {
  test("in one process, the second owes nothing", async () => {
    const index = await started();
    index.store(991, 991, [row(991)]);
    const both = await Promise.all([index.claim(), index.claim()]);
    assert.deepEqual(both.map((due) => due.length).sort(), [0, 1]);
  });

  test("in two, whoever saved first has the blocks", async () => {
    const index = await started();
    index.store(991, 991, [row(991)]);
    const { events } = index.env.ALERT_EVENT_STORE;
    index.env.ALERT_EVENT_STORE.events = async (...args) => {
      index.data.set(
        "alerts:account-events",
        JSON.stringify({ through: 991, day: "2026-12-23", sent: {} }),
      );
      return events(...args);
    };
    assert.deepEqual(await index.claim(), []);
  });

  test("a claim that could not be saved owes nothing, and the next one does", async () => {
    const index = await started();
    index.store(991, 991, [row(991)]);
    const { put } = index.kv;
    index.kv.put = async () => {
      throw new Error("store down");
    };
    await assert.rejects(index.claim(), /store down/);
    index.kv.put = put;
    assert.deepEqual(blocksOf(await index.claim()), [991]);
  });
});

test("an index that cannot say what it holds moves nothing", async () => {
  const index = await started();
  index.env.ALERT_EVENT_STORE.reach = async () => null as never;
  assert.deepEqual(await index.claim(), []);
  assert.equal(index.through(), 990);
  await assert.rejects(
    claimAccountEvents({}, index.kv, [alert(1)], LIMIT, NOW),
    /no account-event store/,
  );
  assert.equal(selectedAlertEventStore(null), null);
  assert.equal(selectedAlertEventStore({ ALERT_EVENT_STORE: {} }), null);
});

describe("the message", () => {
  const due = async (
    changes: Record<string, unknown>,
    rows: AlertEventRow[],
  ) => {
    const index = await started();
    index.store(991, 991, rows);
    const [owed] = await index.claim([alert(1, changes)]);
    return accountEventsPayload(owed!) as Record<string, unknown> & {
      lines: string[];
    };
  };
  const rows = (count: number, changes: Partial<AlertEventRow> = {}) =>
    Array.from({ length: count }, (_, event) => row(991, event, changes));

  test("names one event by its kind, subnet and amount", async () => {
    const payload = await due({ account: "COLD" }, [row(991)]);
    assert.equal(payload.table, "account_events");
    assert.equal(payload.event_kind, "StakeAdded");
    assert.equal(payload.netuid, 7);
    assert.match(String(payload.action_sentence), /^1 StakeAdded event for /);
    assert.equal(payload.lines.length, 2);
    assert.match(
      payload.lines[1]!,
      /^#991 · StakeAdded · SN7 · 5\.0000 TAO · hotkey HOT/,
    );
  });

  test("lists 20 of more and links the feed with the same filter", async () => {
    const more = rows(ALERT_EVENT_LIST_MAX + 1);
    const link = async (changes: Record<string, unknown>) => {
      const payload = await due(changes, more);
      assert.equal((payload.events as unknown[]).length, ALERT_EVENT_LIST_MAX);
      assert.equal(payload.event_count, ALERT_EVENT_LIST_MAX + 1);
      const { feed_url } = payload;
      if (feed_url) assert.ok(payload.lines[1]!.endsWith(String(feed_url)));
      return (
        feed_url && String(feed_url).replace("https://api.metagraph.sh", "")
      );
    };
    assert.equal(
      await link({ account: "COLD", netuid: 7, event_kind: "StakeAdded" }),
      "/api/v1/accounts/COLD/events?netuid=7&kind=StakeAdded&block_start=991&block_end=991",
    );
    assert.equal(
      await link({ account: null, netuid: 7 }),
      "/api/v1/subnets/7/events?block_start=991&block_end=991",
    );
    assert.equal(
      await link({ account: null, event_kind: "StakeAdded" }),
      "/api/v1/chain-events?pallet=SubtensorModule&method=StakeAdded&before=992",
    );
    // No feed filters by amount alone.
    assert.equal(await link({ account: null, min_amount_tao: 1 }), null);
  });

  test("does not name one kind or subnet for events that have several", async () => {
    const mixed = await due({}, [
      row(991, 1),
      row(991, 2, { kind: "Transfer", netuid: null, tao: null, hotkey: null }),
      row(991, 3, { coldkey: "COLD", alpha: null, extrinsic: null }),
    ]);
    assert.equal("event_kind" in mixed, false);
    assert.equal("netuid" in mixed, false);
    assert.match(String(mixed.action_sentence), /^3 account events/);
    assert.equal(mixed.lines[2], "#991 · Transfer · coldkey COLD…COLD");
    // Twenty of one kind say nothing of the one not listed.
    const cut = await due({}, rows(ALERT_EVENT_LIST_MAX + 1));
    assert.equal("event_kind" in cut, false);
  });
});
