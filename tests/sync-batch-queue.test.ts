// The bulk sync path's queue contract (metagraphed-infra#347).
//
// The rule worth testing here is the DISPOSITION one: retry the transient,
// reject the impossible. A DLQ is only useful if it holds messages that might
// yet succeed; filling it with messages that could never parse turns it into a
// second log nobody reads.
//
// The validator is also the last line before a WRITE, which is why its lane
// field is an allowlist -- unlike the health sink's, which is deliberately
// permissive so a brand-new lane can report on its first run. An unrecognised
// lane here means an unrecognised table, and guessing is worse than
// dead-lettering.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  classifySyncBatch,
  enqueueSyncBatch,
  packMultiFamilyMessage,
  packSyncBatchMessages,
  syncBatchRowCount,
  syncBatchRows,
  QUEUE_MESSAGE_MAX_BYTES,
  SYNC_BATCH_LANES,
  SYNC_BATCH_MAX_BYTES,
  SYNC_BATCH_MAX_KEY_GROUP_ROWS,
  SYNC_BATCH_MAX_ROWS,
  passTallyFor,
  PRUNING_LANE_KEYS,
  PRUNING_LANES,
  QUEUE_INELIGIBLE_LANES,
  syncLaneUsesQueue,
  validSyncBatchMessage,
  writeSyncBatch,
} from "../src/sync-batch-queue.ts";
import { decompressSyncBatchMessage } from "../src/sync-batch-compress.ts";

const OK = {
  lane: "subnet-hyperparams",
  captured_at: 1_785_970_245_474,
  pass_total: 46_998,
  rows: [{ hotkey: "5A", netuid: 7, total_alpha: 1.5, captured_at: 1 }],
};

describe("validSyncBatchMessage", () => {
  test("accepts a well-formed chunk, with or without a declared pass", () => {
    assert.equal(validSyncBatchMessage(OK), true);
    const { pass_total: _drop, ...noDeclaration } = OK;
    assert.equal(validSyncBatchMessage(noDeclaration), true);
  });

  test("rejects a lane it would not know where to write", () => {
    // An allowlist on purpose: this validator guards a WRITE. An unrecognised
    // lane means an unrecognised table, and a guess is worse than a DLQ entry.
    assert.equal(validSyncBatchMessage({ ...OK, lane: "brand-new" }), false);
    for (const lane of SYNC_BATCH_LANES) {
      // A pruning lane additionally has to assert key-completeness; see below.
      const extra = PRUNING_LANES.includes(lane) ? { key_complete: true } : {};
      assert.equal(
        validSyncBatchMessage({ ...OK, ...extra, lane }),
        true,
        lane,
      );
    }
  });

  test("rejects a pass_total smaller than the chunk it arrived with", () => {
    // Same check the HTTP sink makes. A declaration under the delivered count
    // is incoherent, and trusting it would mark a pass complete early.
    assert.equal(
      validSyncBatchMessage({ ...OK, pass_total: 0, rows: OK.rows }),
      false,
    );
    assert.equal(
      validSyncBatchMessage({
        ...OK,
        pass_total: 1,
        rows: [OK.rows[0]!, OK.rows[0]!],
      }),
      false,
    );
  });

  test("rejects empty and oversized batches", () => {
    assert.equal(validSyncBatchMessage({ ...OK, rows: [] }), false);
    assert.equal(
      validSyncBatchMessage({
        ...OK,
        pass_total: SYNC_BATCH_MAX_ROWS + 1,
        rows: Array.from({ length: SYNC_BATCH_MAX_ROWS + 1 }, () => ({})),
      }),
      false,
    );
  });

  test("one key's hoisted group answers to the key-group bound, not the sanity bound", () => {
    // nominator-positions' largest coldkey held 7,968 positions on 2026-12-01.
    // Its message holds one key by construction, so refusing it as "oversized"
    // dropped the whole coldkey as malformed.
    const group = (n: number) => ({
      lane: "neurons",
      captured_at: 1_796_090_520_000,
      key_complete: true,
      key_column: "netuid",
      key_value: `5${"C".repeat(47)}`,
      rows: Array.from({ length: n }, (_, i) => ({
        hotkey: `5${String(i).padStart(47, "H")}`,
        uid: i % 129,
        share_fraction: 0.5,
        captured_at: 1_796_090_520_000,
      })),
    });
    assert.equal(validSyncBatchMessage(group(SYNC_BATCH_MAX_ROWS + 1)), true);
    assert.equal(validSyncBatchMessage(group(7_968)), true);
    assert.equal(
      validSyncBatchMessage(group(SYNC_BATCH_MAX_KEY_GROUP_ROWS + 1)),
      false,
      "the key-group bound still binds",
    );
    // The same rows WITHOUT a hoisted key are not one key's group, and keep the
    // sanity bound.
    const {
      key_column: _c,
      key_value: _v,
      ...unkeyed
    } = group(SYNC_BATCH_MAX_ROWS + 1);
    assert.equal(
      validSyncBatchMessage({
        ...unkeyed,
        rows: unkeyed.rows.map((row) => ({ ...row, netuid: _v })),
      }),
      false,
    );
    // And a hoisted key cannot buy the wider bound on a lane that does not prune.
    assert.equal(
      validSyncBatchMessage({
        ...group(SYNC_BATCH_MAX_ROWS + 1),
        lane: "subnet-hyperparams",
        key_column: "hotkey",
      }),
      false,
    );
  });

  test("rejects a captured_at that could not key a pass", () => {
    // The completeness contract keys on this stamp. A zero or fractional value
    // would create a pass nothing can ever close.
    for (const bad of [0, -1, 1.5, "now", null, undefined]) {
      assert.equal(
        validSyncBatchMessage({ ...OK, captured_at: bad }),
        false,
        String(bad),
      );
    }
  });

  test("rejects shapes that are not messages at all", () => {
    for (const bad of [
      null,
      undefined,
      42,
      "msg",
      [],
      { lane: "subnet-hyperparams" },
    ]) {
      assert.equal(validSyncBatchMessage(bad), false, JSON.stringify(bad));
    }
  });

  test("rejects rows that are not objects", () => {
    assert.equal(validSyncBatchMessage({ ...OK, rows: [1, 2] }), false);
    assert.equal(validSyncBatchMessage({ ...OK, rows: [null] }), false);
  });
});

describe("classifySyncBatch", () => {
  test("splits a mixed batch without losing a message", () => {
    const { valid, invalid } = classifySyncBatch([
      { body: OK },
      { body: { ...OK, lane: "nonsense" } },
      { body: OK },
      { body: null },
    ]);
    assert.equal(valid.length, 2);
    assert.equal(invalid, 2);
    assert.equal(valid.length + invalid, 4, "every message is accounted for");
  });

  test("an all-valid batch reports no rejects", () => {
    const { valid, invalid } = classifySyncBatch([{ body: OK }, { body: OK }]);
    assert.equal(valid.length, 2);
    assert.equal(invalid, 0);
  });

  test("an empty batch is not an error", () => {
    // Queues can deliver an empty batch on a timeout boundary; treating that as
    // a failure would retry nothing, forever.
    assert.deepEqual(classifySyncBatch([]), { valid: [], invalid: 0 });
  });

  test("accepts a readonly batch, as the runtime delivers it", () => {
    // MessageBatch.messages is readonly; a signature requiring a mutable array
    // forces a cast at the call site, which is where a real type error would
    // then hide.
    const frozen = Object.freeze([Object.freeze({ body: OK })]);
    assert.equal(classifySyncBatch(frozen).valid.length, 1);
  });
});

describe("syncLaneUsesQueue", () => {
  const bound = { SYNC_BATCHES: {} };

  test("off without the binding, whatever the flag says", () => {
    // A lane cannot be routed to a queue that is not bound, and reading the
    // flag alone would send it nowhere.
    assert.equal(
      syncLaneUsesQueue(
        { SYNC_QUEUE_LANES: "subnet-hyperparams" },
        "subnet-hyperparams",
      ),
      false,
    );
  });

  test("off when the flag is absent, so an un-opted deployment is unchanged", () => {
    assert.equal(syncLaneUsesQueue(bound, "subnet-hyperparams"), false);
  });

  test("selects per lane, so a cutover is one lane at a time", () => {
    const env = { ...bound, SYNC_QUEUE_LANES: "subnet-hyperparams" };
    assert.equal(syncLaneUsesQueue(env, "subnet-hyperparams"), true);
    assert.equal(syncLaneUsesQueue(env, "account-identity"), false);
  });

  test("tolerates spacing in the list", () => {
    const env = {
      ...bound,
      SYNC_QUEUE_LANES: " subnet-hyperparams , neurons ",
    };
    assert.equal(syncLaneUsesQueue(env, "subnet-hyperparams"), true);
    assert.equal(syncLaneUsesQueue(env, "neurons"), true);
  });

  test("refuses a lane that cannot fit the transport, even when named", () => {
    // THE ONE-WORD MISTAKE THIS CLOSES (metagraphed-infra#359). chain-detail's
    // indivisible unit is one block -- its four families travel together so a
    // block and its extrinsics cannot land apart -- and one block measures
    // ~301 KiB against a 128 KiB cap. No producer setting reaches that.
    //
    // Without the guard, adding the word to SYNC_QUEUE_LANES turns every tick
    // into a 502 from an oversize send(), and the producer advances its cursor
    // only on a POST that succeeded -- so the lane does not degrade, it WEDGES,
    // retrying the same oversized batch forever.
    assert.equal(
      syncLaneUsesQueue(
        { ...bound, SYNC_QUEUE_LANES: "chain-detail,subnet-hyperparams" },
        "chain-detail",
      ),
      false,
    );
    // And it refuses only that lane -- a co-named healthy one still routes.
    assert.equal(
      syncLaneUsesQueue(
        { ...bound, SYNC_QUEUE_LANES: "chain-detail,subnet-hyperparams" },
        "subnet-hyperparams",
      ),
      true,
    );
  });

  test("every ineligible lane carries a reason, and is a real lane", () => {
    // The reason is what a future reader needs in order to decide whether the
    // constraint still holds; an entry without one is a decision nobody can
    // revisit. And a typo'd lane name would silently guard nothing.
    for (const [lane, reason] of Object.entries(QUEUE_INELIGIBLE_LANES)) {
      assert.equal(SYNC_BATCH_LANES.includes(lane as never), true, lane);
      assert.equal(reason.length > 40, true, `${lane} needs a real reason`);
    }
  });
});

describe("passTallyFor", () => {
  test("is null when the producer declared nothing", () => {
    // Inventing a total would mark an unproven load complete -- the exact lie
    // the completeness gate exists to prevent.
    const { pass_total: _d, ...noDecl } = OK;
    assert.equal(passTallyFor(noDecl as never, 1), null);
  });

  test("counts THIS chunk's rows against the whole pass", () => {
    const tally = passTallyFor(OK as never, 12345)!;
    assert.equal(tally.expectedRows, 46_998);
    assert.equal(tally.receivedRows, OK.rows.length);
    assert.equal(tally.capturedAt, OK.captured_at);
    assert.equal(tally.nowMs, 12345);
  });
});

describe("writeSyncBatch", () => {
  test("routes a message to its lane's writer", async () => {
    const seen: { rows: number; expected?: number }[] = [];
    await writeSyncBatch(
      OK as never,
      {
        "subnet-hyperparams": async (rows, pass) => {
          seen.push({ rows: rows.length, expected: pass?.expectedRows });
        },
      },
      1,
    );
    assert.deepEqual(seen, [{ rows: 1, expected: 46_998 }]);
  });

  test("throws when a lane has no writer, rather than skipping it", async () => {
    // A silently skipped lane is a pass that never completes -- rows vanish and
    // received_rows never reaches expected_rows, so the gate stays shut forever
    // with nothing explaining why.
    await assert.rejects(
      () => writeSyncBatch(OK as never, {}, 1),
      /no writer for lane subnet-hyperparams/,
    );
  });

  test("tally arrival order does not change the outcome", async () => {
    // The queue permits reordering and concurrency guarantees it. received_rows
    // accumulates and completed_at is stamped by whichever write closes the
    // gap, so the accounting is commutative -- which is what made it safe to
    // move off an ordered HTTP sequence at all.
    const totals: number[] = [];
    const writers = {
      "subnet-hyperparams": async (rows: Record<string, unknown>[]) => {
        totals.push(rows.length);
      },
    };
    const a = { ...OK, rows: [OK.rows[0]!] };
    const b = { ...OK, rows: [OK.rows[0]!, OK.rows[0]!] };
    await writeSyncBatch(b as never, writers, 1);
    await writeSyncBatch(a as never, writers, 1);
    assert.equal(
      totals.reduce((x, y) => x + y, 0),
      3,
      "the sum is order-independent",
    );
  });
});

describe("pruning lanes must declare key-completeness", () => {
  const positions = {
    lane: "neurons",
    captured_at: 1_785_990_000_000,
    rows: [{ coldkey: "5C", hotkey: "5H", netuid: 7, captured_at: 1 }],
  };

  test("rejects a pruning lane's chunk that does not claim completeness", () => {
    // THE DATA-LOSS CASE. nominator_positions' write DELETES a coldkey's rows
    // older than the max captured_at it just saw for that coldkey. Computed
    // from a partial chunk, that deletes rows the chunk did not carry -- and no
    // retry undoes a delete. Refusing beats pruning on trust.
    assert.equal(validSyncBatchMessage(positions), false);
    assert.equal(
      validSyncBatchMessage({ ...positions, key_complete: false }),
      false,
    );
  });

  test("accepts it once the producer asserts completeness", () => {
    assert.equal(
      validSyncBatchMessage({ ...positions, key_complete: true }),
      true,
    );
  });

  test("non-pruning lanes are unaffected", () => {
    // Only a pruning write can delete what a chunk did not carry, so requiring
    // the flag everywhere would be ceremony that teaches people to set it
    // reflexively -- which is how a real guarantee becomes a habit.
    assert.equal(validSyncBatchMessage(OK), true);
    assert.equal(PRUNING_LANES.includes("subnet-hyperparams"), false);
    assert.equal(PRUNING_LANES.includes("neurons"), true);
    // nominator-positions pruned per coldkey until it retired (MET-7467).
    assert.equal(PRUNING_LANES.includes("nominator-positions"), false);
  });
});

// --- The transport's size cap (metagraphed-infra#360) ------------------------
//
// The bug this section exists for did not look like a bug. `send()` was handed
// the whole posted chunk, the producers chunk at 25,000 rows, and a Queues
// message is capped at 128 KB -- so every enqueue threw, the route returned 502,
// and the producer read that as a transient network fault and retried into it.
// A cut-over lane did not degrade. It stopped, wearing the costume of a flaky
// one, and both lanes sat at zero completed passes until someone compared a
// deploy timestamp against a pass table.
//
// So the tests that matter here are the ones that would have caught it: pack a
// realistically-shaped chunk at the real producer size and assert the RESULT
// fits the real cap.
const ss58 = (n: number) => `5${String(n).padStart(47, "D")}`;

/** A chunk shaped like the real thing: 25,000 rows is `CHUNK_SIZE` in both
 * `hotkey_alpha.rs` and `account_balances.rs`, and the ss58 is what makes a row
 * 127.6 bytes rather than the 30 a toy fixture would be. */
const realisticChunk = (n: number, capturedAt = 1_785_970_245_474) =>
  Array.from({ length: n }, (_, i) => ({
    hotkey: ss58(i),
    netuid: i % 129,
    total_alpha: 1234.56789012 + i,
    captured_at: capturedAt,
  }));

describe("packSyncBatchMessages", () => {
  test("a real 25,000-row chunk becomes messages that each fit the cap", () => {
    const rows = realisticChunk(25_000);

    // THE FIXTURE MUST BE ABLE TO FAIL. If one message could hold this chunk
    // the rest of the test proves nothing, so assert first that the payload
    // really is over the cap -- this is the measurement the bug turned on.
    const unsplit = JSON.stringify({
      lane: "subnet-hyperparams",
      captured_at: 1_785_970_245_474,
      pass_total: 47_032,
      rows,
    }).length;
    assert.equal(unsplit > QUEUE_MESSAGE_MAX_BYTES * 20, true);

    const messages = packSyncBatchMessages({
      lane: "subnet-hyperparams",
      capturedAt: 1_785_970_245_474,
      passTotal: 47_032,
      rows,
    });

    assert.equal(messages.length > 1, true);
    for (const message of messages) {
      assert.equal(
        JSON.stringify(message).length <= QUEUE_MESSAGE_MAX_BYTES,
        true,
      );
      // Every message is independently valid, or the consumer acks it and the
      // rows vanish -- a malformed message is not retried.
      assert.equal(validSyncBatchMessage(message), true);
    }
  });

  test("loses no row and reorders none, so the tally still sums", () => {
    const rows = realisticChunk(5_000);
    const messages = packSyncBatchMessages({
      lane: "subnet-hyperparams",
      capturedAt: 1_785_970_245_474,
      passTotal: 47_032,
      rows,
    });
    const flat = messages.flatMap((m) => m.rows);
    assert.equal(flat.length, rows.length);
    assert.deepEqual(flat, rows);
    // The declaration rides on every message, exactly as it rides on every
    // POSTed chunk -- `received_rows` accumulates against one `pass_total`.
    for (const m of messages) assert.equal(m.pass_total, 47_032);
  });

  test("carries no pass declaration when the producer made none", () => {
    const messages = packSyncBatchMessages({
      lane: "subnet-hyperparams",
      capturedAt: 1_785_970_245_474,
      rows: realisticChunk(10),
    });
    assert.equal(messages.length, 1);
    assert.equal("pass_total" in messages[0]!, false);
  });

  test("returns nothing for an empty chunk rather than an empty message", () => {
    // An empty message fails the validator, so emitting one would put a
    // guaranteed reject on the queue.
    assert.deepEqual(
      packSyncBatchMessages({
        lane: "subnet-hyperparams",
        capturedAt: 1,
        rows: [],
      }),
      [],
    );
  });

  test("refuses to emit a message over the transport cap", () => {
    // The last line of defence, and the one whose absence cost two stopped
    // lanes. It fires when the budget itself is wrong -- raise
    // SYNC_BATCH_MAX_BYTES above the platform cap and the packer must refuse
    // rather than hand `send()` something it will reject.
    assert.throws(
      () =>
        packSyncBatchMessages({
          lane: "subnet-hyperparams",
          capturedAt: 1_785_970_245_474,
          rows: realisticChunk(25_000),
          maxBytes: QUEUE_MESSAGE_MAX_BYTES * 100,
        }),
      /over the \d+-byte transport cap/,
    );
  });

  test("a group over the BUDGET but under the cap goes alone, not thrown", () => {
    // metagraphed-infra#355. `maxBytes` decides when to stop COMBINING groups;
    // a group that exceeds it alone cannot be combined with anything, but can
    // still BE a message -- the only real limit on one message is the transport
    // cap. Conflating the two made nominator-positions' largest coldkey (722
    // positions, ~108 KB against a 96 KB budget) unpackable, and the lane 502'd
    // on its first tick.
    const messages = packSyncBatchMessages({
      lane: "subnet-hyperparams",
      capturedAt: 1,
      rows: [{ blob: "x".repeat(5_000) }, { small: 1 }],
      maxBytes: 1_024,
    });
    assert.equal(messages.length, 2, "the big row got its own message");
    assert.equal(messages[0]!.rows.length, 1);
    assert.equal(messages[1]!.rows.length, 1);
    // And it is still a valid, deliverable message.
    assert.equal(
      JSON.stringify(messages[0]).length <= QUEUE_MESSAGE_MAX_BYTES,
      true,
    );
  });

  test("a group over the TRANSPORT CAP still throws, rather than splitting", () => {
    // The cap is the one limit that cannot be negotiated. A group this large
    // is a producer-side problem, and the error says so instead of the packer
    // quietly breaking key_complete to make it fit.
    assert.throws(
      () =>
        packSyncBatchMessages({
          lane: "subnet-hyperparams",
          capturedAt: 1,
          rows: [{ blob: "x".repeat(QUEUE_MESSAGE_MAX_BYTES + 1_000) }],
        }),
      /over the \d+-byte transport cap/,
    );
  });

  test("a real 722-position coldkey packs, which is the case that broke", () => {
    // The measured shape: the retired nominator-positions lane's largest
    // coldkey, carried here as one neurons key group of the same byte size
    // (~182 bytes a row, so 722 of them is ~131 KB: over the cap until the
    // key is hoisted).
    const coldkey = `5${"C".repeat(47)}`;
    const rows = Array.from({ length: 722 }, (_, i) => ({
      netuid: coldkey,
      hotkey: `5${String(i).padStart(47, "H")}`,
      uid: i % 129,
      stake_tao: 1234.56789 + i,
      captured_at: 1_785_970_245_474,
    }));
    // 722 x 200 bytes is ~141 KB -- over the 128 KB cap -- so this only fits
    // because the coldkey is hoisted off the rows.
    const messages = packSyncBatchMessages({
      lane: "neurons",
      capturedAt: 1_785_970_245_474,
      rows,
    });
    assert.equal(messages.length, 1, "one coldkey, one message");
    assert.equal(messages[0]!.rows.length, 722, "not one row dropped");
    assert.equal(messages[0]!.key_complete, true);
    assert.equal(messages[0]!.key_column, "netuid", "the key was hoisted");
    assert.equal(messages[0]!.key_value, coldkey);
    // Hoisted means ABSENT from the rows -- two copies could disagree.
    assert.equal("netuid" in messages[0]!.rows[0]!, false);
    assert.equal(
      JSON.stringify(messages[0]).length <= QUEUE_MESSAGE_MAX_BYTES,
      true,
      "and the whole point: it now fits",
    );
    assert.equal(validSyncBatchMessage(messages[0]), true);

    // The consumer sees whole rows again, so the writer and its prune map are
    // untouched by the wire encoding.
    const rebuilt = syncBatchRows(messages[0]!);
    assert.equal(rebuilt.length, 722);
    assert.equal(rebuilt[0]!.netuid, coldkey);
    assert.deepEqual(rebuilt[0], rows[0]);
  });

  test("a message with no rows reads as no rows, not as a crash", () => {
    // A multi-family message has `families` and no `rows`, and never reaches
    // here -- writeSyncBatch hands it to the family writer first. The fallback
    // exists because the SAME missing field, read directly, crashed the
    // consumer's batch log (metagraphed-infra#359): every read of `rows` now
    // goes through a helper that survives its absence, and empty is the
    // harmless answer -- a writer given nothing writes nothing.
    assert.deepEqual(
      syncBatchRows({ lane: "chain-detail", captured_at: 1, families: {} }),
      [],
    );
  });

  test("a hoisted key is refused if the rows still carry it", () => {
    // Two copies of one value can disagree, and the consumer would have to pick.
    assert.equal(
      validSyncBatchMessage({
        lane: "neurons",
        captured_at: 1,
        key_complete: true,
        key_column: "netuid",
        key_value: "5A",
        rows: [{ netuid: "5B", uid: 1 }],
      }),
      false,
    );
  });

  test("a hoisted key is refused on a lane that does not prune", () => {
    // It is the PRUNE key that is constant across a group. Nothing else is.
    assert.equal(
      validSyncBatchMessage({
        lane: "subnet-hyperparams",
        captured_at: 1,
        key_column: "hotkey",
        key_value: "5A",
        rows: [{ netuid: 1 }],
      }),
      false,
    );
  });

  test("a hoisted key must name the lane's OWN prune column", () => {
    assert.equal(
      validSyncBatchMessage({
        lane: "neurons",
        captured_at: 1,
        key_complete: true,
        key_column: "hotkey",
        key_value: "5A",
        rows: [{ uid: 1 }],
      }),
      false,
    );
  });

  test("splits on the row ceiling too, not only on bytes", () => {
    // Tiny rows: the byte budget would never trigger, so this isolates the
    // row-count bound.
    const rows = Array.from({ length: 20 }, (_, i) => ({ i }));
    const messages = packSyncBatchMessages({
      lane: "subnet-hyperparams",
      capturedAt: 1,
      rows,
      maxRows: 7,
    });
    assert.deepEqual(
      messages.map((m) => m.rows.length),
      [7, 7, 6],
    );
  });
});

describe("packSyncBatchMessages: the pruning lanes", () => {
  // A pruning lane DELETES rows for a key older than the newest captured_at it
  // saw for that key. Applied to a message holding only some of a key's rows,
  // that deletes rows the message never carried -- and no retry undoes a
  // delete. So the packer may never split a key. The measured shapes below are
  // the retired nominator-positions lane's coldkeys (MET-7467), carried on the
  // one pruning lane left, `neurons`, keyed by its prune column.
  const positions = (coldkeys: number, per: number) =>
    Array.from({ length: coldkeys * per }, (_, i) => ({
      netuid: ss58(Math.floor(i / per)),
      hotkey: ss58(1000 + (i % per)),
      uid: i % 129,
      alpha: 1234.5678 + i,
      captured_at: 1_785_970_245_474,
    }));

  test("never splits a coldkey across messages", () => {
    const rows = positions(400, 30);
    const messages = packSyncBatchMessages({
      lane: "neurons",
      capturedAt: 1_785_970_245_474,
      rows,
    });

    // More than one message, or the grouping was never exercised.
    assert.equal(messages.length > 1, true);

    const seen = new Map<string, number>();
    for (const [index, message] of messages.entries()) {
      for (const row of message.rows) {
        const key = row.netuid as string;
        const previous = seen.get(key);
        // Every row for a coldkey must sit in the SAME message.
        if (previous !== undefined) assert.equal(previous, index);
        else seen.set(key, index);
      }
    }
    assert.equal(seen.size, 400);
  });

  test("asserts key_complete on every message, because it made it true", () => {
    const messages = packSyncBatchMessages({
      lane: "neurons",
      capturedAt: 1_785_970_245_474,
      rows: positions(50, 10),
    });
    for (const message of messages) {
      assert.equal(message.key_complete, true);
      assert.equal(validSyncBatchMessage(message), true);
    }
  });

  test("does not claim key_complete for a lane that does not prune", () => {
    // The flag is a claim about a property. A lane that never deletes has no
    // such property, and asserting it anyway would make the field meaningless
    // the day a third lane reads it.
    const [message] = packSyncBatchMessages({
      lane: "subnet-hyperparams",
      capturedAt: 1,
      rows: realisticChunk(3),
    });
    assert.equal("key_complete" in message!, false);
  });

  test("keeps a coldkey too large for one message whole, never splitting it", () => {
    // Splitting would silently reintroduce the deletion the guard exists to
    // stop, on a lane whose failure mode is lost rows. The group goes whole and
    // hoisted, over the cap, and the sender measures it again compressed.
    const rows = positions(1, 2_000);
    const messages = packSyncBatchMessages({
      lane: "neurons",
      capturedAt: 1,
      rows,
      maxBytes: 4_096,
    });
    assert.equal(messages.length, 1, "one coldkey, one message");
    assert.equal(messages[0]!.rows.length, rows.length);
    assert.equal(messages[0]!.key_complete, true);
    assert.equal(messages[0]!.key_column, "netuid");
    // The fixture must be over the cap, or this proves nothing about it.
    assert.ok(JSON.stringify(messages[0]).length > QUEUE_MESSAGE_MAX_BYTES);
    assert.equal(validSyncBatchMessage(messages[0]), true);
  });

  test("a coldkey over the row bound goes alone and hoisted, so the consumer admits it", () => {
    // Under the byte budget, over `maxRows`: it cannot be combined and cannot be
    // split, and only a hoisted key tells the consumer it is one key's group.
    const messages = packSyncBatchMessages({
      lane: "neurons",
      capturedAt: 1,
      rows: [
        ...positions(1, 50),
        ...positions(3, 2).map((row, i) => ({
          ...row,
          netuid: ss58(900 + Math.floor(i / 2)),
        })),
      ],
      maxRows: 10,
    });
    const big = messages.filter((m) => m.rows.length === 50);
    assert.equal(big.length, 1, "the 50-row coldkey stayed whole");
    assert.equal(big[0]!.key_column, "netuid");
    assert.equal(big[0]!.key_value, ss58(0));
    assert.equal(
      messages.reduce((n, m) => n + m.rows.length, 0),
      56,
      "not one row dropped",
    );
  });

  test("throws if a pruning lane has no declared key column", () => {
    // Reachable because the two lists are separate on purpose: a lane can have
    // a known prune key before its producer asserts key-completeness (`neurons`
    // today, metagraphed-infra#357), so "in PRUNING_LANES, absent from the key
    // map" is a state the code can really be in. Emitting an unguarded message
    // there would delete rows it never carried.
    assert.throws(
      () =>
        packSyncBatchMessages({
          lane: "neurons",
          capturedAt: 1,
          rows: realisticChunk(2),
          pruningKeys: {},
        }),
      /prunes but declares no key column/,
    );
  });

  test("every pruning lane declares its key, so the guard is never reached", () => {
    // The test above proves the guard works. This one proves it should never
    // fire in production -- a lane added to PRUNING_LANES without a key would
    // throw on its first real chunk.
    for (const lane of PRUNING_LANES) {
      assert.equal(typeof PRUNING_LANE_KEYS[lane], "string");
    }
  });
});

describe("enqueueSyncBatch", () => {
  test("sends every packed message and reports how many", async () => {
    const sent: unknown[] = [];
    const count = await enqueueSyncBatch(
      { send: async (body) => void sent.push(body) },
      {
        lane: "subnet-hyperparams",
        capturedAt: 1_785_970_245_474,
        passTotal: 47_032,
        rows: realisticChunk(3_000),
      },
    );
    assert.equal(sent.length > 1, true);
    assert.equal(count, sent.length);
  });

  test("a coldkey over the native queue's 1 MiB travels whole, compressed", async () => {
    // The measured shape: 7,968 positions on one coldkey, 1.35 MB of JSON with
    // the key hoisted, refused on every pass from 2026-11-29 because the native
    // queue carries 1 MiB a message.
    const coldkey = `5${"C".repeat(47)}`;
    const rows = Array.from({ length: 7_968 }, (_, i) => ({
      netuid: coldkey,
      hotkey: `5${String(i % 62).padStart(47, "H")}`,
      uid: 1 + (i % 128),
      share_fraction: 0.000123456789 + i / 1e9,
      shares: String(18446744073709551616n * BigInt(1000 + i * 7919)),
      captured_at: 1_796_090_520_000,
    }));
    const cap = 1024 * 1024;
    const sent: { body: unknown; options?: { contentType?: string } }[] = [];
    const count = await enqueueSyncBatch(
      {
        maxMessageBytes: cap,
        send: async (body, options) => void sent.push({ body, options }),
      },
      {
        lane: "neurons",
        capturedAt: 1_796_090_520_000,
        passTotal: rows.length,
        rows,
      },
    );
    assert.equal(count, 1);
    assert.equal(sent.length, 1);
    const { body, options } = sent[0]!;
    assert.equal(options?.contentType, "bytes");
    assert.ok(body instanceof ArrayBuffer, "the native queue's bytes body");
    assert.ok((body as ArrayBuffer).byteLength <= cap);

    // The consumer's own decode path reads it back as one valid message.
    const decoded = await decompressSyncBatchMessage(body);
    assert.ok(
      JSON.stringify(decoded).length > cap,
      "the fixture is over the cap as JSON, or this proves nothing",
    );
    assert.equal(validSyncBatchMessage(decoded), true);
    const message = decoded as Parameters<typeof syncBatchRows>[0];
    assert.equal(message.key_complete, true);
    assert.equal(message.key_value, coldkey);
    const rebuilt = syncBatchRows(message);
    assert.equal(rebuilt.length, rows.length, "not one row dropped");
    assert.deepEqual(rebuilt[7_967], rows[7_967]);
  });

  test("a message that fits still travels as JSON", async () => {
    const sent: { body: unknown; options?: unknown }[] = [];
    await enqueueSyncBatch(
      {
        maxMessageBytes: 1024 * 1024,
        send: async (body, options) => void sent.push({ body, options }),
      },
      { lane: "subnet-hyperparams", capturedAt: 1, rows: realisticChunk(10) },
    );
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.options, undefined);
    assert.equal(validSyncBatchMessage(sent[0]!.body), true);
  });

  test("a coldkey that does not fit even compressed is refused, never split", async () => {
    // The loud failure stays: the route answers 502 and the producer keeps the
    // chunk, rather than any part of a coldkey being written alone.
    const rows = Array.from({ length: 2_000 }, (_, i) => ({
      netuid: `5${"C".repeat(47)}`,
      hotkey: `5${String(i).padStart(47, "H")}`,
      uid: i % 129,
      share_fraction: Math.random(),
      captured_at: 1,
    }));
    const sent: unknown[] = [];
    await assert.rejects(
      enqueueSyncBatch(
        { maxMessageBytes: 4_096, send: async (body) => void sent.push(body) },
        { lane: "neurons", capturedAt: 1, rows },
      ),
      /PRODUCER must post a smaller batch/,
    );
    assert.equal(sent.length, 0, "nothing of the coldkey was sent");
  });

  test("rejects when a send fails, so the producer retries the chunk", async () => {
    // 502, never 200. Reporting success on a chunk the queue never accepted
    // loses it silently, and the pass would sit incomplete forever.
    await assert.rejects(
      enqueueSyncBatch(
        { send: async () => Promise.reject(new Error("over capacity")) },
        {
          lane: "subnet-hyperparams",
          capturedAt: 1,
          rows: realisticChunk(10),
        },
      ),
      /over capacity/,
    );
  });
});

describe("packSyncBatchMessages: neurons (metagraphed-infra#357)", () => {
  // neurons prunes per NETUID, and its producer never chunks: metagraph.rs
  // bails rather than truncate a partial snapshot above its 50,000-row ceiling,
  // and a pass is ~33,000 rows. So a POST always carries every row for every
  // netuid it names, and the packer only has to not break that.
  const neuronRows = (netuids: number, perNetuid: number) =>
    Array.from({ length: netuids * perNetuid }, (_, i) => ({
      netuid: Math.floor(i / perNetuid),
      uid: i % perNetuid,
      hotkey: ss58(i),
      coldkey: ss58(100_000 + i),
      stake_tao: 1234.5678 + i,
      captured_at: 1_785_970_245_474,
    }));

  test("never splits a netuid across messages", () => {
    const rows = neuronRows(129, 256);
    const messages = packSyncBatchMessages({
      lane: "neurons",
      capturedAt: 1_785_970_245_474,
      rows,
    });

    assert.equal(messages.length > 1, true, "one message could not hold 33k");

    const seen = new Map<number, number>();
    for (const [index, message] of messages.entries()) {
      for (const row of message.rows) {
        const netuid = row.netuid as number;
        const previous = seen.get(netuid);
        if (previous !== undefined) assert.equal(previous, index);
        else seen.set(netuid, index);
      }
    }
    assert.equal(seen.size, 129, "every netuid accounted for");
  });

  test("every message is accepted by the validator", () => {
    // A neurons message without key_complete is REFUSED, and a refused message
    // is acked rather than retried -- so a packer that forgot the flag would
    // drop the whole snapshot silently.
    for (const message of packSyncBatchMessages({
      lane: "neurons",
      capturedAt: 1_785_970_245_474,
      rows: neuronRows(20, 256),
    })) {
      assert.equal(message.key_complete, true);
      assert.equal(validSyncBatchMessage(message), true);
    }
  });

  test("the validator refuses a neurons chunk that does not claim it", () => {
    // Prove the guard bites: same message, flag removed.
    const [message] = packSyncBatchMessages({
      lane: "neurons",
      capturedAt: 1_785_970_245_474,
      rows: neuronRows(1, 4),
    });
    assert.equal(validSyncBatchMessage(message), true);
    const { key_complete: _drop, ...unclaimed } = message!;
    assert.equal(validSyncBatchMessage(unclaimed), false);
  });
});

describe("multi-family messages (metagraphed-infra#359)", () => {
  // chain-detail posts four row families in one request because they must land
  // in one write: a block whose drill-down shows no calls is readable and
  // wrong. `rows` cannot express that, and four independent messages would let
  // the families retry apart -- exactly the state the single POST prevents.
  const families = (n: number) => ({
    blockRows: Array.from({ length: n }, (_, i) => ({ number: i })),
    extrinsicRows: Array.from({ length: n }, (_, i) => ({ hash: `0x${i}` })),
    chainEventRows: [{ kind: "x" }],
    accountEventRows: [{ account: "5A" }],
  });

  test("packing accepts exactly the whole-message row ceiling", () => {
    const message = packMultiFamilyMessage({
      lane: "chain-detail",
      capturedAt: 1,
      families: {
        blockRows: [{ number: 1 }],
        extrinsicRows: [{ hash: "0x1" }],
        chainEventRows: Array.from(
          { length: SYNC_BATCH_MAX_ROWS - 3 },
          (_, event_index) => ({ event_index }),
        ),
        accountEventRows: [{ account: "5A" }],
      },
    });
    assert.equal(syncBatchRowCount(message), SYNC_BATCH_MAX_ROWS);
    assert.equal(validSyncBatchMessage(message), true);
  });

  test("packing refuses a sum above the consumer row ceiling", () => {
    assert.throws(
      () =>
        packMultiFamilyMessage({
          lane: "chain-detail",
          capturedAt: 1,
          families: {
            blockRows: [{ number: 1 }],
            extrinsicRows: [{ hash: "0x1" }],
            chainEventRows: Array.from(
              { length: SYNC_BATCH_MAX_ROWS - 2 },
              (_, event_index) => ({ event_index }),
            ),
            accountEventRows: [{ account: "5A" }],
          },
        }),
      /invalid multi-family message/,
    );
  });

  test("carries families instead of rows, and validates", () => {
    const m = packMultiFamilyMessage({
      lane: "chain-detail",
      capturedAt: 1_785_970_245_474,
      families: families(2),
    });
    assert.equal("rows" in m, false, "families REPLACE rows, never accompany");
    assert.equal(validSyncBatchMessage(m), true);
    assert.deepEqual(Object.keys(m.families!).sort(), [
      "accountEventRows",
      "blockRows",
      "chainEventRows",
      "extrinsicRows",
    ]);
  });

  test("the row count is the SUM, so the pass tally can close", () => {
    // Counting only `rows` would credit zero and a declared pass would never
    // reach its total.
    const m = packMultiFamilyMessage({
      lane: "chain-detail",
      capturedAt: 1,
      passTotal: 6,
      families: families(2),
    });
    assert.equal(syncBatchRowCount(m), 6);
    assert.equal(passTallyFor(m, 0)!.receivedRows, 6);
  });

  test("refuses a message carrying BOTH shapes", () => {
    // Which one is authoritative? Accepting both leaves the writer to guess,
    // and a lane sending both would have one silently dropped.
    assert.equal(
      validSyncBatchMessage({
        lane: "chain-detail",
        captured_at: 1,
        rows: [{ a: 1 }],
        families: families(1),
      }),
      false,
    );
  });

  test("refuses families from a lane that does not declare them", () => {
    assert.equal(
      validSyncBatchMessage({
        lane: "subnet-hyperparams",
        captured_at: 1,
        families: { blockRows: [{ a: 1 }] },
      }),
      false,
    );
  });

  test("refuses a family name the consumer would have to guess a table for", () => {
    assert.equal(
      validSyncBatchMessage({
        lane: "chain-detail",
        captured_at: 1,
        families: { mysteryRows: [{ a: 1 }] },
      }),
      false,
    );
  });

  test("refuses an empty family set, and non-array families", () => {
    for (const bad of [{}, { blockRows: "nope" }, { blockRows: [1, 2] }]) {
      assert.equal(
        validSyncBatchMessage({
          lane: "chain-detail",
          captured_at: 1,
          families: bad,
        }),
        false,
        JSON.stringify(bad),
      );
    }
  });

  test("does not measure itself -- the budget moved to the compressor", () => {
    // It used to check JSON.stringify(...) against the budget, and that was
    // measuring the wrong thing once the message started travelling
    // compressed: one chain-detail block is 476.6 KiB of JSON and 40.5 KiB on
    // the wire, so a raw-bytes check refuses messages that fit.
    // compressSyncBatchMessage owns the budget now, because it is the only
    // place that knows the size the transport actually sees.
    const message = packMultiFamilyMessage({
      lane: "chain-detail",
      capturedAt: 1,
      // Well over the byte budget, comfortably under the row ceiling -- which
      // is the combination the old check made unsendable and the new one does
      // not, because these bytes compress.
      families: {
        blockRows: [{ number: 1 }],
        extrinsicRows: Array.from({ length: 900 }, (_unused, i) => ({
          hash: `0x${"ab".repeat(32)}`,
          signer: "5FyVinYphF6JS5FZHzhMQffxtgbz1WxwUEBAxTRo9nABwb5g",
          index: i,
        })),
        chainEventRows: [{ kind: "x" }],
        accountEventRows: [{ account: "5A" }],
      },
    });
    assert.equal(JSON.stringify(message).length > SYNC_BATCH_MAX_BYTES, true);
    assert.equal(validSyncBatchMessage(message), true);
  });

  test("writeSyncBatch routes a family message to the family writer", async () => {
    const seen: Record<string, unknown>[] = [];
    await writeSyncBatch(
      packMultiFamilyMessage({
        lane: "chain-detail",
        capturedAt: 1,
        families: families(1),
      }),
      {},
      1,
      {
        "chain-detail": async (f) => {
          seen.push(f as Record<string, unknown>);
        },
      },
    );
    assert.equal(seen.length, 1, "ONE call -- one D1 batch, not four writes");
    assert.equal((seen[0]!.blockRows as unknown[]).length, 1);
  });

  test("throws when no family writer is wired, rather than skipping", async () => {
    // A silently skipped lane is a pass that never completes.
    await assert.rejects(
      writeSyncBatch(
        packMultiFamilyMessage({
          lane: "chain-detail",
          capturedAt: 1,
          families: families(1),
        }),
        {},
        1,
        {},
      ),
      /no family writer for lane chain-detail/,
    );
  });
});

test("an indivisible group larger than Cloudflare's cap goes whole on a queue that takes it", () => {
  // nominator-positions' largest coldkey reached 1,338 positions (228 KB with
  // its key hoisted) on 2026-11-27: over Cloudflare's 128 KB, which refused it,
  // and well inside the native queue's 1 MiB.
  const rows = Array.from({ length: 1338 }, (_, i) => ({
    netuid: "5C".padEnd(48, "c"),
    hotkey: "5H".padEnd(48, String(i % 10)),
    uid: i % 128,
    share_fraction: 0.0123456789,
    shares: "1844674407370955161600000000",
    captured_at: 1795772859640,
  }));
  const input = {
    lane: "neurons" as const,
    capturedAt: 1795772859640,
    passTotal: rows.length,
    rows,
  };
  // At Cloudflare's 128 KB it is returned whole and hoisted, over that cap, for
  // the sender to compress; it is never split.
  const atCloudflare = packSyncBatchMessages(input);
  assert.equal(atCloudflare.length, 1);
  assert.equal(atCloudflare[0]!.key_column, "netuid");
  assert.ok(JSON.stringify(atCloudflare[0]).length > QUEUE_MESSAGE_MAX_BYTES);
  const messages = packSyncBatchMessages({
    ...input,
    maxMessageBytes: 1024 * 1024,
  });
  assert.equal(messages.length, 1);
  assert.equal(messages[0]!.rows.length, rows.length);
  assert.ok(JSON.stringify(messages[0]).length <= 1024 * 1024);
});
