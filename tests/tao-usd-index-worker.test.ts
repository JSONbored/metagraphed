// Tests for the TAO/USD ingestion tick on the data Worker (#8600).
//
// Kept out of tests/data-api.test.ts on purpose: that file's mocks carry a
// large shared result queue tuned to its own routes, and a cron path that
// must observe an EMPTY `RETURNING` (the ON CONFLICT no-op) would have to
// fight it. This file mocks the `pg` module (tao_usd_index's store since
// #10179 eliminated D1) and fetch narrowly instead, so what each test asserts
// about the tick is not entangled with a route it never calls.
//
// The batch fixture is the same real capture the ingestion tests use —
// Ethereum mainnet block 26,550,702, 2026-12-03 (MET-7458's three-pool TWAP
// call plan).

import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockNativeWriters, pgMockEnv } from "./helpers/pg-mock.ts";
import type { Row } from "./row-type.ts";
import { marketStoreDouble } from "./helpers/market-store-double.ts";

// The store is Postgres now, reached through `new Client(...)` inside the
// Hyperdrive runner -- which writeTaoUsdIndexRow builds itself from the
// Hyperdrive binding, so there is nothing for a caller to inject. Mocking the
// module is the seam; see tests/helpers/pg-mock.ts for why the controller has
// to be built inside vi.hoisted (vi.mock is hoisted above every import, so a
// plain `const` would be read before initialisation).
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

/** Every statement the tick issued, in order. A live subscription rather than
 * a getter, because the assertions read it after the call has returned. */
const sqlCalls: { text: string; values: unknown[] }[] = [];
pg.control.onQuery = (q) => sqlCalls.push(q);

const {
  decodeBlockHeader,
  ingestTaoUsdIndex,
  readTaoUsdDays,
  writeTaoUsdIndexRow,
  default: worker,
} = await import("../workers/data-api.ts");
const { TAO_USD_INDEX_CRON } = await import("../workers/config.ts");
const { rowFromBatch } = await import("../src/tao-usd-ingest.ts");
const { readTaoUsdCurrentKv } = await import("../workers/tao-usd-current.ts");
const { blockEconomicsUsd } = await import("../src/block-economics.ts");
const { withAlphaUsdEconomics, withAlphaVolumeUsd, withChainAlphaVolumeUsd } =
  await import("../src/alpha-usd-overlay.ts");
const { TAO_USD_MAX_AGE_MS } = await import("../src/alpha-usd.ts");

const ETH_RPC_URL = "https://eth-rpc.example/test";
const env = {
  ...pgMockEnv(),
  ...mockNativeWriters(),
  ETH_RPC_URL,
} as unknown as Parameters<typeof ingestTaoUsdIndex>[0];
const ctx = { waitUntil() {} } as unknown as ExecutionContext;

// The real header and the real batch response at Ethereum block 26,550,702
// (2026-12-03): three pools' 30-minute TWAPs, their balances and the anchor's
// TWAP (MET-7458). Shared with tests/tao-usd-ingest.test.ts.
const LIVE_HEADER = { number: "0x19521ae", timestamp: "0x6b119397" };
const LIVE_BATCH = (
  JSON.parse(
    fs.readFileSync(
      path.join(
        process.cwd(),
        "tests/fixtures/tao-usd-twap-batch-26550702.json",
      ),
      "utf8",
    ),
  ) as { response: { jsonrpc: string; id: number; result?: string }[] }
).response;

/** Answers the header call first, then the batch — the tick's real order. */
function stubRpc(
  responses: unknown[],
  options: { status?: number; throwOn?: number } = {},
) {
  let call = 0;
  const requests: unknown[] = [];
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    const index = call;
    call += 1;
    if (options.throwOn === index) throw new Error("network down");
    return {
      ok: options.status === undefined ? true : options.status < 400,
      status: options.status ?? 200,
      json: async () => responses[index],
    } as unknown as Response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, requests };
}

async function observeThroughRetry(tickEnv = env, beforeRetry?: () => void) {
  vi.useFakeTimers();
  try {
    const result = ingestTaoUsdIndex(tickEnv, ctx);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(11_999);
    beforeRetry?.();
    await vi.advanceTimersByTimeAsync(1);
    return await result;
  } finally {
    vi.useRealTimers();
  }
}

beforeEach(() => {
  sqlCalls.length = 0;
  pg.control.queries.length = 0;
  // What the next `RETURNING` yields. Empty models the ON CONFLICT no-op.
  pg.control.rows = [{ block_number: 1 }];
  pg.control.failNext = null;
  vi.unstubAllGlobals();
});

describe("decodeBlockHeader", () => {
  it("reads a real header", () => {
    expect(decodeBlockHeader({ result: LIVE_HEADER })).toEqual({
      blockTag: "0x19521ae",
      blockNumber: 26_550_702,
      timestampSeconds: 1_796_314_007,
    });
  });

  it("returns null for anything that is not a header", () => {
    for (const bad of [
      null,
      undefined,
      {},
      { result: null },
      { result: {} },
      { result: { number: 1, timestamp: "0x1" } },
      { result: { number: "0x1", timestamp: 2 } },
      { result: { number: "zz", timestamp: "0x1" } },
      { result: { number: "0x1", timestamp: "zz" } },
    ]) {
      expect(decodeBlockHeader(bad)).toBeNull();
    }
  });

  it("parses without judging usability", () => {
    // "0x0" is a legal hex string and an unusable height. It gets past here
    // and is refused once, downstream, where every other unusable observation
    // is refused.
    expect(
      decodeBlockHeader({ result: { number: "0x0", timestamp: "0x0" } }),
    ).not.toBeNull();
  });
});

describe("writeTaoUsdIndexRow", () => {
  const row = rowFromBatch({
    blockNumber: 26_550_702,
    blockTimestampSeconds: 1_796_314_007,
    response: LIVE_BATCH,
  })!;

  it("writes the provenance as JSON text into the pools column", () => {
    // The `pools` column is TEXT holding JSON -- the writer stringifies, and
    // the bound value must be the parseable JSON text itself.
    return writeTaoUsdIndexRow(env, row, ctx).then(() => {
      expect(sqlCalls).toHaveLength(1);
      expect(sqlCalls[0].text).toContain("INSERT INTO tao_usd_index");
      expect(sqlCalls[0].text).toContain(
        "ON CONFLICT (block_number, observed_at) DO NOTHING",
      );
      // `$n`, not `?`: the tagged template numbers its own placeholders, and
      // #9821 is what an unrewritten `?` costs -- six routes served zero rows
      // because Postgres does not recognise it as a placeholder at all.
      expect(sqlCalls[0].text).toMatch(/VALUES \(\s*\$1,/);
      const pools = JSON.parse(String(sqlCalls[0].values[6]));
      expect(pools).toHaveLength(3);
      expect(pools[0].included).toBe(true);
    });
  });

  it("reports the write as issued, not whether the height was new", async () => {
    // #10677: the statement no longer RETURNs, so a re-run and a first write
    // report the SAME thing. That is the point -- consuming the result was
    // what made this the one Neon writer that could not be deferred through
    // the write-behind buffer, and it fires every 60s, which is the cadence
    // most able to keep the compute awake on its own.
    //
    // Nothing real is lost: ON CONFLICT DO NOTHING already makes a repeated
    // height a genuine no-op, and whether heights are landing is measured
    // against the table by src/tao-usd-index-watchdog.ts.
    pg.control.rows = [];
    await expect(writeTaoUsdIndexRow(env, row, ctx)).resolves.toEqual({
      written: true,
    });
    pg.control.rows = null;
    await expect(writeTaoUsdIndexRow(env, row, ctx)).resolves.toEqual({
      written: true,
    });
  });

  it("issues the statement with bound parameters and no RETURNING", async () => {
    // The uniform shape every other Neon write lane has: an idempotent insert
    // whose duplicate is a no-op, never a RETURNING read of what landed.
    pg.control.queries.length = 0;
    await writeTaoUsdIndexRow(env, row, ctx);
    const text = pg.control.queries.at(-1)?.text ?? "";
    expect(text).toMatch(/INSERT INTO tao_usd_index/);
    expect(text).toMatch(
      /ON CONFLICT \(block_number, observed_at\) DO NOTHING/,
    );
    expect(text).not.toMatch(/RETURNING/i);
  });

  // The write DECLINES rather than falling back (#10179): without its native
  // write runner there is nowhere to write.
  it("declines, saying why, when no store is bound", async () => {
    const declined = {
      written: false,
      skipped: true,
      reason: "no store bound",
    };
    await expect(
      writeTaoUsdIndexRow({ ETH_RPC_URL } as typeof env, row, ctx),
    ).resolves.toEqual(declined);
    expect(sqlCalls).toHaveLength(0);
  });
});

describe("the ingestion tick", () => {
  // The KV mirror had NO test, which is how it shipped `observed_at`
  // as the raw epoch-ms integer while every reader grades that stamp with
  // `Date.parse`. A once-a-minute cache read as permanently `index_stale`, and
  // /economics, /subnets/{netuid}/volume and /chain/alpha-volume served no USD
  // at all -- a dead cache that looked exactly like a healthy decline.
  it("mirrors the reading into KV with an ISO stamp the readers can parse", async () => {
    stubRpc([{ result: LIVE_HEADER }, LIVE_BATCH]);
    const puts: Array<{ key: string; value: string }> = [];
    const kvEnv = {
      ...(env as unknown as Record<string, unknown>),
      METAGRAPH_CONTROL: {
        put: async (key: string, value: string) => {
          puts.push({ key, value });
        },
      },
    } as unknown as typeof env;

    const result = await ingestTaoUsdIndex(kvEnv, ctx);
    expect(result.ok).toBe(true);
    expect(puts).toHaveLength(1);
    expect(puts[0].key).toBe("tao-usd:current");
    const blob = JSON.parse(puts[0].value) as Record<string, unknown>;

    expect(typeof blob.observed_at).toBe("string");
    // The property that actually matters: the stamp survives the round trip
    // through the grader the serving side uses. `Date.parse` of a stringified
    // integer is NaN, and an unparseable stamp is graded stale by design.
    expect(Number.isFinite(Date.parse(String(blob.observed_at)))).toBe(true);
    expect(blob.usd_per_tao).toBe(result.usd_per_tao);
    expect(blob.block_number).toBe(result.block_number);
    expect(blob.price_basis).toBe(result.price_basis);
  });

  // MET-7458: about half of all ticks miss quorum, and writing each decline
  // over the mirror threw a price one minute old away, so every KV reader
  // (blocks, /economics, both volume routes) dropped USD on those minutes.
  it("a declined tick never overwrites the priced reading, and every KV reader serves it within the bound", async () => {
    const store = new Map<string, string>();
    const kvEnv = {
      ...(env as unknown as Record<string, unknown>),
      METAGRAPH_CONTROL: {
        put: async (key: string, value: string) => {
          store.set(key, value);
        },
        get: async (key: string) => {
          const value = store.get(key);
          return value === undefined ? null : JSON.parse(value);
        },
      },
    } as unknown as typeof env;

    stubRpc([{ result: LIVE_HEADER }, LIVE_BATCH]);
    const priced = await ingestTaoUsdIndex(kvEnv, ctx);
    expect(priced.usd_per_tao).toBeGreaterThan(0);
    const pricedBlob = store.get("tao-usd:current");

    // The next block, 12 s on, where only the anchor's observe answers: every
    // pool is unreadable, so the tick declines.
    const LATER = { number: "0x19521af", timestamp: "0x6b1193a3" };
    const anchorOnly = LIVE_BATCH.filter((e) => e.id === 0);
    stubRpc([{ result: LATER }, anchorOnly, anchorOnly]);
    const declined = await observeThroughRetry(kvEnv);
    expect(declined).toMatchObject({
      ok: true,
      usd_per_tao: null,
      price_basis: "insufficient_pools",
    });
    // The decline is durable in the series, and the mirror is untouched.
    expect(store.get("tao-usd:current")).toBe(pricedBlob);

    const observedMs = 1_796_314_007 * 1000;
    const inside = observedMs + 30 * 60 * 1000;
    const past = observedMs + TAO_USD_MAX_AGE_MS + 60_000;
    const rate = priced.usd_per_tao as number;
    const economics = { subnets: [{ netuid: 64, alpha_price_tao: 0.1 }] };
    const volume = { netuid: 64, total_volume_tao: 112 };
    const chain = { network: { total_volume_tao: 750 }, subnets: [volume] };

    const fresh = await readTaoUsdCurrentKv(kvEnv, inside);
    expect(fresh?.usd_per_tao).toBe(rate);
    expect(blockEconomicsUsd(2.5, fresh, inside)).toMatchObject({
      economic_activity_usd: Number((2.5 * rate).toFixed(6)),
      usd_per_tao: rate,
      tao_usd_block: priced.block_number,
    });
    const econ = withAlphaUsdEconomics(economics, fresh, inside) as Row;
    expect((econ.subnets as Row[])[0].alpha_price_usd).toBe(0.1 * rate);
    expect(econ.tao_usd_unavailable).toBeUndefined();
    expect(
      (withAlphaVolumeUsd(volume, fresh, inside) as Row).total_volume_usd,
    ).toBe(112 * rate);
    expect(
      ((withChainAlphaVolumeUsd(chain, fresh, inside) as Row).network as Row)
        .total_volume_usd,
    ).toBe(750 * rate);

    // Past the bound every reader declines, saying why and how old.
    const stale = await readTaoUsdCurrentKv(kvEnv, past);
    const age = Math.floor((past - observedMs) / 1000);
    expect(blockEconomicsUsd(2.5, stale, past)).toMatchObject({
      economic_activity_usd: null,
      tao_usd_unavailable: "index_stale",
      tao_usd_age_seconds: age,
    });
    for (const out of [
      withAlphaUsdEconomics(economics, stale, past),
      withAlphaVolumeUsd(volume, stale, past),
      withChainAlphaVolumeUsd(chain, stale, past),
    ] as Row[]) {
      expect(out).toMatchObject({
        tao_usd_unavailable: "index_stale",
        tao_usd_age_seconds: age,
      });
      expect(out.tao_usd).toBeUndefined();
    }
  });

  it("a KV that refuses leaves the tick reporting its durable write", async () => {
    // Best-effort by design: the series is already durable by this point, and
    // a consumer with no cached reading declines rather than inventing a rate.
    stubRpc([{ result: LIVE_HEADER }, LIVE_BATCH]);
    const kvEnv = {
      ...(env as unknown as Record<string, unknown>),
      METAGRAPH_CONTROL: {
        put: async () => {
          throw new Error("KV unavailable");
        },
      },
    } as unknown as typeof env;
    await expect(ingestTaoUsdIndex(kvEnv, ctx)).resolves.toMatchObject({
      ok: true,
      written: true,
    });
  });

  it("writes only the typed series where a market store is bound, and fails on it", async () => {
    // Migration 0090: app.tao_usd_index is the view of market.tao_usd, which
    // takes no insert, so the typed write is the whole write and its failure
    // is the tick's.
    const written: Array<Record<string, unknown>> = [];
    const store = (writeTaoUsd: (row: Record<string, unknown>) => unknown) =>
      ({
        ...(env as unknown as Record<string, unknown>),
        MARKET_STORE: marketStoreDouble({ writeTaoUsd }),
      }) as unknown as typeof env;
    stubRpc([{ result: LIVE_HEADER }, LIVE_BATCH]);
    const result = await ingestTaoUsdIndex(
      store(async (row) => {
        written.push(row);
        return true;
      }),
      ctx,
    );
    expect(result).toMatchObject({ ok: true, written: true });
    expect(written).toHaveLength(1);
    expect(written[0].block_number).toBe(result.block_number);
    expect(written[0].usd_per_tao).toBe(result.usd_per_tao);
    expect(sqlCalls.some((c) => c.text.includes("tao_usd_index"))).toBe(false);

    stubRpc([{ result: LIVE_HEADER }, LIVE_BATCH]);
    await expect(
      ingestTaoUsdIndex(
        store(async () => {
          throw new Error("market.tao_usd refused");
        }),
        ctx,
      ),
    ).resolves.toEqual({ ok: false, reason: "tick_failed" });
  });

  it("is a recorded no-op with no endpoint configured", async () => {
    // Unset must not silently fall back to somebody's public node: which
    // endpoint we accept terms with is an ops decision.
    const { fetchMock } = stubRpc([]);
    await expect(
      ingestTaoUsdIndex({
        ...pgMockEnv(),
        ...mockNativeWriters(),
      } as unknown as typeof env),
    ).resolves.toEqual({
      ok: false,
      skipped: true,
      reason: "ETH_RPC_URL not configured",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("pins the batch to the height it just read", async () => {
    const { fetchMock, requests } = stubRpc([
      { result: LIVE_HEADER },
      LIVE_BATCH,
    ]);
    const result = await ingestTaoUsdIndex(env, ctx);
    expect(result).toMatchObject({
      ok: true,
      written: true,
      block_number: 26_550_702,
      price_basis: "wrapped_onchain_median",
      pool_count: 3,
    });
    expect(result.usd_per_tao).toBeCloseTo(179.35, 2);

    // Two requests per tick, and every call in the second one carries the
    // height from the first — ten `latest` calls would straddle blocks.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const batchBody = requests[1] as { params: [unknown, string] }[];
    expect(batchBody).toHaveLength(10);
    for (const entry of batchBody) {
      expect(entry.params[1]).toBe("0x19521ae");
    }
  });

  it("stores the row against the block's own timestamp", async () => {
    stubRpc([{ result: LIVE_HEADER }, LIVE_BATCH]);
    await ingestTaoUsdIndex(env, ctx);
    const insert = sqlCalls.find((c) =>
      c.text.includes("INSERT INTO tao_usd_index"),
    )!;
    expect(insert.values[0]).toBe(26_550_702);
    expect(insert.values[1]).toBe(1_796_314_007_000);
  });

  it("retries an unpriceable observation batch at the same block before writing", async () => {
    const partial = LIVE_BATCH.filter(
      (entry) => entry.id !== 1 && entry.id !== 7,
    );
    const { fetchMock, requests } = stubRpc([
      { result: LIVE_HEADER },
      partial,
      LIVE_BATCH,
    ]);

    await expect(
      observeThroughRetry(env, () => {
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(sqlCalls).toHaveLength(0);
      }),
    ).resolves.toMatchObject({
      ok: true,
      block_number: 26_550_702,
      price_basis: "wrapped_onchain_median",
      pool_count: 3,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(requests[2]).toEqual(requests[1]);
    const inserts = sqlCalls.filter((call) =>
      call.text.includes("INSERT INTO tao_usd_index"),
    );
    expect(inserts).toHaveLength(1);
    expect(inserts[0].values[1]).toBe(1_796_314_007_000);
    expect(inserts[0].values[2]).toBeCloseTo(179.35, 2);
  });

  it("keeps the normal request count when readable pools fail the liquidity floor", async () => {
    const observationIds = new Set([0, 1, 4, 7]);
    const noLiquidity = LIVE_BATCH.map((entry) =>
      observationIds.has(entry.id)
        ? entry
        : { ...entry, result: `0x${"0".repeat(64)}` },
    );
    const { fetchMock } = stubRpc([{ result: LIVE_HEADER }, noLiquidity]);

    await expect(ingestTaoUsdIndex(env, ctx)).resolves.toMatchObject({
      ok: true,
      price_basis: "insufficient_pools",
      usd_per_tao: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("reports a re-ingested height without failing", async () => {
    // Indistinguishable from a first write now, deliberately -- see the
    // "reports the write as issued" case above.
    pg.control.rows = [];
    stubRpc([{ result: LIVE_HEADER }, LIVE_BATCH]);
    await expect(ingestTaoUsdIndex(env, ctx)).resolves.toMatchObject({
      ok: true,
      written: true,
    });
  });

  it("still writes a null-with-reason row when pools do not read", async () => {
    // Requirement 4(a): one failing read costs its own pool, not the run. A
    // recorded refusal is more useful than a gap in the series.
    const noPools = LIVE_BATCH.filter((entry) => entry.id === 0);
    const { fetchMock } = stubRpc([{ result: LIVE_HEADER }, noPools], {
      throwOn: 2,
    });
    const result = await observeThroughRetry();
    expect(result).toMatchObject({
      ok: true,
      price_basis: "insufficient_pools",
      usd_per_tao: null,
      pool_count: 0,
    });
    const insert = sqlCalls.find((c) =>
      c.text.includes("INSERT INTO tao_usd_index"),
    )!;
    const pools = JSON.parse(String(insert.values[6]));
    expect(pools).toHaveLength(3);
    expect(pools.every((p: Row) => p.included === false)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("refuses an unreadable header rather than keying a row on now", async () => {
    stubRpc([{ result: null }, LIVE_BATCH]);
    await expect(ingestTaoUsdIndex(env, ctx)).resolves.toEqual({
      ok: false,
      reason: "block_header_unreadable",
    });
    expect(sqlCalls).toHaveLength(0);
  });

  it("refuses a header that parses but cannot be used", async () => {
    stubRpc([{ result: { number: "0x0", timestamp: "0x0" } }, LIVE_BATCH]);
    await expect(ingestTaoUsdIndex(env, ctx)).resolves.toEqual({
      ok: false,
      reason: "observation_unusable",
    });
    expect(sqlCalls).toHaveLength(0);
  });

  it("survives a transport failure as one missing minute", async () => {
    stubRpc([], { throwOn: 0 });
    await expect(ingestTaoUsdIndex(env, ctx)).resolves.toEqual({
      ok: false,
      reason: "tick_failed",
    });
  });

  it("treats a non-2xx from the endpoint as a failed tick", async () => {
    stubRpc([{ result: LIVE_HEADER }], { status: 429 });
    await expect(ingestTaoUsdIndex(env, ctx)).resolves.toEqual({
      ok: false,
      reason: "tick_failed",
    });
  });

  it("survives the write itself failing", async () => {
    pg.control.failNext = new Error("hyperdrive gone");
    stubRpc([{ result: LIVE_HEADER }, LIVE_BATCH]);
    await expect(ingestTaoUsdIndex(env, ctx)).resolves.toEqual({
      ok: false,
      reason: "tick_failed",
    });
  });
});

describe("readTaoUsdDays", () => {
  it("is no days, never a throw, when no store answers for the index", async () => {
    await expect(
      readTaoUsdDays({} as typeof env, 0, 86_400_000),
    ).resolves.toEqual([]);
  });
});

describe("the cron entrypoint", () => {
  it("runs the tick on its own schedule", async () => {
    stubRpc([{ result: LIVE_HEADER }, LIVE_BATCH]);
    const result = await worker.scheduled(
      { cron: TAO_USD_INDEX_CRON } as ScheduledController,
      env as never,
      ctx,
    );
    expect(result).toMatchObject({ ok: true, block_number: 26_550_702 });
  });

  it("ignores a schedule it does not own", async () => {
    const { fetchMock } = stubRpc([]);
    await expect(
      worker.scheduled(
        { cron: "0 * * * *" } as ScheduledController,
        env as never,
        ctx,
      ),
    ).resolves.toEqual({ ok: false, skipped: true, reason: "unknown cron" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
