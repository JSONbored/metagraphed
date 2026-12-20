// The chain core detail tier and, more importantly, the routing around it
// (#9208).
//
// THE PROPERTY THIS FILE EXISTS FOR: a block outside the chain core's complete
// detail range must DECLINE. An empty extrinsics array is indistinguishable
// from a block that genuinely had none, and serving one for a block that has
// 47 is the bug the whole issue is about. Every "gap" assertion below is that
// property. The chain core is the only source: nothing else is read.
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "vitest";
import { CHAIN_CORE_DETAIL } from "../src/chain-core-read.ts";

import {
  answerBlockDetail,
  answerExtrinsicDetail,
  chainDetailCoverage,
  chainDetailGapMessage,
  chainDetailHead,
  formatChainEvent,
  hotBlockNumber,
  loadBlockChainEventsHotTier,
  loadBlockEventsHotTier,
  loadBlockExtrinsicsHotTier,
  loadExtrinsicHotTier,
  loadExtrinsicsHeadHotTier,
} from "../src/chain-core-detail.ts";
import { DEFAULT_BLOCKS_SEAM } from "../src/blocks-cold-tier.ts";
import { safeBlockNumber } from "../src/history-readers.ts";
import { resetDecodeWatermarkCache } from "../src/decode-watermark.ts";

const SEAM = DEFAULT_BLOCKS_SEAM; // 8_759_336
const ABOVE = SEAM + 1_000; // a recent block
const HASH = `0x${"ab".repeat(32)}`;
const XT_HASH = `0x${"cd".repeat(32)}`;

// The watermark memo is module state that outlives a test.
beforeEach(() => {
  resetDecodeWatermarkCache();
});

type Handler = (
  sql: string,
  params: unknown[],
) => Record<string, unknown>[] | undefined;

/**
 * The chain core's read store, driven by a per-query handler and recording
 * every statement. The handler may THROW to fail one specific query (a
 * mid-read store blip) and may return undefined for a query it has nothing to
 * say about.
 */
function runner(handler: Handler, opts: { throws?: boolean } = {}) {
  const seen: { sql: string; params: unknown[] }[] = [];
  const store = {
    async query(text: string, values: unknown[] = []) {
      const sql = text.replace(/\s+/g, " ").trim();
      seen.push({ sql, params: values });
      // A store that is cold is cold for the whole read.
      if (opts.throws) throw new Error("store cold");
      return handler(sql, values) ?? [];
    },
  };
  return { seen, env: { NATIVE_CHAIN_READ_STORE: { store } } };
}

/** The chain core holding every detail family whole for exactly these block
 * heights, and resolving these block hashes. */
function registry(heights: number[], hashes: Record<string, number> = {}) {
  return (sql: string, params: unknown[]): Record<string, unknown>[] => {
    if (sql === CHAIN_CORE_DETAIL.coverage) {
      if (!heights.length) return [];
      return [
        {
          floor: Math.min(...heights),
          head: Math.max(...heights),
          observed: 1_785_800_000_000,
        },
      ];
    }
    if (sql === CHAIN_CORE_DETAIL.coveredHeight)
      return heights.includes(params[1] as number)
        ? [{ block_number: params[1] }]
        : [];
    if (sql === CHAIN_CORE_DETAIL.coveredHash) {
      const height = hashes[`0x${String(params[1])}`];
      return height == null
        ? []
        : [{ block_number: height, covered: heights.includes(height) }];
    }
    return [];
  };
}

function extrinsicRow(block: number, index = 0) {
  return {
    block_number: block,
    extrinsic_index: index,
    extrinsic_hash: XT_HASH,
    signer: "5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM",
    call_module: "SubtensorModule",
    call_function: "set_weights",
    success: 1,
    fee_tao: "0.000002131419",
    tip_tao: "0",
    call_args: null,
    observed_at: 1_785_800_000_000,
  };
}

function accountEventRow(block: number, index = 0) {
  return {
    block_number: block,
    event_index: index,
    extrinsic_index: 0,
    event_kind: "StakeAdded",
    hotkey: "5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM",
    coldkey: null,
    netuid: 1,
    uid: 3,
    amount_tao: "1.5",
    alpha_amount: "2.25",
    observed_at: 1_785_800_000_000,
  };
}

describe("hotBlockNumber", () => {
  test("is the R2-SQL parser itself, so a short hash is never a height", () => {
    assert.equal(hotBlockNumber, safeBlockNumber);
    assert.equal(hotBlockNumber(42), 42);
    assert.equal(hotBlockNumber("42"), 42);
    assert.equal(hotBlockNumber(null), null);
    assert.equal(hotBlockNumber("   "), null);
    assert.equal(hotBlockNumber(-1), null);
    assert.equal(hotBlockNumber(1.5), null);
    // A loose Number() would read this as block 2,748 and route a hash to a
    // height nobody asked for.
    assert.equal(hotBlockNumber("0xabc"), null);
  });
});

describe("chainDetailCoverage / chainDetailHead", () => {
  test("report the window the register holds", async () => {
    const { env } = runner(registry([ABOVE, ABOVE + 5]));
    assert.deepEqual(await chainDetailCoverage(env), {
      floor: ABOVE,
      head: ABOVE + 5,
      headObservedAt: 1_785_800_000_000,
    });
    assert.equal(await chainDetailHead(env), ABOVE + 5);
  });

  test("an empty register is null, not zero", async () => {
    const { env } = runner(registry([]));
    assert.equal(await chainDetailCoverage(env), null);
    assert.equal(await chainDetailHead(env), null);
  });

  test("an unbound or failing store is null, never a throw", async () => {
    assert.equal(await chainDetailCoverage({}), null);
    assert.equal(await chainDetailCoverage(null), null);
    const { env } = runner(registry([ABOVE]), { throws: true });
    assert.equal(await chainDetailHead(env), null);
  });

  test("a query that returns no rows at all reads as no coverage, not a crash", async () => {
    // Distinct from the empty register above, which answers ONE row whose
    // aggregates are null. Here the statement comes back with zero rows, and
    // reading `.floor` off `rows[0]` would throw inside a read path whose whole
    // job is to degrade quietly.
    const { env } = runner(() => []);
    assert.equal(await chainDetailCoverage(env), null);
  });
});

describe("the hot loaders", () => {
  test("block extrinsics come back through the shared formatter, in read order", async () => {
    const { env, seen } = runner((sql) =>
      sql.includes("chain.extrinsic_rows")
        ? [extrinsicRow(ABOVE, 0), extrinsicRow(ABOVE, 1)]
        : [],
    );
    const page = await loadBlockExtrinsicsHotTier(env, String(ABOVE), ABOVE, {
      limit: 10,
      offset: 0,
    });
    assert.equal(page?.extrinsic_count, 2);
    assert.equal(page?.block_number, ABOVE);
    // The formatter's own coercions ran: "0.000002131419" is a number here, and
    // the 0/1 flag is a boolean.
    assert.equal(page?.extrinsics[0].success, true);
    // toTaoOrNull rounds to rao precision on READ; the TEXT column keeps the
    // exact decimal the chain reported.
    assert.equal(page?.extrinsics[0].fee_tao, 0.000002131);
    assert.match(seen[0].sql, /ORDER BY extrinsic_index ASC/);
  });

  test("block account-events likewise", async () => {
    const { env, seen } = runner((sql) =>
      sql.includes("chain.account_event_rows") ? [accountEventRow(ABOVE)] : [],
    );
    const page = await loadBlockEventsHotTier(env, String(ABOVE), ABOVE, {
      limit: 10,
      offset: 0,
    });
    assert.equal(page?.event_count, 1);
    assert.equal(page?.events[0].amount_tao, 1.5);
    assert.match(seen[0].sql, /ORDER BY event_index ASC/);
  });

  test("an unusable page, an unbound D1 and a failing query all decline (null)", async () => {
    const { env } = runner(() => []);
    assert.equal(
      await loadBlockExtrinsicsHotTier(env, "1", 1, { limit: 0 }),
      null,
    );
    assert.equal(
      await loadBlockExtrinsicsHotTier(env, "1", 1, { limit: 10, offset: -1 }),
      null,
    );
    assert.equal(await loadBlockEventsHotTier(env, "1", 1, { limit: 0 }), null);
    assert.equal(
      await loadBlockEventsHotTier(env, "1", 1, { limit: 10, offset: -1 }),
      null,
    );
    assert.equal(
      await loadBlockExtrinsicsHotTier({}, "1", 1, { limit: 10 }),
      null,
    );
    const failing = runner(() => [], { throws: true });
    assert.equal(
      await loadBlockEventsHotTier(failing.env, "1", 1, { limit: 10 }),
      null,
    );
  });
});

describe("loadExtrinsicsHeadHotTier", () => {
  test("declines without a chain core, after its arguments are proven usable", async () => {
    assert.equal(
      await loadExtrinsicsHeadHotTier(
        {},
        { limit: 5, ceilingObservedAt: null },
      ),
      null,
    );
  });
});

describe("formatChainEvent", () => {
  test("preserves the two pool tax legs and the reported block range", () => {
    const event = formatChainEvent({
      pallet: "SubtensorModule",
      method: "PoolLiquidityTaxed",
      args: '{"netuid":[18],"start_block":9765213,"end_block":9767013,"tao_burned":[1118709040],"alpha_burned":[433664363070]}',
    });
    assert.equal(
      event?.summary,
      "SN18 pool tax for blocks 9,765,213–9,767,013 removed 1.11870904 τ and recycled 433.66436307 α.",
    );
  });

  test("keeps runtime u64 and u128 arguments exact across the text storage boundary", () => {
    const event = formatChainEvent({
      pallet: "SubtensorModule",
      method: "BasketDeposited",
      args: '{"tao":[18446744073709551615],"shares":340282366920938463463374607431768211455,"netuid":7,"note":"18446744073709551615"}',
    });
    assert.deepEqual(event?.args, {
      tao: ["18446744073709551615"],
      shares: "340282366920938463463374607431768211455",
      netuid: 7,
      note: "18446744073709551615",
    });
  });

  test("parses the TEXT args, decodes accounts, and summarizes from the DECODED form", () => {
    // A real captured Balances.Transfer payload (block 8,587,754 index 119).
    const args = JSON.stringify({
      to: [
        [
          109, 111, 100, 108, 115, 117, 98, 116, 101, 110, 115, 114, 0, 0, 0, 0,
          0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        ],
      ],
      from: [
        [
          109, 111, 100, 108, 115, 117, 98, 116, 101, 110, 115, 114, 15, 0, 0,
          0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        ],
      ],
      amount: 30681,
    });
    const event = formatChainEvent({
      block_number: ABOVE,
      event_index: 4,
      pallet: "Balances",
      method: "Transfer",
      args,
      phase: "ApplyExtrinsic",
      extrinsic_index: 2,
      observed_at: 1_785_800_000_000,
    });
    assert.equal(event?.pallet, "Balances");
    assert.equal(event?.extrinsic_index, 2);
    // The 32-byte AccountId32 array became an SS58 address, exactly as the
    // deleted Postgres tier's coerceEvent produced it.
    assert.equal(
      (event?.args as Record<string, unknown>).to,
      "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F",
    );
  });

  test("malformed args degrade to null rather than emptying the block", () => {
    const event = formatChainEvent({
      block_number: 1,
      event_index: 0,
      pallet: "Balances",
      method: "Transfer",
      args: "{not json",
      phase: "ApplyExtrinsic",
      extrinsic_index: null,
      observed_at: 1,
    });
    assert.ok(event);
    assert.equal(event?.args, null);
    assert.equal(event?.extrinsic_index, null);
  });

  test("a null row and a null args column are both handled", () => {
    assert.equal(formatChainEvent(null), null);
    assert.equal(formatChainEvent(undefined), null);
    const event = formatChainEvent({ pallet: null, method: null, args: null });
    assert.equal(event?.pallet, null);
    assert.equal(event?.summary, null);
  });

  test("an already-parsed args object passes through instead of stringifying", () => {
    // #9260: this formatter is shared with the lakehouse leg. Both live stores
    // hand back TEXT today, but `String({...})` is "[object Object]" -- it
    // would parse-fail and null the args of EVERY event in the block while
    // still returning a full-looking payload.
    const event = formatChainEvent({
      block_number: 1,
      event_index: 0,
      pallet: "Balances",
      method: "Transfer",
      args: { amount: 30681 },
      phase: "ApplyExtrinsic",
      extrinsic_index: null,
      observed_at: 1,
    });
    assert.ok(event?.args && typeof event.args === "object");
    assert.ok(
      Object.hasOwn(event.args as Record<string, unknown>, "amount"),
      "the object survived the decode rather than being stringified to null",
    );
  });
});

describe("loadBlockChainEventsHotTier", () => {
  test("returns the published {block_number,count,events} shape", async () => {
    const { env } = runner((sql) =>
      sql.includes("chain.chain_event_rows")
        ? [
            {
              block_number: ABOVE,
              event_index: 0,
              pallet: "System",
              method: "ExtrinsicSuccess",
              args: null,
              phase: "ApplyExtrinsic",
              extrinsic_index: 0,
              observed_at: 1_785_800_000_000,
            },
          ]
        : [],
    );
    assert.deepEqual((await loadBlockChainEventsHotTier(env, ABOVE))?.count, 1);
    assert.equal(await loadBlockChainEventsHotTier({}, ABOVE), null);
  });
});

describe("loadExtrinsicHotTier", () => {
  test("resolves the composite <block>-<index> form and embeds its events", async () => {
    const { env, seen } = runner((sql) => {
      if (sql.includes("chain.extrinsic_rows")) return [extrinsicRow(ABOVE, 3)];
      if (sql.includes("chain.account_event_rows"))
        return [accountEventRow(ABOVE, 9)];
      if (sql.includes("chain.chain_event_rows"))
        return ["Commitments", "TransactionPayment", "System"].map(
          (pallet, i) => ({
            block_number: ABOVE,
            event_index: 7 + i,
            pallet,
            method: ["Commitment", "TransactionFeePaid", "ExtrinsicSuccess"][i],
            args: null,
            phase: "ApplyExtrinsic",
            extrinsic_index: 3,
            observed_at: 1_785_800_000_000,
          }),
        );
      return [];
    });
    const detail = await loadExtrinsicHotTier(env, `${ABOVE}-3`);
    assert.equal(detail?.extrinsic?.extrinsic_index, 3);
    assert.equal(detail?.events.length, 1);
    assert.deepEqual(seen[0].params, ["finney", ABOVE, 3]);
    // Every pallet-level event it emitted, not only the account-attributed
    // one: a commitment carries no account event at all.
    assert.deepEqual(
      detail?.chain_events.map((e) => (e as { method: string }).method),
      ["Commitment", "TransactionFeePaid", "ExtrinsicSuccess"],
    );
    assert.equal(detail?.chain_events_truncated, false);
    const chainRead = seen.find((s) =>
      s.sql.includes("chain.chain_event_rows"),
    );
    assert.deepEqual(chainRead?.params, ["finney", ABOVE, 3, 257]);
  });

  test("resolves the hash form case-insensitively", async () => {
    const { env, seen } = runner((sql) => {
      if (sql.includes("chain.extrinsic_hashes"))
        return [{ block_number: ABOVE, extrinsic_index: 1 }];
      // The keys' rows, confirmed by the whole hash.
      return sql.includes("x.extrinsic_hash = decode")
        ? [extrinsicRow(ABOVE, 1)]
        : [];
    });
    const detail = await loadExtrinsicHotTier(env, XT_HASH.toUpperCase());
    assert.ok(detail?.extrinsic);
    assert.deepEqual(seen[0].params, ["finney", XT_HASH.slice(2)]);
  });

  test("a ref it cannot hold is null -- absence here is never a confirmation", async () => {
    const { env } = runner(() => []);
    assert.equal(await loadExtrinsicHotTier(env, `${ABOVE}-0`), null);
    assert.equal(await loadExtrinsicHotTier(env, "not-a-ref"), null);
    assert.equal(await loadExtrinsicHotTier(env, "0xdead"), null);
    assert.equal(await loadExtrinsicHotTier({}, XT_HASH), null);
    // Digits that overflow a safe integer parse to null: the composite regex
    // proves the SHAPE, never that the value is a usable height.
    assert.equal(
      await loadExtrinsicHotTier(env, "99999999999999999999-0"),
      null,
    );
  });

  test("a failing EVENTS query still yields the extrinsic, with an empty list", async () => {
    // Withholding a row we hold because a second query blipped would be the
    // opposite of this tier's posture; the cold tier makes the same call.
    const { env } = runner((sql) => {
      if (sql.includes("chain.extrinsic_rows")) return [extrinsicRow(ABOVE, 3)];
      throw new Error("d1 blip on the events read");
    });
    const detail = await loadExtrinsicHotTier(env, `${ABOVE}-3`);
    assert.equal(detail?.extrinsic?.extrinsic_index, 3);
    assert.deepEqual(detail?.events, []);
  });

  test("an unformattable position still yields the row, with no events", async () => {
    const { env } = runner((sql) =>
      sql.includes("chain.extrinsic_rows")
        ? [
            {
              ...extrinsicRow(ABOVE, 0),
              block_number: null,
              extrinsic_index: null,
            },
          ]
        : [accountEventRow(ABOVE)],
    );
    const detail = await loadExtrinsicHotTier(env, `${ABOVE}-0`);
    assert.ok(detail);
    assert.deepEqual(detail?.events, []);
  });
});

describe("answerBlockDetail: the chain core answers, and a gap DECLINES", () => {
  const hot = (value: unknown) => ({ hot: async () => value as never });

  test("a covered block is served from the core, including an EMPTY answer", async () => {
    const { env } = runner(registry([ABOVE - 1, ABOVE, ABOVE + 1]));
    const served = await answerBlockDetail(env, String(ABOVE), hot({ n: 7 }));
    assert.deepEqual(served, { kind: "answer", data: { n: 7 } });
    // The measured zero: the core covers the block, so "no events" is a
    // measurement and must NOT decline.
    const empty = await answerBlockDetail(env, String(ABOVE), hot({ n: 0 }));
    assert.deepEqual(empty, { kind: "answer", data: { n: 0 } });
  });

  test("failed coverage or header reads never certify a future height", async () => {
    for (const failure of [
      CHAIN_CORE_DETAIL.coveredHeight,
      CHAIN_CORE_DETAIL.head,
    ]) {
      const { env } = runner((sql) => {
        if (sql === failure) throw new Error("read failed");
        if (sql === CHAIN_CORE_DETAIL.head) return [{ head: "0" }];
        return [];
      });
      const result = await answerBlockDetail(env, String(ABOVE), hot(null));
      assert.equal(result.kind, "gap");
    }
  });

  test("an uncovered block is a GAP, and the hot loader is never asked", async () => {
    const { env } = runner(registry([ABOVE + 500, ABOVE + 900]));
    const answer = await answerBlockDetail(env, String(ABOVE), {
      hot: async () => {
        throw new Error("an uncovered block must not be read");
      },
    });
    assert.equal(answer.kind, "gap");
    if (answer.kind !== "gap") return;
    assert.equal(answer.block, ABOVE);
    assert.equal(answer.seam, SEAM);
    assert.deepEqual(answer.coverage, {
      floor: ABOVE + 500,
      head: ABOVE + 900,
      headObservedAt: 1_785_800_000_000,
    });
    // The message names the window and says what the gap is NOT.
    assert.match(chainDetailGapMessage(answer), /not a block without/);
    assert.match(chainDetailGapMessage(answer), /chain core/);
  });

  test("a covered block whose loader declines is a gap, never an empty page", async () => {
    const { env } = runner(registry([ABOVE]));
    const answer = await answerBlockDetail(env, String(ABOVE), hot(null));
    assert.equal(answer.kind, "gap");
    assert.equal(answer.kind === "gap" && answer.coverage?.head, ABOVE);
  });

  test("an empty core, or none behind a history owner, reports the gap", async () => {
    const owner = { NATIVE_PROJECTIONS: "enabled" };
    for (const env of [runner(registry([])).env, owner]) {
      const answer = await answerBlockDetail(env, String(ABOVE), hot(null));
      assert.equal(answer.kind, "gap");
      assert.equal(answer.kind === "gap" && answer.coverage, null);
    }
    // With neither a core nor an owner the route keeps its empty answer.
    const bare = await answerBlockDetail({}, String(ABOVE), hot(null));
    assert.equal(bare.kind, "miss");
  });

  test("a HASH routes by the height the core resolves it to", async () => {
    const { env } = runner(registry([ABOVE], { [HASH]: ABOVE }));
    const served = await answerBlockDetail(env, HASH, hot({ n: 4 }));
    assert.equal(served.kind, "answer");
    const outside = runner(registry([ABOVE + 1], { [HASH]: ABOVE }));
    const gap = await answerBlockDetail(outside.env, HASH, hot({ n: 4 }));
    assert.equal(gap.kind === "gap" && gap.block, ABOVE);
  });

  test("an unknown hash, an unusable ref and another network are a MISS", async () => {
    const { env } = runner(registry([ABOVE]));
    for (const ref of [HASH, "banana", "0xdead"])
      assert.equal(
        (await answerBlockDetail(env, ref, hot({ n: 1 }))).kind,
        "miss",
      );
    const testnet = await answerBlockDetail(
      env,
      String(ABOVE),
      hot({ n: 1 }),
      "testnet",
    );
    assert.equal(testnet.kind, "miss");
  });
});

describe("answerExtrinsicDetail: a position declines, a hash does not", () => {
  test("the composite form gaps like a block read", async () => {
    const { env } = runner(registry([ABOVE + 900]));
    const answer = await answerExtrinsicDetail(env, `${ABOVE}-2`);
    assert.equal(answer.kind, "gap");
  });

  test("the composite form serves the core's row when it covers the block", async () => {
    const { env } = runner((sql, params) => {
      const base = registry([ABOVE])(sql, params);
      if (base.length) return base;
      if (sql.includes("chain.extrinsic_rows")) return [extrinsicRow(ABOVE, 2)];
      return [];
    });
    const answer = await answerExtrinsicDetail(env, `${ABOVE}-2`);
    assert.equal(answer.kind, "answer");
  });

  test("the HASH form answers from the core or misses, and never declines", async () => {
    const held = runner((sql) => {
      if (sql.includes("chain.extrinsic_hashes"))
        return [{ block_number: ABOVE, extrinsic_index: 0 }];
      return sql.includes("x.extrinsic_hash = decode")
        ? [extrinsicRow(ABOVE, 0)]
        : [];
    });
    const answer = await answerExtrinsicDetail(held.env, XT_HASH);
    assert.equal(answer.kind, "answer");
    const none = runner(() => []);
    assert.equal((await answerExtrinsicDetail(none.env, XT_HASH)).kind, "miss");
    const testnet = await answerExtrinsicDetail(held.env, XT_HASH, "testnet");
    assert.equal(testnet.kind, "miss");
  });
});
