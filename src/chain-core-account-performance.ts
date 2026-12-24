// The reads behind /api/v1/accounts/{ss58}/performance, shared by REST,
// GraphQL and MCP so the three cannot differ. The valuation is
// src/account-performance.ts's.
//
// Bounded end to end: at most 32 marks, PERFORMANCE_EVENT_CAP events in the
// range, and one whole-life read of the account's stake events only when the
// day rollup says it is small. An account past a bound gets the reason, never
// a figure over part of its records.
//
// Shared, too: one account and window is read once a minute however often it is
// asked for, and only PERFORMANCE_RUNNING accounts are read at a time in this
// process. The answer names the block it reaches (events_through_block), so a
// reader can see its age.
import {
  BURN_KINDS,
  buildAccountPerformance,
  declineAccountPerformance,
  isBurn,
  KEY_SWAP_KINDS,
  LENDING_STAKE_FIELDS,
  type AccountPerformance,
  type GainHistory,
  type PerformanceEvent,
} from "./account-performance.ts";
import {
  selectedAccountPerformanceStore,
  type AccountPerformanceStore,
  type PerformanceMark,
} from "./account-performance-store.ts";
import {
  chainCoreAccountEventRow,
  chainCoreAccountWindow,
  loadChainCoreAccountGroups,
  readChainCoreAccountFeed,
} from "./chain-core-account-feed.ts";
import {
  chainCoreNetwork,
  chainViewsStore,
  type ChainViewsStore,
} from "./chain-core-read.ts";
import { DEFAULT_CHAIN_NETWORK } from "./chain-network.ts";
import type { AccountFeedSelector } from "./history-account-feed.ts";
import {
  PERFORMANCE_STEP_DAYS,
  PERFORMANCE_WINDOW_DAYS,
} from "./route-limits.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";
import { createSharedReads, type SharedReads } from "./shared-reads.ts";
import { selectedStakeCapitalStore, totalTao } from "./stake-capital-store.ts";

const DAY_MS = 86_400_000;
const NETWORK = chainCoreNetwork(DEFAULT_CHAIN_NETWORK);

/** The most account events one answer rests on. */
export const PERFORMANCE_EVENT_CAP = 5_000;
/** How far before the first mark events are read: two days, for stake whose
 * observation runs behind the chain. */
export const PERFORMANCE_REPLAY_BLOCKS = 14_400;
/** The whole-life bounds of a gain: stake events, and events of any kind. */
export const PERFORMANCE_GAIN_EVENTS = 500;
export const PERFORMANCE_GAIN_ACCOUNT_EVENTS = 5_000;
/** Event keys one statement looks up. */
const KEYS_PER_STATEMENT = 500;

const BALANCE_KINDS = ["Transfer", "Deposit", "Withdraw"] as const;
const STAKE_KINDS = ["StakeAdded", "StakeRemoved"] as const;
/** What a gain is reckoned from: a burn uses up lots and sells nothing. */
const GAIN_KINDS: readonly string[] = [...STAKE_KINDS, ...BURN_KINDS];

/** (targets, network, head, network): the last block before each instant, and
 * the newest indexed block. */
const MARKS_SQL =
  "SELECT b.block_number::float8 AS block, " +
  "(extract(epoch FROM b.produced_at) * 1000)::float8 AS ms FROM (" +
  "SELECT x.block_number, x.produced_at FROM unnest(?::float8[]) AS t(ms) " +
  "CROSS JOIN LATERAL (SELECT block_number, produced_at FROM chain.blocks " +
  "WHERE network_id = ? AND produced_at < to_timestamp(t.ms / 1000) " +
  "ORDER BY produced_at DESC LIMIT 1) x UNION " +
  "SELECT block_number, produced_at FROM chain.blocks " +
  "WHERE block_number = ? AND network_id = ? AND produced_at IS NOT NULL) b " +
  "ORDER BY b.block_number";

/** (blocks, event indexes, network): each stake event's sixth field, its pool
 * fee in rao. The account index does not carry it. */
const FEES_SQL =
  "SELECT k.block::float8 AS block, k.event, (e.args -> 5)::text AS fee " +
  "FROM unnest(?::bigint[], ?::integer[]) AS k(block, event) " +
  "CROSS JOIN LATERAL (SELECT args FROM chain.events WHERE network_id = ? " +
  "AND block_number = k.block AND event_index = k.event LIMIT 1) e";

/** (blocks, event indexes, fields, network): the alpha, in rao, each lending
 * event took from or gave back to the holder's stake. What a buying long bought
 * is locked with the holder's own collateral, and was never their stake. */
const LENDING_SQL =
  "SELECT k.block::float8 AS block, k.event, (e.args ->> k.field)::float8 " +
  "- COALESCE((e.args ->> 'alpha_bought')::float8, 0) AS rao " +
  "FROM unnest(?::bigint[], ?::integer[], ?::text[]) AS k(block, event, field) " +
  "CROSS JOIN LATERAL (SELECT args FROM chain.events WHERE network_id = ? " +
  "AND block_number = k.block AND event_index = k.event LIMIT 1) e";

/** (blocks, event indexes, extrinsics, rao, additions, network, account):
 * whether the same TAO amount left another account's stake just before, or
 * entered one's just after, in the same extrinsic: stake transferred between
 * accounts, not traded. The LIMIT keeps this one step of the primary key per
 * event: without it the planner may join every stake event of the network. */
export const TRANSFERRED_SQL =
  "SELECT o.block::float8 AS block, o.event FROM unnest(?::bigint[], ?::integer[], " +
  "?::integer[], ?::bigint[], ?::boolean[]) AS o(block, event, extrinsic, rao, added) " +
  "CROSS JOIN LATERAL (SELECT 1 FROM chain.account_events x " +
  "JOIN chain.event_kinds t ON t.kind = x.kind WHERE x.network_id = ? " +
  "AND x.block_number = o.block " +
  "AND x.event_index BETWEEN CASE WHEN o.added THEN o.event - 6 ELSE o.event + 1 END " +
  "AND CASE WHEN o.added THEN o.event - 1 ELSE o.event + 6 END " +
  "AND x.extrinsic_index = o.extrinsic AND x.amount_rao = o.rao " +
  "AND x.coldkey <> (SELECT account FROM chain.accounts WHERE ss58 = ?) " +
  "AND t.name = CASE WHEN o.added THEN 'StakeRemoved' ELSE 'StakeAdded' END LIMIT 1) x";

const eventKey = (block: number, event: number) => `${block}:${event}`;

function* batches<T>(rows: readonly T[]) {
  for (let at = 0; at < rows.length; at += KEYS_PER_STATEMENT)
    yield rows.slice(at, at + KEYS_PER_STATEMENT);
}

/** One selection's events, oldest first, each stake event with its pool fee;
 * null when it holds more than `cap`, undefined when the core cannot answer. */
async function readEvents(
  env: unknown,
  chain: ChainViewsStore,
  selectors: readonly AccountFeedSelector[],
  cap: number,
): Promise<PerformanceEvent[] | null | undefined> {
  const read = await readChainCoreAccountFeed(
    env,
    selectors,
    DEFAULT_CHAIN_NETWORK,
    false,
    cap + 1,
  );
  if (!read) return undefined;
  if (read.rows.length > cap) return null;
  const events = read.rows
    .map((record): PerformanceEvent => {
      const row = chainCoreAccountEventRow(record);
      return {
        block: row.block_number!,
        event: row.event_index!,
        extrinsic: row.extrinsic_index,
        ms: row.observed_at!,
        kind: row.event_kind!,
        hotkey: row.hotkey,
        coldkey: row.coldkey,
        netuid: row.netuid,
        tao: row.amount_tao ?? 0,
        alpha: row.alpha_amount,
        fee: 0,
      };
    })
    .sort((a, b) => a.block - b.block || a.event - b.event);
  const stakes = events.filter((event) =>
    (STAKE_KINDS as readonly string[]).includes(event.kind),
  );
  const byKey = new Map(
    stakes.map((event) => [eventKey(event.block, event.event), event]),
  );
  for (const batch of batches(stakes)) {
    const rows = await chain.query<{
      block: number;
      event: number;
      fee: string | null;
    }>(FEES_SQL, [
      batch.map((event) => event.block),
      batch.map((event) => event.event),
      NETWORK,
    ]);
    for (const row of rows) {
      // A plain integer, or one wrapped in its newtype's single-element array.
      const rao = /^\[?(\d+)\]?$/.exec(row.fee ?? "");
      if (rao)
        byKey.get(eventKey(Number(row.block), Number(row.event)))!.fee =
          Number(rao[1]) / 1e9;
    }
  }
  const lending = new Map(
    events
      .filter((event) => Object.hasOwn(LENDING_STAKE_FIELDS, event.kind))
      .map((event) => [eventKey(event.block, event.event), event]),
  );
  for (const batch of batches([...lending.values()])) {
    const rows = await chain.query<{
      block: number;
      event: number;
      rao: number | null;
    }>(LENDING_SQL, [
      batch.map((event) => event.block),
      batch.map((event) => event.event),
      batch.map((event) => LENDING_STAKE_FIELDS[event.kind]),
      NETWORK,
    ]);
    for (const row of rows)
      lending.get(eventKey(Number(row.block), Number(row.event)))!.alpha =
        Number(row.rao) / 1e9;
  }
  return events;
}

/** Every stake event of the account's life, when that is a bounded read. */
async function readGainHistory(
  env: unknown,
  chain: ChainViewsStore,
  account: string,
): Promise<GainHistory> {
  const [groups, taken] = await Promise.all([
    loadChainCoreAccountGroups(
      env,
      [{ side: "coldkey", account }],
      DEFAULT_CHAIN_NETWORK,
    ),
    // A coldkey swap names the account that took over in the hotkey column.
    loadChainCoreAccountGroups(
      env,
      [{ side: "hotkey", account, kind: "ColdkeySwapped" }],
      DEFAULT_CHAIN_NETWORK,
    ),
  ]);
  if (!groups || !taken) return { unavailable: "history_unavailable" };
  // A swap moves whole positions with no stake event, so their cost is lost.
  // One on a single subnet (HotkeySwappedOnSubnet) is not: the position keeps
  // its coldkey and its subnet, which are what a gain is reckoned by.
  if (
    [...groups, ...taken].some((group) =>
      /^(Coldkey|Hotkey)Swapped$/.test(String(group.event_kind)),
    )
  )
    return { unavailable: "keys_were_swapped" };
  const isStake = (group: (typeof groups)[number]) =>
    GAIN_KINDS.includes(String(group.event_kind));
  // Before subnet pools (block 4,920,351) a stake event names no subnet and
  // buys no alpha, so it is no part of any gain: it neither counts toward the
  // bounds nor moves the read's first block.
  const dated = groups.filter(
    (group) => !(isStake(group) && group.netuid === null),
  );
  const stakes = dated.filter(isStake);
  const count = (rows: typeof groups) =>
    rows.reduce((sum, group) => sum + group.event_count, 0);
  if (
    count(stakes) > PERFORMANCE_GAIN_EVENTS ||
    count(dated) > PERFORMANCE_GAIN_ACCOUNT_EVENTS
  )
    return { unavailable: "too_many_stake_events" };
  if (stakes.length === 0) return { unavailable: null, events: [] };
  const events = await readEvents(
    env,
    chain,
    GAIN_KINDS.map((kind) => ({
      side: "coldkey" as const,
      account,
      kind,
      blockStart: Math.min(...stakes.map((group) => group.first_block)),
    })),
    PERFORMANCE_GAIN_EVENTS,
  );
  if (!events) return { unavailable: "history_unavailable" };
  const moved = new Set<string>();
  for (const batch of batches(events)) {
    const rows = await chain.query<{ block: number; event: number }>(
      TRANSFERRED_SQL,
      [
        batch.map((event) => event.block),
        batch.map((event) => event.event),
        batch.map((event) => event.extrinsic),
        batch.map((event) => Math.round(event.tao * 1e9)),
        batch.map((event) => event.kind === "StakeAdded"),
        NETWORK,
        account,
      ],
    );
    for (const row of rows)
      moved.add(eventKey(Number(row.block), Number(row.event)));
  }
  return {
    unavailable: null,
    events: events.map((event) => {
      const transferred = moved.has(eventKey(event.block, event.event));
      return {
        ...event,
        received: transferred && event.kind === "StakeAdded",
        sent: isBurn(event) || (transferred && event.kind === "StakeRemoved"),
      };
    }),
  };
}

/** Stake other accounts hold with this address or the hotkeys it owns. */
async function readDelegated(
  env: unknown,
  account: string,
  owned: readonly string[],
): Promise<AccountPerformance["delegated_by_others"]> {
  const store = selectedStakeCapitalStore(env);
  if (!store) return null;
  const hotkeys = [...new Set([account, ...owned])];
  const [pools, own] = await Promise.all([
    store.hotkeyPools(hotkeys),
    store.accountsHoldings([account], { includeYield: false }),
  ]);
  if (!pools || !own) return null;
  const mine = (own.byColdkey.get(account) ?? []).filter((row) =>
    hotkeys.includes(row.hotkey),
  );
  const all = totalTao(pools.rows);
  const held = totalTao(mine);
  return {
    hotkey_count: new Set(pools.rows.map((row) => row.hotkey)).size,
    // The account's own share is read apart, so a rounding step can cross 0.
    delegated_tao:
      all === null || held === null ? null : Math.max(0, all - held),
    captured_at:
      pools.capturedAt > 0 ? new Date(pools.capturedAt).toISOString() : null,
  };
}

/** The instants a window is marked at: UTC midnights, oldest first. */
export function performanceTargets(window: string, nowMs: number): number[] {
  const today = Math.floor(nowMs / DAY_MS) * DAY_MS;
  const targets: number[] = [];
  for (
    let ms = today - PERFORMANCE_WINDOW_DAYS[window]! * DAY_MS;
    ms <= today;
    ms += PERFORMANCE_STEP_DAYS[window]! * DAY_MS
  )
    targets.push(ms);
  return targets;
}

/** How long one account's answer serves every request for it. */
export const PERFORMANCE_SHARED_MS = 60_000;
/** Accounts read at once, and how many more may wait for a turn. */
export const PERFORMANCE_RUNNING = 2;
export const PERFORMANCE_WAITING = 8;
/** Answers held; the largest lists 1,000 movements and 1,000 rewards. */
const PERFORMANCE_SHARED_ENTRIES = 64;

/** Keyed by the bound store: the process's one, and each test's own. */
let shared = new WeakMap<
  AccountPerformanceStore,
  SharedReads<AccountPerformance>
>();
registerModuleStateReset("src/chain-core-account-performance.ts", () => {
  shared = new WeakMap();
});

/** One account's performance, from the read its other callers share. */
export async function loadAccountPerformance(
  env: unknown,
  ss58: string,
  { window, nowMs = Date.now() }: { window: string; nowMs?: number },
): Promise<AccountPerformance> {
  const store = selectedAccountPerformanceStore(env);
  const chain = chainViewsStore(env);
  if (!store || !chain)
    return declineAccountPerformance(ss58, window, "store_unavailable");
  let reads = shared.get(store);
  if (!reads) {
    reads = createSharedReads<AccountPerformance>({
      ttlMs: PERFORMANCE_SHARED_MS,
      entries: PERFORMANCE_SHARED_ENTRIES,
      running: PERFORMANCE_RUNNING,
      waiting: PERFORMANCE_WAITING,
      // An account past a bound stays past it; a failed read may not fail again.
      keep: ({ status, reason }) =>
        status === "measured" ||
        reason === "too_many_events" ||
        reason === "too_many_positions",
    });
    shared.set(store, reads);
  }
  return (
    (await reads.read(`${ss58}:${window}`, () =>
      readAccountPerformance(env, store, chain, ss58, window, nowMs),
    )) ?? declineAccountPerformance(ss58, window, "busy")
  );
}

async function readAccountPerformance(
  env: unknown,
  store: AccountPerformanceStore,
  chain: ChainViewsStore,
  ss58: string,
  window: string,
  nowMs: number,
): Promise<AccountPerformance> {
  const decline = (
    reason: Parameters<typeof declineAccountPerformance>[2],
  ): AccountPerformance => declineAccountPerformance(ss58, window, reason);
  try {
    const covered = await chainCoreAccountWindow(env, DEFAULT_CHAIN_NETWORK);
    if (!covered) return decline("history_incomplete");
    const targets = performanceTargets(window, nowMs);
    const blocks = await chain.query<PerformanceMark>(MARKS_SQL, [
      targets,
      NETWORK,
      covered.head,
      NETWORK,
    ]);
    const marks = blocks
      .map((row) => ({ block: Number(row.block), ms: Number(row.ms) }))
      .filter(
        (mark) => mark.block >= covered.floor && mark.block <= covered.head,
      );
    const [first] = marks;
    if (!first) return decline("history_incomplete");
    const blockStart = Math.max(
      covered.floor,
      first.block - PERFORMANCE_REPLAY_BLOCKS,
    );
    const events = await readEvents(
      env,
      chain,
      [
        ...[
          ...BALANCE_KINDS,
          ...STAKE_KINDS,
          "BasketClaimed",
          ...KEY_SWAP_KINDS,
          ...Object.keys(LENDING_STAKE_FIELDS),
          ...BURN_KINDS,
        ].map((kind) => ({
          side: "coldkey" as const,
          account: ss58,
          kind,
          blockStart,
        })),
        // A Transfer names its sender in the hotkey column, and a coldkey swap
        // the account that took over.
        ...["Transfer", "ColdkeySwapped"].map((kind) => ({
          side: "hotkey" as const,
          account: ss58,
          kind,
          blockStart,
        })),
      ],
      PERFORMANCE_EVENT_CAP,
    );
    if (events === undefined) return decline("history_incomplete");
    if (events === null) return decline("too_many_events");
    const state = await store.read(
      ss58,
      marks,
      [
        ...new Set(
          events.flatMap((event) =>
            event.netuid === null ? [] : event.netuid,
          ),
        ),
      ],
      // A Transfer's hotkey column is its sender, never a stake's hotkey.
      [
        ...new Set(
          events
            .filter((event) => event.kind !== "Transfer")
            .map((event) => event.hotkey)
            .filter((hotkey): hotkey is string => hotkey !== null),
        ),
      ],
    );
    if (state.overflow) return decline("too_many_positions");
    const [autoStaked, gains, delegated] = await Promise.all([
      loadChainCoreAccountGroups(
        env,
        [
          {
            side: "coldkey",
            account: ss58,
            kind: "AutoStakeAdded",
            observedStart: first.ms + 1,
          },
        ],
        DEFAULT_CHAIN_NETWORK,
      ),
      readGainHistory(env, chain, ss58),
      readDelegated(env, ss58, state.owned_hotkeys),
    ]);
    return buildAccountPerformance({
      ss58,
      window,
      requestedFrom: targets[0]!,
      marks,
      events,
      state,
      autoStaked: new Map(
        (autoStaked ?? []).map((group) => [
          Number(group.netuid),
          Number(group.total_alpha),
        ]),
      ),
      gains,
      delegated,
    });
  } catch (error) {
    console.error("account performance read failed:", error);
    return decline("read_failed");
  }
}
