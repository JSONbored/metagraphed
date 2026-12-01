import { HistorySourceCeilingSchema } from "../schemas-src/artifacts/history-source-ceiling.ts";
import { RUNTIME_CURATED_EVENT_KINDS } from "../schemas-src/artifacts/runtime-account-curation.ts";
import type { AccountEventsRow } from "../generated/lakehouse/types.ts";
import { ACCOUNT_EVENTS_COLUMNS } from "../generated/lakehouse/types.ts";
import { AccountEventsRowSchema } from "../schemas-src/lakehouse.ts";
import { feedOrder } from "./history-feed-tree.ts";
import {
  hotAccountPredicate,
  hotHistoryNumbers,
  readHotHistoryTail,
} from "./history-feed-hot-bridge.ts";
import { type ChainNetworkId, DEFAULT_CHAIN_NETWORK } from "./chain-network.ts";
import { TESTNET_RAW_CAPTURE_GENESIS_FLOOR } from "./raw-capture-floors.ts";
import { readSelectedHistorySegments } from "./indexed-history-store.ts";
import { loadHistoryBlockGeneration } from "./history-generation.ts";
import { parquetReadBudget, r2ParquetSource } from "./indexed-parquet.ts";
import { historyAssetSource } from "./history-asset-source.ts";
import { recordIndexedHistoryFailure } from "./indexed-history-status.ts";
import { requireRetainedHistoryAnswer } from "./retained-history-store.ts";
import {
  loadChainCoreAccountFeed,
  loadChainCoreAccountGroups,
} from "./chain-core-account-feed.ts";
import {
  loadArchiveAccountFeed,
  loadArchiveAccountGroups,
} from "./archive-account-feeds.ts";
import {
  loadRuntimeAccountCuration,
  readRuntimeCurationObject,
  excludeRuntimeCorrectedRows,
  validateRuntimeCorrectedRows,
} from "./runtime-account-curation.ts";
import {
  iterateAccountFeed,
  mergeAccountFeedPage,
  mergeAccountFeedEntries,
  validateAccountFeed,
  type AccountFeedSelector,
  type IndexedAccountFeedEntry,
} from "./history-account-feed.ts";
import {
  accountFeedReadAhead,
  foldAccountFeedGroups,
  type AccountFeedGroup,
} from "./history-account-feed-groups.ts";

type Bucket = Pick<R2Bucket, "get">;

/** Missing qualification preserves the migration path. A corrupt selected
 * index fails closed, and must never turn into either an empty page or SQL. */
export function loadIndexedAccountFeedPage(
  env: unknown,
  selectors: readonly AccountFeedSelector[],
  limit: number,
  offset = 0,
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<AccountEventsRow[] | null | undefined> {
  return requireRetainedHistoryAnswer(
    env,
    loadSelectedAccountFeed(
      env,
      selectors,
      network,
      false,
      (streams) => mergeAccountFeedPage(streams, limit, offset),
      limit + offset,
    ),
  );
}

export async function loadIndexedAccountFeedGroups(
  env: unknown,
  selectors: readonly AccountFeedSelector[],
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<AccountFeedGroup[] | null | undefined> {
  // An account's lifetime groups come from the archive's postings totals
  // (ADR 0032) when they reach genesis; a fold wholly inside the chain core's
  // window from its day rollup (migration 0076); every other fold reads rows.
  const totals = await loadArchiveAccountGroups(env, selectors, network);
  if (totals) return totals.groups;
  const rolled = await loadChainCoreAccountGroups(env, selectors, network);
  if (rolled) return rolled;
  return requireRetainedHistoryAnswer(
    env,
    loadSelectedAccountFeed(
      env,
      selectors,
      network,
      true,
      foldAccountFeedGroups,
    ),
  );
}

/** An account's groups over the archive's indexed window and the chain core
 * above it, when its lifetime is not indexed whole yet: what the account
 * summary answers, labelled as a window, until the archive reaches genesis. */
export async function loadIndexedAccountWindowGroups(
  env: unknown,
  selectors: readonly AccountFeedSelector[],
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<AccountFeedGroup[] | undefined> {
  return (await loadArchiveAccountGroups(env, selectors, network, true))
    ?.groups;
}

/** Stream one complete qualified selection into a bounded route aggregate. */
export function loadIndexedAccountFeedAggregate<T>(
  env: unknown,
  selectors: readonly AccountFeedSelector[],
  consume: (rows: AsyncGenerator<AccountEventsRow>) => Promise<T>,
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<T | null | undefined> {
  return requireRetainedHistoryAnswer(
    env,
    loadSelectedAccountFeed(env, selectors, network, true, (streams) =>
      consume(mergeAccountFeedEntries(streams)),
    ),
  );
}

async function loadSelectedAccountFeed<T>(
  env: unknown,
  selectors: readonly AccountFeedSelector[],
  network: ChainNetworkId,
  aggregate: boolean,
  consume: (streams: AsyncGenerator<IndexedAccountFeedEntry>[]) => Promise<T>,
  pageSize?: number,
): Promise<T | null | undefined> {
  try {
    if (selectors.length < 1 || selectors.length > (aggregate ? 4 : 2))
      throw new Error("Account feed selector count exceeds budget");
    // The chain core first, wherever it answers whole: a page it fills, or a
    // request inside its window (src/chain-core-account-feed.ts). The archive
    // is opened only for what lies below the core's floor.
    const covered = await loadChainCoreAccountFeed(
      env,
      selectors,
      network,
      aggregate,
      consume,
      pageSize,
      true,
    );
    if (covered !== undefined) return covered;
    // The archive's account index below the chain core's floor, with the core
    // above it (ADR 0031), when the two answer this request; otherwise the
    // reads below.
    const archived = await loadArchiveAccountFeed(
      env,
      selectors,
      network,
      aggregate,
      consume,
      pageSize,
    );
    if (archived !== undefined) return archived;
    const segments = await readSelectedHistorySegments(
      env,
      "account_events",
      network,
    );
    // The chain core's own window (ADR 0029 phase 1b) answers what the
    // archive's account feeds cannot, and declines whatever it cannot answer
    // whole: while no account_events generation is selected, and while the
    // selected ones are not yet an account index. The archive tier selects
    // account_events by block before it publishes their account feeds or a
    // source ceiling, and before it reaches the request's start; answering
    // "unavailable" there turned every account timeline into a 503.
    const chainCore = () =>
      loadChainCoreAccountFeed(
        env,
        selectors,
        network,
        aggregate,
        consume,
        pageSize,
      );
    if (!segments) return await chainCore();
    const floor = network === "mainnet" ? 0 : TESTNET_RAW_CAPTURE_GENESIS_FLOOR;
    const requestedStart = Math.max(
      floor,
      Math.min(...selectors.map((s) => s.blockStart ?? floor)),
    );
    if (segments[0].firstBlock > requestedStart) return await chainCore();
    const bucket = (env as { METAGRAPH_ARCHIVE: Bucket }).METAGRAPH_ARCHIVE;
    const base = `metagraph/indexed-history/v1/${network}/account_events`;
    const ceilingKey = `${base}/source-ceiling.json`;
    const before = await bucket.get(ceilingKey);
    if (!before) return await chainCore();
    if (before.size > 8192)
      throw new Error("Account feed source ceiling exceeds budget");
    const ceiling = HistorySourceCeilingSchema.parse(await before.json());
    if (
      ceiling.network !== network ||
      ceiling.table !== "account_events" ||
      !before.etag
    )
      throw new Error("Account feed source ceiling scope mismatch");
    const requestedEnd = Math.min(
      ceiling.through,
      Math.max(...selectors.map((s) => s.blockEnd ?? ceiling.through)),
    );
    const hot = await readHotHistoryTail(
      env,
      "account_events",
      segments.at(-1)!.lastBlock,
      requestedEnd,
      network,
      ACCOUNT_EVENTS_COLUMNS,
      hotAccountPredicate(selectors),
      pageSize,
    );
    if (!hot) return undefined;
    const source = historyAssetSource(
      env,
      historyAssetSource(env, r2ParquetSource(bucket), "NATIVE_HISTORY"),
      "ACCOUNT_HISTORY",
    );
    const budget = aggregate
      ? parquetReadBudget(128 * 1024 * 1024, 1024)
      : parquetReadBudget(24 * 1024 * 1024, 128);
    const readPage = aggregate
      ? accountFeedReadAhead(source, budget)
      : undefined;
    const correction = await loadRuntimeAccountCuration(
      bucket,
      source,
      network,
      budget,
    );
    if (correction && correction.selection.lastBlock > ceiling.through)
      return undefined;
    if (
      !correction &&
      selectors.some(
        (selector) =>
          (RUNTIME_CURATED_EVENT_KINDS as readonly string[]).includes(
            selector.kind ?? "",
          ) && selector.kind !== "RootClaimed",
      )
    )
      return undefined;
    const streams = [];
    for (const segment of segments) {
      if (
        segment.lastBlock < requestedStart ||
        segment.firstBlock > requestedEnd
      )
        continue;
      const object = await bucket.get(
        `${base}/generations/${segment.generation}/accounts/v1/manifest.json`,
      );
      if (!object) return await chainCore();
      if (object.size > 16 * 1024)
        throw new Error("Account feed manifest exceeds budget");
      const feed = validateAccountFeed(await object.json(), {
        ...segment,
        table: "account_events",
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
          "Account feed source census differs from its generation",
        );
      for (const selector of selectors) {
        const rows = iterateAccountFeed(
          source,
          feed,
          selector,
          budget,
          readPage,
        );
        streams.push(
          correction ? excludeRuntimeCorrectedRows(rows, correction) : rows,
        );
      }
    }
    if (
      correction &&
      correction.selection.lastBlock >= requestedStart &&
      correction.selection.firstBlock <= requestedEnd
    ) {
      const feed = validateAccountFeed(
        await readRuntimeCurationObject(
          source,
          correction.accountManifest,
          budget,
        ),
        correction.selection,
      );
      const generation = await loadHistoryBlockGeneration(
        source,
        correction.selection.blockManifest,
        correction.selection,
        budget,
      );
      if (
        feed.rows !== correction.rows ||
        generation.rows !== correction.rows ||
        feed.sourceSnapshot !== correction.sourceSnapshot ||
        generation.sourceSnapshot !== correction.sourceSnapshot
      )
        throw new Error(
          "Runtime correction feed census differs from its source",
        );
      for (const selector of selectors)
        streams.push(
          validateRuntimeCorrectedRows(
            iterateAccountFeed(source, feed, selector, budget, readPage),
            correction,
          ),
        );
    }
    if (hot.length)
      streams.push(
        (async function* () {
          for (const record of hot) {
            const row = AccountEventsRowSchema.required().parse(
              hotHistoryNumbers(record, ["amount_tao", "alpha_amount"]),
            );
            yield {
              token:
                "0".repeat(64) +
                feedOrder(
                  row.observed_at!,
                  row.block_number!,
                  row.event_index!,
                ) +
                "0".repeat(72),
              row,
            };
          }
        })(),
      );
    const rows = await consume(streams);
    const after = await bucket.get(ceilingKey);
    return after !== null && after.etag === before.etag ? rows : undefined;
  } catch {
    recordIndexedHistoryFailure();
    return null;
  }
}

/** Only newly curated historical kinds augment the legacy lifetime fold.
 * RootClaimed identities were already counted; their repaired amounts are
 * handled by ordinary corrected pages and native analytics. */
export async function loadRuntimeAccountSummaryGroups(
  env: unknown,
  account: string,
  observedEnd: number,
): Promise<AccountFeedGroup[] | null | undefined> {
  const bucket = (env as { METAGRAPH_ARCHIVE?: Bucket } | null | undefined)
    ?.METAGRAPH_ARCHIVE;
  if (!bucket) return undefined;
  try {
    const source = historyAssetSource(
      env,
      historyAssetSource(env, r2ParquetSource(bucket), "NATIVE_HISTORY"),
      "ACCOUNT_HISTORY",
    );
    const budget = parquetReadBudget(128 * 1024 * 1024, 1024);
    const correction = await loadRuntimeAccountCuration(
      bucket,
      source,
      DEFAULT_CHAIN_NETWORK,
      budget,
    );
    if (!correction) return undefined;
    const feed = validateAccountFeed(
      await readRuntimeCurationObject(
        source,
        correction.accountManifest,
        budget,
      ),
      correction.selection,
    );
    const generation = await loadHistoryBlockGeneration(
      source,
      correction.selection.blockManifest,
      correction.selection,
      budget,
    );
    if (
      feed.rows !== correction.rows ||
      generation.rows !== correction.rows ||
      feed.sourceSnapshot !== correction.sourceSnapshot ||
      generation.sourceSnapshot !== correction.sourceSnapshot
    )
      throw new Error("Runtime summary correction differs from its source");
    const readPage = accountFeedReadAhead(source, budget);
    const streams = (["hotkey", "coldkey"] as const).map((side) =>
      (async function* () {
        for await (const entry of validateRuntimeCorrectedRows(
          iterateAccountFeed(
            source,
            feed,
            { side, account, observedEnd },
            budget,
            readPage,
          ),
          correction,
        ))
          if (entry.row.event_kind !== "RootClaimed") yield entry;
      })(),
    );
    return await foldAccountFeedGroups(streams);
  } catch {
    recordIndexedHistoryFailure();
    return null;
  }
}
