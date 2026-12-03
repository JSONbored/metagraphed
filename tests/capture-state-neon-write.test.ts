// blocks_head and raw_capture_state, mirrored (#9787).
//
// Both statements are reused verbatim from the D1 writers rather than rebuilt,
// which is the point worth testing: the COALESCE guards are what stop a re-poll
// that could not read a value from erasing one an earlier tick already stored.
import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  mirrorBlocksHeadToNeon,
  mirrorRawCaptureStateToNeon,
} from "../src/capture-state-neon-write.ts";

const ctx = { waitUntil: () => undefined } as never;
const HD = { connectionString: "postgresql://x" };

function recordingSql(fail?: string) {
  const calls: { text: string; values: unknown[] }[] = [];
  return {
    calls,
    sql: {
      unsafe: async (text: string, values: unknown[] = []) => {
        calls.push({ text, values });
        if (fail) throw new Error(fail);
        return [];
      },
    },
  };
}

const block = {
  block_number: 10,
  block_hash: "0xa",
  parent_hash: "0xb",
  extrinsic_count: 2,
  event_count: null,
  author: null,
  observed_at: 500,
};

describe("blocks_head", () => {
  const env = {};

  test("a re-poll that read no event_count or author cannot erase them", async () => {
    // The whole reason the statement is reused rather than rebuilt as a
    // generic upsert. Without COALESCE, a tick whose storage read failed
    // replaces a known value with NULL -- the same shape as #9634's last_ok.
    const { sql, calls } = recordingSql();
    await mirrorBlocksHeadToNeon(env, ctx, block, { sql, laneHealthDb: null });
    const { text } = calls[0]!;
    assert.ok(
      text.includes(
        "event_count=COALESCE(excluded.event_count, blocks_head.event_count)",
      ),
    );
    assert.ok(
      text.includes("author=COALESCE(excluded.author, blocks_head.author)"),
    );
    // Everything else IS overwritten -- that is what "latest head" means.
    assert.ok(text.includes("block_hash=excluded.block_hash"));
  });

  test("binds the seven columns in statement order", async () => {
    const { sql, calls } = recordingSql();
    await mirrorBlocksHeadToNeon(env, ctx, block, { sql, laneHealthDb: null });
    assert.deepEqual(calls[0]!.values, [10, "0xa", "0xb", 2, null, null, 500]);
  });

  // The off-arm test lived here until #10051: with D1 deleted the write is
  // unconditional, and the behaviour it pinned is gone.

  test("never throws when the store does", async () => {
    const { sql } = recordingSql("connection reset");
    const out = await mirrorBlocksHeadToNeon(env, ctx, block, {
      sql,
      laneHealthDb: null,
    });
    assert.equal(out.result?.ok, false);
    assert.match(out.result?.reason ?? "", /connection reset/);
  });
});

describe("raw_capture_state", () => {
  const env = {};

  test("upserts the watermark on the network key", async () => {
    const { sql, calls } = recordingSql();
    await mirrorRawCaptureStateToNeon(env, ctx, "mainnet", 4321, 999, {
      sql,
      laneHealthDb: null,
    });
    const { text, values } = calls[0]!;
    assert.ok(text.includes("ON CONFLICT(network) DO UPDATE"));
    // The height is carried through a monotonic CASE rather than assigned
    // straight from `excluded` -- see the test below for why.
    assert.ok(text.includes("last_contiguous_block = CASE"));
    assert.ok(text.includes("THEN excluded.last_contiguous_block"));
    assert.deepEqual(values, ["mainnet", 4321, 999]);
  });

  test("the watermark is MONOTONIC -- a late, lower write cannot rewind it", async () => {
    // Measured in production 2026-08-16, minutes after #11406 removed the
    // buffer that had been serialising these writes: the lane drained a steady
    // 395 blocks/min for eight ticks, then jumped BACKWARDS ~2,795 blocks in
    // one tick (5,683 behind -> 8,478 behind), losing seven ticks of work. A
    // tick reads the watermark once at its start and writes once per chunk, so
    // a tick that overruns the one-minute cron overlaps the next and its late,
    // lower writes clobber the newer tick's progress.
    //
    // Asserted on the STATEMENT rather than by running two writes, because the
    // guard lives in the SQL and this suite's sql double records text.
    const { sql, calls } = recordingSql();
    await mirrorRawCaptureStateToNeon(env, ctx, "mainnet", 4321, 999, {
      sql,
      laneHealthDb: null,
    });
    const { text } = calls[0]!;
    assert.match(
      text,
      /WHEN excluded\.last_contiguous_block > raw_capture_state\.last_contiguous_block/,
      "an out-of-order write must not lower the height",
    );
    assert.ok(
      !/GREATEST/i.test(text),
      "GREATEST is Postgres-only; this text also runs against the SQLite fixture",
    );
    assert.ok(
      !/\bMAX\s*\(/i.test(text),
      "MAX(a, b) is scalar in SQLite but an aggregate in Postgres",
    );
  });

  test("enabled but unbound is a verdict, not silence", async () => {
    const out = await mirrorRawCaptureStateToNeon({}, ctx, "mainnet", 1, 1, {
      laneHealthDb: null,
    });
    assert.equal(out.attempted, true);
    assert.equal(out.result, undefined);
  });
});

describe("a refused write", () => {
  test("a refused write costs the lane a stale verdict, not silence", async () => {
    // Backpressure has to be visible. The lane's own record() turns the throw
    // into the verdict; swallowing it would let writes fail while every lane
    // reported ok.
    //
    // Driven through an injected sql: the refusal path is record()'s, and this
    // proves record() classifies it rather than which transport raised it.
    const out = await mirrorRawCaptureStateToNeon(
      {},
      ctx,
      "mainnet",
      4321,
      999,
      {
        sql: {
          unsafe: async () => {
            throw new Error("buffer refused (503)");
          },
        },
      },
    );
    assert.equal(out.result?.ok, false);
    assert.match(String(out.result?.reason), /buffer refused/);
  });
});

describe("the runner's unbound cases", () => {
  test("a bound Hyperdrive alone is unbound, not a crash", async () => {
    // The Hyperdrive runner retired with phase 8: only the native lane runner
    // (or an injected one) writes, and without one the lane says so.
    const out = await mirrorBlocksHeadToNeon(
      { HYPERDRIVE: HD } as never,
      ctx,
      block,
      {},
    );
    assert.equal(out.attempted, true);
    assert.equal(out.result, undefined);
  });
});

describe("no store bound at all", () => {
  test("an enabled lane with no native runner is a MISCONFIGURATION, and says so", async () => {
    const out = await mirrorBlocksHeadToNeon({}, ctx, block, {});
    assert.equal(out.attempted, true);
    assert.equal(out.result, undefined);
  });
});
