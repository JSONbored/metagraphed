import { HistorySourceCeilingSchema } from "../schemas-src/artifacts/history-source-ceiling.ts";
import type { HistoryBlockGeneration } from "../schemas-src/artifacts/history-generation.ts";
import { ExtrinsicsRowSchema } from "../schemas-src/lakehouse.ts";
import type { ExtrinsicsRow } from "../generated/lakehouse/types.ts";
import { type ChainNetworkId, DEFAULT_CHAIN_NETWORK } from "./chain-network.ts";
import { TESTNET_RAW_CAPTURE_GENESIS_FLOOR } from "./raw-capture-floors.ts";
import {
  catalogRow,
  readSelectedHistorySegments,
} from "./indexed-history-store.ts";
import {
  loadHistoryBlockGeneration,
  readHistoryPointers,
} from "./history-generation.ts";
import { parquetReadBudget, r2ParquetSource } from "./indexed-parquet.ts";
import { historyAssetSource } from "./history-asset-source.ts";
import { recordIndexedHistoryFailure } from "./indexed-history-status.ts";
import { requireRetainedHistoryAnswer } from "./retained-history-store.ts";
import {
  iterateExtrinsicFeed,
  extrinsicFeedPage,
  validateExtrinsicFeed,
  type ExtrinsicFeedSelector,
} from "./history-extrinsic-feed.ts";

type Bucket = Pick<R2Bucket, "get">;

/**
 * How long one archive page may take before the read gives up and says so.
 *
 * The archive walks block manifests (up to 8 MB a segment) and a feed across
 * every selected generation, one after another, under a byte and read budget
 * but no clock: an account whose history reaches below the chain core's
 * window ran the account extrinsics route into the 30 s request timeout twice
 * on 2026-12-03, with nothing logged. Past this the caller answers what the
 * core holds, labelled as a window answer, or declines with
 * history_unavailable; a client retries a decline, and nobody waits 30 s.
 */
export const INDEXED_EXTRINSIC_FEED_DEADLINE_MS = 1_500;

/** What the caller needs of the archive beyond the selector itself. */
export interface IndexedExtrinsicFeedBounds {
  /** The newest block the archive must hold for its rows to meet the
   * caller's own (one below the chain core's floor): a source ceiling below
   * it leaves blocks neither store answers, so the archive declines. */
  reach?: number;
  /** Overrides INDEXED_EXTRINSIC_FEED_DEADLINE_MS. */
  deadlineMs?: number;
}

/** The archive read's own reason for not answering, logged once where it
 * happens so a slow or failing read is never silent. */
function logIndexedExtrinsicFeed(reason: string): void {
  console.error(
    JSON.stringify({
      event: "indexed-extrinsic-feed",
      ok: false,
      reason: reason.slice(0, 300),
    }),
  );
}

/** Thrown by the archive's own reads once the deadline has passed, so the
 * walk stops at its next read instead of running on behind an answer. */
class IndexedExtrinsicFeedDeadline extends Error {}

/** Only a full, source-fenced selected generation may replace SQL, including
 * empty results. Invalid indexes fail closed instead of starting another scan. */
export async function loadIndexedExtrinsicFeedPage(
  env: unknown,
  selector: ExtrinsicFeedSelector,
  limit: number,
  offset = 0,
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
  bounds: IndexedExtrinsicFeedBounds = {},
): Promise<ExtrinsicsRow[] | null | undefined> {
  const ms = bounds.deadlineMs ?? INDEXED_EXTRINSIC_FEED_DEADLINE_MS;
  const deadline = Date.now() + ms;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<"deadline">((resolve) => {
    timer = setTimeout(() => resolve("deadline"), ms);
  });
  const answer = await Promise.race([
    loadSelectedExtrinsicFeedPage(
      env,
      selector,
      limit,
      offset,
      network,
      bounds.reach,
      deadline,
    ),
    expired,
  ]).finally(() => clearTimeout(timer));
  if (answer === "deadline") {
    recordIndexedHistoryFailure();
    logIndexedExtrinsicFeed(`deadline: no page within ${ms} ms`);
  }
  return requireRetainedHistoryAnswer(
    env,
    Promise.resolve(answer === "deadline" ? undefined : answer),
  );
}

async function loadSelectedExtrinsicFeedPage(
  env: unknown,
  selector: ExtrinsicFeedSelector,
  limit: number,
  offset: number,
  network: ChainNetworkId,
  reach: number | undefined,
  deadline: number,
): Promise<ExtrinsicsRow[] | null | undefined> {
  try {
    const segments = await readSelectedHistorySegments(
      env,
      "extrinsics",
      network,
    );
    if (!segments) return undefined;
    const floor = network === "mainnet" ? 0 : TESTNET_RAW_CAPTURE_GENESIS_FLOOR;
    const requestedStart = Math.max(floor, selector.blockStart ?? floor);
    if (segments[0].firstBlock > requestedStart) return undefined;
    const archive = (env as { METAGRAPH_ARCHIVE: Bucket }).METAGRAPH_ARCHIVE;
    const bucket: Bucket = {
      get: ((...args: Parameters<Bucket["get"]>) => {
        if (Date.now() > deadline) throw new IndexedExtrinsicFeedDeadline();
        return archive.get(...args);
      }) as Bucket["get"],
    };
    const base = `metagraph/indexed-history/v1/${network}/extrinsics`;
    const ceilingKey = `${base}/source-ceiling.json`;
    const before = await bucket.get(ceilingKey);
    if (!before) return undefined;
    if (before.size > 8192)
      throw new Error("Extrinsic feed source ceiling exceeds budget");
    const ceiling = HistorySourceCeilingSchema.parse(await before.json());
    if (
      ceiling.network !== network ||
      ceiling.table !== "extrinsics" ||
      !before.etag
    )
      throw new Error("Extrinsic feed source ceiling scope mismatch");
    if (reach !== undefined && ceiling.through < reach) {
      logIndexedExtrinsicFeed(
        `source ceiling ${ceiling.through} below the requested reach ${reach}`,
      );
      return undefined;
    }
    const requestedEnd = Math.min(
      ceiling.through,
      selector.blockEnd ?? ceiling.through,
    );
    // No store holds rows past the newest segment: the archive answers only
    // windows it covers, and declines the rest to the caller's own owner.
    if (requestedEnd > segments.at(-1)!.lastBlock) return undefined;
    const source = historyAssetSource(
        env,
        historyAssetSource(env, r2ParquetSource(bucket), "NATIVE_HISTORY"),
      ),
      budget = parquetReadBudget(128 * 1024 * 1024, 1024);
    const generations = new Map<string, HistoryBlockGeneration>(),
      streams = [];
    for (const segment of segments) {
      if (
        segment.lastBlock < requestedStart ||
        segment.firstBlock > requestedEnd
      )
        continue;
      const object = await bucket.get(
        `${base}/generations/${segment.generation}/feeds/v1/manifest.json`,
      );
      if (!object) return undefined;
      if (object.size > 16 * 1024)
        throw new Error("Extrinsic feed manifest exceeds budget");
      const feed = validateExtrinsicFeed(await object.json(), {
        ...segment,
        table: "extrinsics",
      });
      const generation = await loadHistoryBlockGeneration(
        source,
        segment.blockManifest,
        segment,
        budget,
      );
      if (
        feed.rows !== generation.rows ||
        feed.sourceSnapshot !== generation.sourceSnapshot
      )
        throw new Error(
          "Extrinsic feed source census differs from its generation",
        );
      generations.set(segment.generation, generation);
      streams.push(iterateExtrinsicFeed(source, feed, selector, budget));
    }
    const output = new Map<string, ExtrinsicsRow>();
    const page = await extrinsicFeedPage(streams, limit, offset);
    for (const [identity, generation] of generations) {
      const pointers = page.filter(
        (pointer) => pointer.generation === identity,
      );
      const records = await readHistoryPointers(
        source,
        generation,
        generation,
        pointers,
        budget,
      );
      records.forEach((record, index) => {
        const pointer = pointers[index],
          row = ExtrinsicsRowSchema.required().parse(catalogRow(record));
        for (const key of Object.keys(
          pointer.filter,
        ) as (keyof typeof pointer.filter)[])
          if (row[key] !== pointer.filter[key])
            throw new Error(
              "Extrinsic feed pointer differs from its retained row",
            );
        output.set(pointer.token.slice(64), row);
      });
    }
    const after = await bucket.get(ceilingKey);
    return after !== null && after.etag === before.etag
      ? page.map((pointer) => output.get(pointer.token.slice(64))!)
      : undefined;
  } catch (error) {
    // The race has already answered and logged a deadline.
    if (error instanceof IndexedExtrinsicFeedDeadline) return undefined;
    recordIndexedHistoryFailure();
    logIndexedExtrinsicFeed(
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}
