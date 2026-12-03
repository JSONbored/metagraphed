// Reading the dead-letter queues (metagraphed-infra#354/#363).
//
// The property worth testing here is not the summary string. It is that a
// dead-lettered message is ACKED AND NEVER RE-PROCESSED — both DLQs are bound
// to the same `queue()` export as their live queue, so the branch that tells
// them apart is the only thing standing between "record the loss" and "attempt
// the failing write a sixth time".
import assert from "node:assert/strict";
import { describe, test, vi } from "vitest";
import { syncDeadLetterKv } from "./helpers/sync-dead-letter-kv.ts";
import {
  DEAD_LETTER_LANES,
  DEAD_LETTER_MAX_NAMED_SUBJECTS,
  DEAD_LETTER_PRESERVATION_REASON_MAX,
  deadLetterPreservationLine,
  handleDeadLetterBatch,
  isDeadLetterQueue,
  summarizeDeadLetterBatch,
} from "../src/dead-letter.ts";
import type { LaneHealthRecord } from "../src/lane-health.ts";
import { SYNC_DEAD_LETTER_MAX_BODY_BYTES } from "../src/sync-dead-letter-store.ts";

function quarantine() {
  return syncDeadLetterKv().kv;
}
let nextMessageId = 0;

function message(body: unknown) {
  const calls: string[] = [];
  return {
    id: String(++nextMessageId),
    body,
    timestamp: new Date(1_780_000_000_000),
    attempts: 1,
    calls,
    ack: () => calls.push("ack"),
    retry: () => calls.push("retry"),
  };
}

/** A LaneHealthDb that records each verdict it is handed, in the order the
 * write binds it (lane, verdict, age, detail, stamp), so it is inspectable. */
function db() {
  const inserts: unknown[][] = [];
  return {
    inserts,
    async insert(r: LaneHealthRecord) {
      inserts.push([r.lane, r.verdict, r.age_ms, r.detail, r.checked_at]);
      return [];
    },
  };
}

describe("isDeadLetterQueue", () => {
  test("recognises both dead-letter queues and nothing else", () => {
    assert.equal(isDeadLetterQueue("sync-batches-dlq"), true);
    assert.equal(isDeadLetterQueue("webhook-deliveries-dlq"), true);
    // THE FAILURE THAT MATTERS. A live queue name matching here would route a
    // real batch to the reader, which acks without writing -- silently
    // discarding every row on the queue.
    assert.equal(isDeadLetterQueue("sync-batches"), false);
    assert.equal(isDeadLetterQueue("webhook-deliveries"), false);
  });

  test("is safe on the shapes a runtime could hand it", () => {
    for (const bad of [undefined, null, 7, {}, [], ""]) {
      assert.equal(isDeadLetterQueue(bad), false, String(bad));
    }
  });

  test("every declared lane is recognised, so the two lists cannot drift", () => {
    for (const queue of Object.keys(DEAD_LETTER_LANES)) {
      assert.equal(isDeadLetterQueue(queue), true, queue);
    }
  });
});

describe("summarizeDeadLetterBatch", () => {
  test("names the lanes a sync-batches dead letter came from", () => {
    assert.equal(
      summarizeDeadLetterBatch("sync-batches-dlq", [
        message({ lane: "account-balances", rows: [] }),
        message({ lane: "hotkey-alpha", rows: [] }),
        message({ lane: "account-balances", rows: [] }),
      ]),
      "3 dead-lettered message(s) on sync-batches-dlq (account-balances,hotkey-alpha)",
    );
  });

  test("names the subscriptions a webhook dead letter came from", () => {
    // One reader for both queues, so it reads whichever identity the message
    // has rather than two near-identical modules that drift apart.
    assert.equal(
      summarizeDeadLetterBatch("webhook-deliveries-dlq", [
        message({ subscription_id: "sub_a", event_id: "evt", body: "{}" }),
      ]),
      "1 dead-lettered message(s) on webhook-deliveries-dlq (sub_a)",
    );
  });

  test("does not dump the payload", () => {
    // A sync message can carry 5,000 rows and a webhook message a whole event
    // body. Neither belongs in a log line or a lane_health.detail column.
    const detail = summarizeDeadLetterBatch("sync-batches-dlq", [
      message({
        lane: "account-balances",
        rows: Array.from({ length: 5000 }, (_, i) => ({ ss58: `5${i}` })),
      }),
    ]);
    assert.equal(detail.includes("ss58"), false);
    assert.equal(detail.length < 120, true, detail);
  });

  test("reports an unreadable message rather than throwing on it", () => {
    // A message reaching a DLQ is one whose processing already failed; assuming
    // it parses is exactly the assumption that put it here.
    assert.equal(
      summarizeDeadLetterBatch("sync-batches-dlq", [
        message(null),
        message("not an object"),
        message({ no: "identity" }),
      ]),
      "3 dead-lettered message(s) on sync-batches-dlq (unidentified,unparseable)",
    );
  });
});

describe("handleDeadLetterBatch", () => {
  const batch = (queue: string, messages: ReturnType<typeof message>[]) => ({
    queue,
    messages,
  });

  test("acks every message and records one stale verdict for the batch", async () => {
    const store = db();
    const a = message({ lane: "account-balances", rows: [] });
    const b = message({ lane: "hotkey-alpha", rows: [] });

    await handleDeadLetterBatch(
      batch("sync-batches-dlq", [a, b]),
      store,
      1_780_000_000_000,
      quarantine(),
    );

    assert.deepEqual(a.calls, ["ack"]);
    assert.deepEqual(b.calls, ["ack"]);
    assert.equal(
      store.inserts.length,
      1,
      "one verdict per batch, not per message",
    );
    const [lane, verdict, ageMs, detail, checkedAt] = store.inserts[0]!;
    assert.equal(lane, "sync-batches-dlq");
    assert.equal(verdict, "stale");
    // NOT a number. Nothing here is behind; something here is gone, and any
    // value would be read as lag by every consumer of this table.
    assert.equal(ageMs, null);
    assert.equal(
      detail,
      "2 dead-lettered message(s) on sync-batches-dlq (account-balances,hotkey-alpha)",
    );
    assert.equal(checkedAt, 1_780_000_000_000);
  });

  test("preserves sync payloads even when the alarm record cannot be written", async () => {
    // Alarm storage and payload preservation are separate. A failed alarm
    // write does not prevent acknowledgment of a durably preserved payload.
    const m = message({ lane: "account-balances", rows: [] });
    await handleDeadLetterBatch(
      batch("sync-batches-dlq", [m]),
      {
        prepare() {
          throw new Error("D1 DB is overloaded");
        },
      } as never,
      1,
      quarantine(),
    );
    assert.deepEqual(m.calls, ["ack"]);
  });

  test("retries a failed first preservation and acknowledges the successful suffix", async () => {
    const f = syncDeadLetterKv();
    const health = db();
    const first = message({ lane: "account-balances", rows: [] });
    const suffix = message({ lane: "hotkey-alpha", rows: [] });
    f.hooks.beforePut = (_key, _value, call) => {
      if (call === 1) throw new Error("store unavailable");
    };
    await handleDeadLetterBatch(
      batch("sync-batches-dlq", [first, suffix]),
      health,
      1,
      f.kv,
    );
    assert.deepEqual(first.calls, ["retry"]);
    assert.deepEqual(suffix.calls, ["ack"]);
    assert.equal(f.values.size, 2);
    const custody = [...f.values.values()]
      .map((value) => JSON.parse(value))
      .find((value) => value.kind === "custody");
    assert.equal(custody.message_id, suffix.id);
    assert.equal(health.inserts.length, 1);
    assert.equal(health.inserts[0]![1], "stale");
    assert.equal(health.inserts[0]![2], null);
  });

  test("retries each failed preservation exactly once without retrying successful neighbors", async () => {
    const f = syncDeadLetterKv();
    const messages = Array.from({ length: 5 }, () =>
      message({ lane: "hotkey-alpha", rows: [] }),
    );
    const failed = new Set([messages[0]!.id, messages[2]!.id, messages[3]!.id]);
    f.hooks.beforePut = (_key, value) => {
      if (failed.has(JSON.parse(value).message_id))
        throw new Error("store unavailable");
    };
    await handleDeadLetterBatch(
      batch("sync-batches-dlq", messages),
      undefined,
      1,
      f.kv,
    );
    assert.deepEqual(
      messages.map((m) => m.calls),
      [["retry"], ["ack"], ["retry"], ["retry"], ["ack"]],
    );
    assert.equal(f.values.size, 4);
  });

  test("an acknowledgment failure retries only that preserved message", async () => {
    const f = syncDeadLetterKv();
    const first = message({ lane: "account-balances", rows: [] });
    const suffix = message({ lane: "hotkey-alpha", rows: [] });
    first.ack = () => {
      first.calls.push("ack");
      throw new Error("acknowledgment failed");
    };
    await handleDeadLetterBatch(
      batch("sync-batches-dlq", [first, suffix]),
      undefined,
      1,
      f.kv,
    );
    assert.deepEqual(first.calls, ["ack", "retry"]);
    assert.deepEqual(suffix.calls, ["ack"]);
    assert.equal(f.values.size, 4);
  });

  // #13598: a preservation failure retried its message for 22 hours and said
  // nothing about why. Each failure now leaves one bounded line.
  const notPreserved = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes("was not preserved"));

  test("a failed preservation logs one bounded line with its size and limit, never its payload", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const f = syncDeadLetterKv();
      const marker = "PAYLOAD-MARKER-13598";
      const body = { lane: "nominator-positions", rows: [{ marker }] };
      const failing = message(body);
      const neighbor = message({ lane: "account-balances", rows: [] });
      f.hooks.beforePut = (_key, value) => {
        if (JSON.parse(value).message_id === failing.id)
          throw new Error(`store unavailable\n${"x".repeat(1_000)}`);
      };
      await handleDeadLetterBatch(
        batch("sync-batches-dlq", [failing, neighbor]),
        undefined,
        1,
        f.kv,
      );
      assert.deepEqual(failing.calls, ["retry"]);
      assert.deepEqual(neighbor.calls, ["ack"]);
      const lines = notPreserved(spy);
      assert.equal(lines.length, 1, "once per failure, none for the neighbor");
      const [line] = lines;
      const bytes = new TextEncoder().encode(JSON.stringify(body)).length;
      assert.ok(
        line!.startsWith(
          `dead-letter: sync-batches-dlq message ${failing.id} (attempt 1) ` +
            `was not preserved: ${bytes} byte(s) against a ` +
            `${SYNC_DEAD_LETTER_MAX_BODY_BYTES}-byte limit: store unavailable x`,
        ),
        line,
      );
      assert.equal(line!.includes(marker), false, "the payload never leaks");
      assert.equal(line!.includes("\n"), false, "one line");
      const reason = line!.slice(line!.lastIndexOf("limit: ") + 7);
      assert.equal(reason.length, DEAD_LETTER_PRESERVATION_REASON_MAX);
    } finally {
      spy.mockRestore();
    }
  });

  test("an oversized dead letter names its size against the limit", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const big = message({
        lane: "nominator-positions",
        rows: ["y".repeat(SYNC_DEAD_LETTER_MAX_BODY_BYTES)],
      });
      await handleDeadLetterBatch(
        batch("sync-batches-dlq", [big]),
        undefined,
        1,
        quarantine(),
      );
      assert.deepEqual(big.calls, ["retry"]);
      const lines = notPreserved(spy);
      assert.equal(lines.length, 1);
      const bytes = new TextEncoder().encode(JSON.stringify(big.body)).length;
      assert.ok(bytes > SYNC_DEAD_LETTER_MAX_BODY_BYTES);
      assert.ok(
        lines[0]!.endsWith(
          `${bytes} byte(s) against a ${SYNC_DEAD_LETTER_MAX_BODY_BYTES}-byte ` +
            "limit: Sync dead letter exceeds 128 KiB",
        ),
        lines[0],
      );
      assert.equal(
        lines[0]!.includes("yyyy"),
        false,
        "the payload never leaks",
      );
    } finally {
      spy.mockRestore();
    }
  });

  test("a preserved message whose acknowledgment fails is not logged as unpreserved", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const m = message({ lane: "account-balances", rows: [] });
      m.ack = () => {
        m.calls.push("ack");
        throw new Error("acknowledgment failed");
      };
      await handleDeadLetterBatch(
        batch("sync-batches-dlq", [m]),
        undefined,
        1,
        quarantine(),
      );
      assert.deepEqual(m.calls, ["ack", "retry"]);
      assert.deepEqual(notPreserved(spy), []);
    } finally {
      spy.mockRestore();
    }
  });

  test("the preservation line measures every body shape and never throws", () => {
    const line = (
      message: Parameters<typeof deadLetterPreservationLine>[1],
      error: unknown = new Error("refused"),
    ) => deadLetterPreservationLine("sync-batches-dlq", message, error);
    const limit = `${SYNC_DEAD_LETTER_MAX_BODY_BYTES}-byte limit`;
    // Transport bytes are counted as bytes, as preservation stores them.
    assert.ok(
      line({ id: "a", body: new Uint8Array(5), attempts: 2 }).endsWith(
        `message a (attempt 2) was not preserved: 5 byte(s) against a ${limit}: refused`,
      ),
    );
    assert.ok(
      line({ id: "b", body: new ArrayBuffer(7), attempts: 1 }).includes(
        ": 7 byte(s) against",
      ),
    );
    // A body JSON cannot measure, an absent identity and a non-Error throw
    // still produce the line rather than a second failure.
    assert.equal(
      line({ body: undefined }, "plain"),
      "dead-letter: sync-batches-dlq message unknown (attempt unknown) was not " +
        `preserved: unmeasured byte(s) against a ${limit}: plain`,
    );
    assert.ok(
      line({ id: "c", body: { n: 1n }, attempts: 1 }).includes(
        ": unmeasured byte(s) against",
      ),
    );
    assert.ok(
      line({ id: "d".repeat(300), body: {}, attempts: 1 }).includes(
        `message ${"d".repeat(64)} (attempt 1)`,
      ),
    );
  });

  test("failed retry registrations reject after processing the suffix", async () => {
    const f = syncDeadLetterKv();
    const messages = Array.from({ length: 4 }, () =>
      message({ lane: "hotkey-alpha", rows: [] }),
    );
    const failed = new Set([messages[0]!.id, messages[2]!.id]);
    f.hooks.beforePut = (_key, value) => {
      if (failed.has(JSON.parse(value).message_id))
        throw new Error("store unavailable");
    };
    for (const m of [messages[0]!, messages[2]!])
      m.retry = () => {
        m.calls.push("retry");
        throw new Error("unexpected registration failure");
      };
    await assert.rejects(
      handleDeadLetterBatch(
        batch("sync-batches-dlq", messages),
        undefined,
        1,
        f.kv,
      ),
      (error: unknown) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors.length, 2);
        assert.equal(
          error.message,
          "Sync dead letter retries could not be registered",
        );
        for (const entry of error.errors)
          assert.equal(
            entry.message,
            "Sync dead letter retry was not registered",
          );
        assert.deepEqual(messages[3]!.calls, ["ack"]);
        return true;
      },
    );
    assert.deepEqual(
      messages.map((m) => m.calls),
      [["retry"], ["ack"], ["retry"], ["ack"]],
    );
    assert.equal(f.values.size, 4);
  });

  test("other dead-letter queues retain their acknowledgment failure policy", async () => {
    const first = message({ subscription_id: "sub_a" });
    const suffix = message({ subscription_id: "sub_b" });
    first.ack = () => {
      first.calls.push("ack");
      throw new Error("acknowledgment failed");
    };
    await assert.rejects(
      handleDeadLetterBatch(
        batch("webhook-deliveries-dlq", [first, suffix]),
        undefined,
      ),
      /acknowledgment failed/,
    );
    assert.deepEqual(first.calls, ["ack"]);
    assert.deepEqual(suffix.calls, []);
  });

  test("acks with no database bound at all", async () => {
    const m = message({ subscription_id: "sub_a" });
    await handleDeadLetterBatch(
      batch("webhook-deliveries-dlq", [m]),
      undefined,
    );
    assert.deepEqual(m.calls, ["ack"]);
  });

  test("records under the queue's own lane, so the two DLQs alarm separately", async () => {
    const store = db();
    await handleDeadLetterBatch(
      batch("webhook-deliveries-dlq", [message({ subscription_id: "sub_a" })]),
      store,
      1,
    );
    assert.equal(store.inserts[0]![0], "webhook-deliveries-dlq");
  });

  test("an empty dead-letter batch writes a verdict rather than nothing", async () => {
    // Queues can deliver an empty batch on a timeout boundary. Recording it is
    // harmless and keeps the lane's cadence honest for lane-alarm, which
    // measures silence against a lane's OWN observed interval.
    const store = db();
    const detail = await handleDeadLetterBatch(
      batch("sync-batches-dlq", []),
      store,
      1,
    );
    assert.equal(detail, "0 dead-lettered message(s) on sync-batches-dlq ()");
    assert.equal(store.inserts.length, 1);
  });
});

// ---- naming the subject (#10777) ----
//
// The summariser read `lane ?? subscription_id`, which covers sync-batches and
// webhook-deliveries and nothing else. #10715/#10739 then added three queues
// whose bodies carry none of them, and all three reported `(unidentified)` --
// a dead-letter verdict that says something was lost and cannot say what.
// Measured in production 2026-08-11: "2 dead-lettered message(s) on
// revenue-probes-dlq (unidentified)", with the two surface_ids sitting unread.
describe("the summary names the subject on every live queue", () => {
  const CASES: [string, string, Record<string, unknown>, string][] = [
    ["sync-batches-dlq", "lane", { lane: "neurons" }, "neurons"],
    [
      "webhook-deliveries-dlq",
      "subscription_id",
      { subscription_id: "sub_a" },
      "sub_a",
    ],
    // ONE DLQ, FOUR PAYLOAD SHAPES (#10894). The probe lanes share a queue, so
    // the same dead letter carries netuids, origins and surface_ids depending
    // on which lane lost the message -- and `summarizeDeadLetterBatch` has to
    // name all of them. Four cases against one queue is stricter than the three
    // separate queues were: each of those only ever had to name its own shape.
    [
      "probe-jobs-dlq",
      "netuid",
      { job_type: "attribution-sweep", netuid: 64 },
      "attribution-sweep netuid=64",
    ],
    [
      "probe-jobs-dlq",
      "origin",
      { job_type: "origin-reachability", origin: "https://example.com" },
      "origin-reachability https://example.com",
    ],
    [
      "probe-jobs-dlq",
      "surface_id",
      { job_type: "revenue-probe", surface_id: "sn-64-api" },
      "revenue-probe sn-64-api",
    ],
    [
      "probe-jobs-dlq",
      "netuid (compute)",
      { job_type: "compute-declaration", netuid: 3 },
      "compute-declaration netuid=3",
    ],
  ];

  for (const [queue, key, body, expected] of CASES) {
    test(`${queue} is named by its ${key}`, () => {
      const line = summarizeDeadLetterBatch(queue, [{ body }]);
      assert.match(
        line,
        new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      );
      assert.ok(
        !line.includes("unidentified"),
        `${queue} still reports unidentified, which is the bug`,
      );
    });
  }

  test("EVERY declared dead-letter queue has a case above", () => {
    // The gate. A queue added to DEAD_LETTER_LANES without a subject key would
    // otherwise report `unidentified` in production and pass every test here.
    const covered = new Set(CASES.map(([q]) => q));
    const declared = Object.keys(DEAD_LETTER_LANES);
    assert.deepEqual(
      declared.filter((q) => !covered.has(q)),
      [],
      "a dead-letter queue with no case here is one nobody has checked can " +
        "name its own subject",
    );
  });

  // THE AMBIGUITY ONE QUEUE CREATED. Before #10894 the queue name WAS the lane,
  // so a bare `netuid=29` needed no qualifier. Now `SweepMessage` and
  // `ComputeDeclarationMessage` both carry a netuid and nothing else the
  // subject reader recognises, so the same string can come from either lane.
  //
  // Measured 2026-08-15: `probe-jobs-dlq` reported
  // `(netuid=108,netuid=29)`. Those were compute-declaration reads, and the
  // only way to tell was noticing the pair matched the two subnets whose
  // `compute_declarations` rows were missing.
  test("the same netuid from two lanes is two distinguishable subjects", () => {
    const line = summarizeDeadLetterBatch("probe-jobs-dlq", [
      { body: { job_type: "attribution-sweep", netuid: 29 } },
      { body: { job_type: "compute-declaration", netuid: 29 } },
    ]);
    assert.match(line, /attribution-sweep netuid=29/);
    assert.match(line, /compute-declaration netuid=29/);
    // Two subjects, not one deduplicated to a single `netuid=29`.
    assert.match(line, /2 dead-lettered message\(s\)/);
  });

  test("an UNRECOGNISED job_type is dropped, not echoed", () => {
    // The body is a queue message -- untrusted input that lands in a log line
    // and a `lane_health.detail` column. Only a declared job type is echoed;
    // `declineUnknownProbeJobs` already reports the unknown case as its own
    // finding, so nothing is lost by refusing to print it here.
    const line = summarizeDeadLetterBatch("probe-jobs-dlq", [
      { body: { job_type: "'; DROP TABLE lane_health; --", netuid: 7 } },
    ]);
    assert.match(line, /netuid=7/);
    assert.doesNotMatch(line, /DROP TABLE/);
  });

  test("a message with no job_type keeps its bare subject", () => {
    // `sync-batches` and `webhook-deliveries` are not probe jobs and carry no
    // discriminator. Qualifying only what is qualified keeps their verdicts
    // exactly as they were.
    const line = summarizeDeadLetterBatch("sync-batches-dlq", [
      { body: { lane: "neurons" } },
    ]);
    assert.match(line, /\(neurons\)/);
  });

  test("netuid 0 is a subject, not a missing one", () => {
    // Root. A falsy-number check would have dropped it, and netuid 0 is the
    // one subnet where a silent drop is least acceptable.
    const line = summarizeDeadLetterBatch("attribution-sweeps-dlq", [
      { body: { netuid: 0 } },
    ]);
    assert.match(line, /netuid=0/);
  });

  test("a non-finite number is not a subject", () => {
    const line = summarizeDeadLetterBatch("attribution-sweeps-dlq", [
      { body: { netuid: Number.NaN } },
    ]);
    assert.match(line, /unidentified/);
  });

  test("a body naming none of the keys is honestly unidentified", () => {
    const line = summarizeDeadLetterBatch("revenue-probes-dlq", [
      { body: { something_else: "x" } },
    ]);
    assert.match(line, /\(unidentified\)/);
  });

  test("the first matching key wins, in declared order", () => {
    const line = summarizeDeadLetterBatch("sync-batches-dlq", [
      { body: { lane: "neurons", surface_id: "sn-1" } },
    ]);
    assert.match(line, /\(neurons\)/);
  });

  test("distinct subjects are capped, and the remainder is counted", () => {
    // The string lands in a log line and lane_health.detail; a batch is up to
    // 100 messages. Naming a hundred netuids there is the dump this function
    // exists to avoid.
    const messages = Array.from({ length: 40 }, (_, i) => ({
      body: { surface_id: `sn-${String(i).padStart(3, "0")}` },
    }));
    const line = summarizeDeadLetterBatch("revenue-probes-dlq", messages);
    assert.match(line, /\+28 more/);
    assert.match(line, /^40 dead-lettered message\(s\)/);
    assert.ok(line.length < 400, "the detail column must stay readable");
  });

  test("exactly the cap names everything, with no remainder clause", () => {
    const messages = Array.from(
      { length: DEAD_LETTER_MAX_NAMED_SUBJECTS },
      (_, i) => ({ body: { surface_id: `sn-${i}` } }),
    );
    const line = summarizeDeadLetterBatch("revenue-probes-dlq", messages);
    assert.ok(!line.includes("more"), "no remainder when nothing remains");
  });

  test("repeated subjects collapse rather than counting toward the cap", () => {
    const messages = Array.from({ length: 30 }, () => ({
      body: { surface_id: "sn-64-api" },
    }));
    const line = summarizeDeadLetterBatch("revenue-probes-dlq", messages);
    assert.equal(
      line,
      "30 dead-lettered message(s) on revenue-probes-dlq (sn-64-api)",
    );
  });
});
