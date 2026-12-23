// Account-event alerts: that only a new block alerts, at most once, whoever
// writes the index and whatever is missing from it. Nothing here sends.
import assert from "node:assert/strict";
import { beforeEach, describe, test, vi } from "vitest";
import { accountEventsPayload } from "../src/alert-event-payload.ts";
import {
  ALERT_EVENT_ANSWER_BYTES,
  ALERT_EVENT_BLOCK_READS,
  ALERT_EVENT_CLAIM_MAX_MS,
  ALERT_EVENT_GAP_WAIT_MS,
  ALERT_EVENT_LIST_MAX,
  ALERT_EVENT_MAX_AGE_MS,
  ALERT_EVENT_RESTORE_MAX_MS,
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
import {
  ACCOUNT_EVENT_READ_TIMEOUT_MS,
  ACCOUNT_EVENT_SWEEP_INTERVAL_MS,
} from "../workers/alerter-hub.ts";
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
    updated_at: 0,
    ...changes,
  }) as unknown as AlertTriggerRow;

/** The chain core as the alerts read it: which blocks are stored, which of
 * them only in part, and the account events' rows. */
class Index {
  stored = new Set<number>();
  partial = new Set<number>();
  rows: AlertEventRow[] = [];
  reads: { from: number; to: number; after?: number }[] = [];
  data = new Map<string, string>();
  now = NOW;

  constructor(from: number, to: number) {
    this.store(from, to);
  }
  /** One write, by any writer: the head poll, a repair or a refill. */
  store(from: number, to: number, rows: AlertEventRow[] = []) {
    for (let block = from; block <= to; block += 1) this.stored.add(block);
    this.rows.push(...rows);
  }
  kv = {
    get: async (key: string) => this.data.get(key) ?? null,
    put: async (key: string, value: string) => void this.data.set(key, value),
    delete: async (key: string) => void this.data.delete(key),
    consume: async (key: string) => {
      const value = this.data.get(key) ?? null;
      this.data.delete(key);
      return value;
    },
  } as unknown as AppKv;
  env = {
    ALERT_EVENT_STORE: {
      reach: async (
        sinceMs: number,
      ): Promise<{ head: number; fresh: number | null } | null> => ({
        head: Math.max(...this.stored),
        fresh:
          [...this.stored]
            .sort((a, b) => a - b)
            .find((b) => at(b) >= sinceMs) ?? null,
      }),
      wholeRun: async (from: number, to: number) => {
        const whole = (block: number) =>
          block <= to && this.stored.has(block) && !this.partial.has(block);
        let first = from;
        while (first <= to && !whole(first)) first += 1;
        if (first > to) return null;
        let last = first;
        while (whole(last + 1)) last += 1;
        return { from: first, to: last, ms: at(first) };
      },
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
  claim(
    alerts: AlertTriggerRow[] = [alert(1)],
    limit = LIMIT,
    arrived?: number,
  ) {
    return claimAccountEvents(
      this.env,
      this.kv,
      alerts,
      limit,
      () => this.now,
      arrived,
    );
  }
  through() {
    return JSON.parse(this.data.get(RECORD)!).through as number;
  }
}
const RECORD = "alerts:account-events";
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

  test("an alert is owed nothing from before it was made, resumed or changed", async () => {
    for (const changed of ["created_at", "updated_at"]) {
      const index = await started();
      index.store(991, 992, [row(991), row(992)]);
      const due = await index.claim([alert(1, { [changed]: at(992) })]);
      assert.deepEqual(blocksOf(due), [992]);
    }
  });
});

describe("a block that is missing or partly written", () => {
  test("is waited for, and its events are owed once it is whole", async () => {
    const index = await started();
    // 991 failed to store and 994 has only its first part; the head went on.
    index.store(992, 996, [row(992), row(994, 1)]);
    index.partial.add(994);
    assert.deepEqual(await index.claim(), []);
    assert.equal(index.through(), 990);
    index.store(991, 991, [row(991)]);
    assert.deepEqual(blocksOf(await index.claim()), [991, 992]);
    assert.equal(index.through(), 993);
    index.partial.delete(994);
    index.store(994, 994, [row(994, 2)]);
    assert.deepEqual(blocksOf(await index.claim()), [994, 994]);
    assert.equal(warned.mock.calls.length, 0);
  });

  test("is passed over and counted once it is too old, and owes nothing if repaired later", async () => {
    const index = await started();
    index.store(994, 996, [row(994)]);
    index.now = at(994) + ALERT_EVENT_GAP_WAIT_MS - 1;
    assert.deepEqual(await index.claim(), []);
    index.now += 1;
    assert.deepEqual(blocksOf(await index.claim()), [994]);
    assert.match(String(warned.mock.calls[0]![0]), /"blocks":3/);
    index.store(991, 993, [row(992)]);
    assert.deepEqual(await index.claim(), []);
  });

  test("again and again costs no other block, claiming once a minute", async () => {
    const index = new Index(1, 900);
    index.now = at(900);
    await index.claim();
    // Every 30th block, six minutes apart, never arrives.
    const missing = (block: number) => block % 30 === 1;
    const owed: number[] = [];
    for (let block = 901; block <= 1_100; block += 1) {
      if (!missing(block)) index.store(block, block, [row(block)]);
      // Five blocks a minute; one claim.
      if (block % 5 !== 0) continue;
      index.now = at(block);
      // A message lists its first events only; its range is every block's.
      for (const one of await index.claim()) {
        assert.equal(one.event_count, one.to_block - one.from_block + 1);
        for (let at = one.from_block; at <= one.to_block; at += 1)
          owed.push(at);
      }
    }
    const sent = owed.at(-1)!;
    assert.ok(sent > 1_000, `alerts stopped at ${sent}`);
    assert.deepEqual(
      owed,
      Array.from({ length: sent - 900 }, (_, i) => 901 + i).filter(
        (block) => !missing(block),
      ),
    );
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
      RECORD,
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

describe("a claim that does not go well", () => {
  test("two at once in one process: the second owes nothing", async () => {
    const index = await started();
    index.store(991, 991, [row(991)]);
    const both = await Promise.all([index.claim(), index.claim()]);
    assert.deepEqual(both.map((due) => due.length).sort(), [0, 1]);
    // The second did not take the first for a lost record and start afresh.
    assert.deepEqual(JSON.parse(index.data.get(RECORD)!), {
      through: 991,
      day: "2026-12-23",
      sent: { 1: 1 },
    });
  });

  test("a height another process holds cannot be claimed from twice", async () => {
    const index = await started();
    index.store(991, 993, [row(991), row(993)]);
    const { events } = index.env.ALERT_EVENT_STORE;
    let other: DueAccountEvents[] | undefined;
    // The module as another process loads it, asking in the middle of this
    // one's read.
    vi.resetModules();
    const peer = await import("../src/alert-events.ts");
    index.env.ALERT_EVENT_STORE.events = async (...args) => {
      index.env.ALERT_EVENT_STORE.events = events;
      other = await peer.claimAccountEvents(
        index.env,
        index.kv,
        [alert(1)],
        LIMIT,
        () => index.now,
      );
      return events(...args);
    };
    assert.deepEqual(blocksOf(await index.claim()), [991, 993]);
    assert.deepEqual(other, []);
    assert.deepEqual(await index.claim(), []);
  });

  test("one slower than the evaluator waits is given up, and its blocks stay owed", async () => {
    const index = await started();
    index.store(991, 991, [row(991)]);
    const { events } = index.env.ALERT_EVENT_STORE;
    index.env.ALERT_EVENT_STORE.events = async (...args) => {
      index.now += ALERT_EVENT_CLAIM_MAX_MS + 1;
      return events(...args);
    };
    await assert.rejects(index.claim(), /took too long/);
    assert.deepEqual(JSON.parse(index.data.get(RECORD)!), {
      through: 990,
      day: "2026-12-23",
      sent: {},
    });
    index.env.ALERT_EVENT_STORE.events = events;
    assert.deepEqual(blocksOf(await index.claim()), [991]);
    // Counted from the request's arrival: the alerts were listed first.
    index.store(992, 992, [row(992)]);
    await assert.rejects(
      index.claim(
        undefined,
        undefined,
        index.now - ALERT_EVENT_CLAIM_MAX_MS - 1,
      ),
      /took too long/,
    );
    assert.equal(index.through(), 991);
    // The evaluator stops waiting only after that.
    assert.ok(ALERT_EVENT_CLAIM_MAX_MS < ACCOUNT_EVENT_READ_TIMEOUT_MS);
  });

  test("one whose read fails gives the height back", async () => {
    const index = await started();
    index.store(991, 991, [row(991)]);
    const { events } = index.env.ALERT_EVENT_STORE;
    index.env.ALERT_EVENT_STORE.events = async () => {
      throw new Error("statement timeout");
    };
    await assert.rejects(index.claim(), /statement timeout/);
    index.env.ALERT_EVENT_STORE.events = events;
    assert.deepEqual(blocksOf(await index.claim()), [991]);
  });

  test("one that fails too late does not give back a height another has passed", async () => {
    const index = await started();
    index.store(991, 991, [row(991)]);
    const { events } = index.env.ALERT_EVENT_STORE;
    vi.resetModules();
    const peer = await import("../src/alert-events.ts");
    const other = () =>
      peer.claimAccountEvents(
        index.env,
        index.kv,
        [alert(1)],
        LIMIT,
        () => index.now,
      );
    let owed: DueAccountEvents[] = [];
    index.env.ALERT_EVENT_STORE.events = async () => {
      index.env.ALERT_EVENT_STORE.events = events;
      // The other finds no record, begins at the head, and a minute later
      // claims the next block, all while this read hangs.
      assert.deepEqual(await other(), []);
      index.store(992, 992, [row(992)]);
      index.now += ACCOUNT_EVENT_SWEEP_INTERVAL_MS;
      owed = await other();
      throw new Error("statement timeout");
    };
    await assert.rejects(index.claim(), /statement timeout/);
    assert.deepEqual(blocksOf(owed), [992]);
    assert.equal(index.through(), 992);
    assert.deepEqual(await index.claim(), []);
    assert.ok(ALERT_EVENT_RESTORE_MAX_MS < ACCOUNT_EVENT_SWEEP_INTERVAL_MS);
  });

  test("one that finds no record reads the head only then", async () => {
    const index = await started();
    index.store(991, 991);
    index.data.delete(RECORD);
    const { consume } = index.kv;
    index.kv.consume = async (key) => {
      // Another process stores and claims up to 995 in the meantime.
      index.store(992, 995);
      return consume!(key);
    };
    assert.deepEqual(await index.claim(), []);
    assert.equal(index.through(), 995);
  });

  test("one that dies holding the height, or finds it unreadable, starts again at the head", async () => {
    for (const left of [null, "{", '{"through":"990"}']) {
      const index = await started();
      index.store(991, 992, [row(991)]);
      if (left === null) index.data.delete(RECORD);
      else index.data.set(RECORD, left);
      assert.deepEqual(await index.claim(), []);
      assert.equal(index.through(), 992);
    }
  });
});

describe("an answer larger than the evaluator accepts", () => {
  test("lists fewer events, then holds fewer alerts, and says so", async () => {
    const index = await started();
    index.store(
      991,
      991,
      Array.from({ length: ALERT_EVENT_LIST_MAX }, (_, event) =>
        row(991, event),
      ),
    );
    const of = (count: number) =>
      index.claim(Array.from({ length: count }, (_, id) => alert(id + 1)));
    const size = (due: DueAccountEvents[]) => JSON.stringify({ due }).length;
    // `{"due":[]}` itself is not counted.
    const most = ALERT_EVENT_ANSWER_BYTES + 16;
    const many = await of(800);
    assert.equal(many.length, 800);
    assert.equal(many[0]!.events.length, 5);
    assert.equal(many[0]!.event_count, ALERT_EVENT_LIST_MAX);
    assert.ok(size(many) <= most);
    assert.equal(warned.mock.calls.length, 0);

    index.store(992, 992, [row(992)]);
    const some = await of(6_000);
    assert.ok(some.length < 6_000 && size(some) <= most);
    assert.deepEqual(JSON.parse(String(warned.mock.calls[0]![0])), {
      event: "account-event-alerts-over-budget",
      alerts: 6_000 - some.length,
    });
    // An alert that was left out has not used one of its day's messages.
    const { sent } = JSON.parse(index.data.get(RECORD)!);
    assert.deepEqual([sent[1], sent[6_000]], [2, undefined]);
  });
});

test("an index that cannot say what it holds moves nothing", async () => {
  const index = await started();
  index.env.ALERT_EVENT_STORE.reach = async () => null;
  assert.deepEqual(await index.claim(), []);
  assert.equal(index.through(), 990);
  // Nor does it begin anywhere before it can.
  index.data.delete(RECORD);
  assert.deepEqual(await index.claim(), []);
  assert.equal(index.data.has(RECORD), false);
  await assert.rejects(
    claimAccountEvents({}, index.kv, [alert(1)], LIMIT),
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
      "/api/v1/chain-events?method=StakeAdded&before=992",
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
