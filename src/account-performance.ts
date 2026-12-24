// How and why one account's value changed over a window (GET
// /api/v1/accounts/{ss58}/performance): pure valuation, reconciliation and
// gains. The loader (src/chain-core-account-performance.ts) hands in the reads.
//
// THE IDENTITY. Between two marks,
//   end = begin + external flows + rewards + market change - fees + residual,
// and every component but the residual is measured on its own: flows, fees and
// claims from the account's events, pool growth from alpha per share, market
// change from the pool's spot price. Nothing is solved for except the residual,
// which is always shown.
//
// WHAT IS NOT A FLOW. Buying stake moves TAO from the balance to a subnet's
// own account, as a Balances transfer, and then records StakeAdded. That
// transfer is one leg of the purchase, never a withdrawal. Stake moved between
// two hotkeys inside one subnet is a StakeRemoved and, at the next event, a
// StakeAdded of the same amounts: a move, not a sale and a purchase.
//
// A KEY SWAP IS A FLOW. A coldkey swap hands every position to another account,
// and a hotkey swap moves the account's own from one hotkey to another, with no
// stake event for either. What appeared or left with one is stake received,
// sent or moved, at the next mark's spot price; it is never a reward. An
// emission credited between the swap and that mark is inside it.
//
// LENDING COLLATERAL IS A FLOW. A long takes its collateral out of the holder's
// stake and puts back what is left when it ends, and a short backed by root
// stake draws its costs from it, none of it with a stake event. The event has
// the amount, so what the stake earned beside it stays a reward. A buying long
// names no hotkey: the position on its subnet that shows the change is the one.
//
// A BURN IS SPENT. Burning or recycling alpha takes it out of the holder's
// stake with no stake event, and minting gamma from stake burns it too. It went
// to nobody, so it is its own component and, like a payment to a subnet, counts
// against the account's return.
//
// SHARES ARE OBSERVED, EVENTS ARE EXACT. A mark's stake is the shares last
// observed plus every stake event after that observation, so a pass that runs
// behind the chain does not become an unexplained change.
import type { z } from "zod";
import type {
  AccountPerformanceArtifactSchema,
  AccountPerformanceGainSchema,
  AccountPerformancePointSchema,
  AccountPerformancePositionSchema,
  AccountPerformanceRewardSchema,
  AccountPerformanceTransactionSchema,
  PERFORMANCE_UNAVAILABLE,
} from "../schemas-src/routes/account-performance.ts";
import type {
  PerformanceMark,
  PerformanceStateRead,
} from "./account-performance-store.ts";
import { SITE_ORIGIN } from "./contracts.ts";
import { round9 } from "./lib/rao.ts";
import { computeStakeQuote } from "./stake-quote.ts";
import { protocolSubnetNetuid } from "./subnet-accounts.ts";

export type AccountPerformance = z.infer<
  typeof AccountPerformanceArtifactSchema
>;
type Point = z.infer<typeof AccountPerformancePointSchema>;
type Position = z.infer<typeof AccountPerformancePositionSchema>;
type Transaction = z.infer<typeof AccountPerformanceTransactionSchema>;
type Reward = z.infer<typeof AccountPerformanceRewardSchema>;
type Gain = z.infer<typeof AccountPerformanceGainSchema>;
export type PerformanceUnavailable = (typeof PERFORMANCE_UNAVAILABLE)[number];

/** Rows of each list one response carries; the counts cover every row. */
export const PERFORMANCE_LIST_CAP = 1_000;

/** One account event, parsed: TAO and alpha in whole units. */
export interface PerformanceEvent {
  block: number;
  event: number;
  extrinsic: number | null;
  ms: number;
  kind: string;
  hotkey: string | null;
  coldkey: string | null;
  netuid: number | null;
  tao: number;
  alpha: number | null;
  /** A stake event's pool fee: alpha on a removal, TAO on an addition. */
  fee: number;
}

/** One movement: its effect on the balance, and on the stake. */
interface Movement {
  row: Transaction;
  /** Signed change of the balance. */
  cash: number;
  /** Signed change of the stake, the pool fee included. */
  stake: number;
  /** Pool fee: alpha when the stake falls, TAO when it rises. */
  fee: number;
  /** TAO that entered or left with another account, at the chain's value. */
  external: number;
}

/** Rao precision, and never the negative zero a subtraction leaves. */
const amount = (value: number) => round9(value) + 0;

/** Which of the group's transfers a stake event's TAO went through. */
function take(legs: number[], tao: number): boolean {
  const at = legs.indexOf(tao);
  if (at < 0) return false;
  legs.splice(at, 1);
  return true;
}

/** Whether `next` is the other half of a move within one subnet. */
const halves = (
  event: PerformanceEvent,
  next: PerformanceEvent | undefined,
): next is PerformanceEvent =>
  event.kind === "StakeRemoved" &&
  next?.kind === "StakeAdded" &&
  next.event === event.event + 1 &&
  next.netuid === event.netuid &&
  next.tao === event.tao &&
  next.alpha === event.alpha;

/** The account's events, oldest first, as movements. One extrinsic's events
 * are read together: that is what tells a purchase's TAO leg from a payment. */
export function accountMovements(
  events: readonly PerformanceEvent[],
  account: string,
): Movement[] {
  const groups = new Map<string, PerformanceEvent[]>();
  for (const event of events) {
    const key = `${event.block}:${event.extrinsic}`;
    const group = groups.get(key);
    if (group) group.push(event);
    else groups.set(key, [event]);
  }
  const movements: Movement[] = [];
  for (const group of groups.values()) {
    const paid: number[] = [];
    const received: number[] = [];
    const add = (
      event: PerformanceEvent,
      kind: Transaction["kind"],
      change: { cash?: number; stake?: number; external?: number },
      counterparty: string | null = null,
    ) => {
      const { cash = 0, stake = 0, external = 0 } = change;
      const alpha = stake < 0 ? stake - event.fee : stake;
      movements.push({
        row: {
          block: event.block,
          event_index: event.event,
          extrinsic_index: event.extrinsic,
          at: new Date(event.ms).toISOString(),
          kind,
          netuid: event.netuid,
          hotkey: alpha === 0 ? null : event.hotkey,
          counterparty,
          tao: amount(cash || external || Math.sign(stake) * event.tao),
          alpha: alpha === 0 ? null : amount(alpha),
          source_url: `${SITE_ORIGIN}/events/${event.block}/${event.event}`,
        },
        cash,
        stake: alpha,
        fee: event.fee,
        external,
      });
    };
    const pools: { event: PerformanceEvent; netuid: number }[] = [];
    const fees: PerformanceEvent[] = [];
    const stakes: PerformanceEvent[] = [];
    for (const event of group) {
      if (event.kind === "Transfer") {
        // A Transfer's hotkey is its sender and its coldkey its recipient.
        if (event.hotkey === event.coldkey) continue;
        const out = event.hotkey === account;
        const other = out ? event.coldkey : event.hotkey;
        const netuid = protocolSubnetNetuid(other);
        if (netuid === null) {
          const cash = out ? -event.tao : event.tao;
          add(
            event,
            out ? "withdrawal" : "deposit",
            { cash, external: cash },
            other,
          );
        } else {
          pools.push({ event, netuid });
          (out ? paid : received).push(event.tao);
        }
      } else if (event.kind === "Withdraw" || event.kind === "Deposit") {
        fees.push(event);
      } else if (event.kind === "BasketClaimed") {
        add({ ...event, netuid: 0 }, "root_claim", { stake: event.tao });
      } else stakes.push(event);
    }
    for (let i = 0; i < stakes.length; i++) {
      const event = stakes[i]!;
      const alpha = event.alpha ?? 0;
      if (halves(event, stakes[i + 1])) {
        add(event, "move_out", { stake: -alpha });
        add(stakes[++i]!, "move_in", { stake: alpha });
      } else if (event.kind === "StakeRemoved") {
        if (take(received, event.tao))
          add(event, "sell", { stake: -alpha, cash: event.tao });
        else add(event, "stake_sent", { stake: -alpha, external: -event.tao });
      } else if (take(paid, event.tao)) {
        add(event, "buy", { stake: alpha, cash: -event.tao });
      } else {
        add(event, "stake_received", { stake: alpha, external: event.tao });
      }
    }
    // Pool transfers no stake event accounts for.
    for (const { event, netuid } of pools) {
      const out = event.hotkey === account;
      if (!take(out ? paid : received, event.tao)) continue;
      add(
        { ...event, netuid },
        "protocol_payment",
        { cash: out ? -event.tao : event.tao },
        out ? event.coldkey : event.hotkey,
      );
    }
    const net = amount(
      fees.reduce(
        (sum, event) =>
          sum + (event.kind === "Deposit" ? event.tao : -event.tao),
        0,
      ),
    );
    if (net !== 0) add(fees[0]!, net < 0 ? "fee" : "credit", { cash: net });
  }
  return movements.sort(
    (a, b) =>
      a.row.block - b.row.block || a.row.event_index - b.row.event_index,
  );
}

/** Events that move whole positions and leave no stake event. */
export const KEY_SWAP_KINDS = [
  "ColdkeySwapped",
  "HotkeySwapped",
  "HotkeySwappedOnSubnet",
] as const;
const isKeySwap = (event: PerformanceEvent) =>
  (KEY_SWAP_KINDS as readonly string[]).includes(event.kind);

/** Lending events that take alpha out of the holder's own stake or put it back,
 * with the field that holds how much. `BuyLongOpened` locks what it bought too:
 * the reader takes that off. A short's root collateral stays in the holder's
 * stake; only what is drawn from it leaves. */
export const LENDING_STAKE_FIELDS: Readonly<Record<string, string>> = {
  BuyLongOpened: "collateral_locked",
  LongOpened: "collateral",
  ShortRootCollateralDrawn: "drawn",
  BuyLongClosed: "collateral_returned",
  LongClosed: "collateral_returned",
  BuyLongDefaulted: "alpha_refunded",
  LongDefaulted: "alpha_refunded",
  BuyLongExpired: "alpha_refunded",
  LongExpired: "alpha_refunded",
};
/** Events that destroy the holder's own stake; each states how much. */
export const BURN_KINDS = ["AlphaBurned", "AlphaRecycled"] as const;
export const isBurn = (event: PerformanceEvent) =>
  (BURN_KINDS as readonly string[]).includes(event.kind);
const STAKE_TAKES: readonly string[] = [
  "BuyLongOpened",
  "LongOpened",
  "ShortRootCollateralDrawn",
  ...BURN_KINDS,
];
/** Whether an event changes the holder's stake by an amount it states, with no
 * stake event beside it. */
const isUnstaked = (event: PerformanceEvent) =>
  isBurn(event) || Object.hasOwn(LENDING_STAKE_FIELDS, event.kind);

const pairKey = (netuid: number | null, hotkey: string | null) =>
  `${netuid}:${hotkey}`;

interface Holding {
  netuid: number;
  hotkey: string;
  owned: boolean;
  /** Alpha at each mark, null where the pool was not observed. */
  alpha: (number | null)[];
  rate: (number | null)[];
  moves: Movement[];
}

export interface PerformanceInput {
  ss58: string;
  window: string;
  requestedFrom: number;
  marks: readonly PerformanceMark[];
  events: readonly PerformanceEvent[];
  state: PerformanceStateRead;
  /** Alpha auto-staked for this account over the range, by subnet. */
  autoStaked: ReadonlyMap<number, number>;
  gains: GainHistory;
  delegated: AccountPerformance["delegated_by_others"];
}

/** The whole-life stake events the gains rest on, or why they are not held. */
export type GainHistory =
  | { unavailable: Gain["unavailable"] & string }
  | {
      unavailable: null;
      /** Oldest first. `received` marks stake another account sent, `sent`
       * stake that left to one. */
      events: (PerformanceEvent & { received: boolean; sent: boolean })[];
    };

/** One valued mark, or a mark with what kept it from being valued. */
function valueMark(
  index: number,
  input: PerformanceInput,
  holdings: readonly Holding[],
  balances: readonly (number | null)[],
  priceAt: (netuid: number, mark: number) => number | null,
): Point {
  const mark = input.marks[index]!;
  const usd = input.state.usd.find((row) => row.mark === index)?.usd ?? null;
  const point: Point = {
    block: mark.block,
    at: new Date(mark.ms).toISOString(),
    value_tao: null,
    tao_usd: usd,
    value_usd: null,
    balance_tao: null,
    root_tao: null,
    alpha_tao: null,
    subnet_count: null,
    largest_netuid: null,
    largest_share: null,
    hhi: null,
    unavailable: null,
  };
  const balance = balances[index]!;
  if (balance === null)
    return { ...point, unavailable: "balance_ahead_of_events" };
  const bySubnet = new Map<number, number>();
  for (const held of holdings) {
    const alpha = held.alpha[index]!;
    if (alpha === null)
      return { ...point, unavailable: "pool_observation_missing" };
    if (alpha === 0) continue;
    const price = priceAt(held.netuid, index);
    if (price === null) return { ...point, unavailable: "price_missing" };
    bySubnet.set(held.netuid, (bySubnet.get(held.netuid) ?? 0) + alpha * price);
  }
  const root = bySubnet.get(0) ?? 0;
  const subnets = [...bySubnet]
    .filter(([netuid]) => netuid !== 0)
    .sort((a, b) => b[1] - a[1]);
  const alpha = subnets.reduce((sum, [, tao]) => sum + tao, 0);
  const value = balance + root + alpha;
  const share = (tao: number) => Math.min(1, Math.max(0, tao / value));
  return {
    ...point,
    value_tao: amount(value),
    value_usd: usd === null ? null : value * usd,
    balance_tao: amount(balance),
    root_tao: amount(root),
    alpha_tao: amount(alpha),
    subnet_count: subnets.length,
    ...(value > 0
      ? {
          largest_netuid: subnets[0]?.[0] ?? null,
          largest_share: share(subnets[0]?.[1] ?? 0),
          hhi: Math.min(
            1,
            [balance, root, ...subnets.map(([, tao]) => tao)].reduce(
              (sum, tao) => sum + share(tao) ** 2,
              0,
            ),
          ),
        }
      : {}),
  };
}

const unavailableAnswer = (
  ss58: string,
  window: string,
): AccountPerformance => ({
  schema_version: 1,
  ss58,
  window,
  status: "unavailable",
  reason: "no_valued_marks",
  coverage: null,
  begin: null,
  end: null,
  reconciliation: null,
  benchmark: null,
  gains: null,
  exit_estimate: null,
  delegated_by_others: null,
  points: [],
  position_count: null,
  positions: [],
  transaction_count: null,
  transactions: [],
  reward_count: null,
  rewards: [],
});

/** The answer when nothing could be measured, with why. */
export function declineAccountPerformance(
  ss58: string,
  window: string,
  reason: PerformanceUnavailable,
): AccountPerformance {
  return { ...unavailableAnswer(ss58, window), reason };
}

/** First in, first out over one subnet's purchased lots. */
export function subnetGain(
  netuid: number,
  history: GainHistory,
  registeredAt: number,
  range: { from: number; to: number },
  held: { alpha: number; price: number },
): Gain {
  const gap = (unavailable: NonNullable<Gain["unavailable"]>): Gain => ({
    netuid,
    realized_tao: null,
    unrealized_tao: null,
    cost_tao: null,
    purchased_alpha: null,
    unpurchased_alpha: null,
    unavailable,
  });
  if (netuid === 0) return gap("root_is_tao");
  if (history.unavailable !== null) return gap(history.unavailable);
  const events = history.events.filter(
    (event) =>
      event.netuid === netuid &&
      event.block >= registeredAt &&
      event.block <= range.to,
  );
  const lots: { alpha: number; cost: number }[] = [];
  let realized = 0;
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    if (halves(event, events[i + 1])) {
      i++;
      continue;
    }
    if (event.alpha === null) return gap("purchase_amount_unknown");
    if (event.kind === "StakeAdded") {
      if (event.received) return gap("received_stake_basis_unknown");
      lots.push({ alpha: event.alpha, cost: event.tao });
      continue;
    }
    // The pool fee leaves the stake with the alpha sold.
    const sold = event.alpha + event.fee;
    let left = sold;
    let cost = 0;
    while (left > 0 && lots.length > 0) {
      const lot = lots[0]!;
      const part = Math.min(1, left / lot.alpha);
      left = Math.max(0, left - lot.alpha);
      cost += lot.cost * part;
      if (part === 1) lots.shift();
      else {
        lot.alpha *= 1 - part;
        lot.cost *= 1 - part;
      }
    }
    if (sold > 0 && !event.sent && event.block > range.from)
      realized += (event.tao * (sold - left)) / sold - cost;
  }
  const purchased = lots.reduce((sum, lot) => sum + lot.alpha, 0);
  const cost = lots.reduce((sum, lot) => sum + lot.cost, 0);
  // Lots the holding does not contain: stake left in a way no event records.
  if (purchased > held.alpha * 1.001 + 0.001)
    return gap("history_exceeds_holding");
  const kept = Math.min(purchased, held.alpha);
  return {
    netuid,
    realized_tao: amount(realized),
    unrealized_tao: amount(kept * held.price - cost),
    cost_tao: amount(cost),
    purchased_alpha: amount(kept),
    unpurchased_alpha: amount(held.alpha - kept),
    unavailable: null,
  };
}

const sumOrNull = (values: (number | null)[]) =>
  values.some((value) => value === null)
    ? null
    : amount(values.reduce<number>((sum, value) => sum + value!, 0));

export function buildAccountPerformance(
  input: PerformanceInput,
): AccountPerformance {
  const { ss58, window, marks, state } = input;
  const movements = accountMovements(
    input.events.filter((event) => !isKeySwap(event) && !isUnstaked(event)),
    ss58,
  );

  const holdings = new Map<string, Holding>();
  const holding = (netuid: number, hotkey: string, owned: boolean) => {
    const key = pairKey(netuid, hotkey);
    let held = holdings.get(key);
    if (!held) {
      held = {
        netuid,
        hotkey,
        owned,
        alpha: marks.map(() => 0),
        rate: marks.map(() => null),
        moves: [],
      };
      holdings.set(key, held);
    }
    return held;
  };
  const seen = new Map<string, number>();
  const read = state.positions.map((row) =>
    holding(row.netuid, row.hotkey, row.owned),
  );
  let oldestPool: number | null = null;
  const last = marks.length - 1;
  for (const row of state.rates)
    read[row.position]!.rate[row.mark] = row.rate / 1e9;
  for (const row of state.holdings) {
    const held = read[row.position]!;
    const rate = held.rate[row.mark]!;
    held.alpha[row.mark] =
      row.shares === 0 ? 0 : rate === null ? null : row.shares * rate;
    seen.set(`${row.mark}:${pairKey(held.netuid, held.hotkey)}`, row.seen);
  }
  for (const row of state.rates)
    if (row.mark === last && read[row.position]!.alpha[last])
      oldestPool = Math.min(oldestPool ?? row.block, row.block);
  // A position no mark observed is known by its movements alone: stake an
  // owned hotkey earned and that left again between two marks.
  const ownedNamed = new Set(state.owned_named);
  for (const move of movements)
    if (move.stake !== 0)
      holding(
        move.row.netuid!,
        move.row.hotkey!,
        ownedNamed.has(move.row.hotkey!),
      ).moves.push(move);
  const seenAt = (row: Holding, mark: number) =>
    seen.get(`${mark}:${pairKey(row.netuid, row.hotkey)}`) ?? -1;
  // Under 100 rao is what a full exit leaves, not a holding.
  const settled = (alpha: number) => (Math.abs(alpha) < 1e-7 ? 0 : alpha);
  // Add what happened between a holding's observation and the mark.
  for (const held of holdings.values())
    marks.forEach((mark, i) => {
      const from = seenAt(held, i);
      const later = held.moves.filter(
        (move) => move.row.block > from && move.row.block <= mark.block,
      );
      if (held.alpha[i] === null || later.length === 0) return;
      held.alpha[i] = settled(
        later.reduce((sum, move) => sum + move.stake, held.alpha[i]!),
      );
    });
  const balances = marks.map((mark, i) => {
    const row = state.balances.find((balance) => balance.mark === i);
    if (row && row.seen > mark.block) return null;
    const from = row?.seen ?? -1;
    return movements
      .filter((move) => move.row.block > from && move.row.block <= mark.block)
      .reduce((sum, move) => sum + move.cash, (row?.rao ?? 0) / 1e9);
  });

  const prices = new Map(
    state.prices.map((row) => [`${row.netuid}:${row.mark}`, row.price]),
  );
  const priceAt = (netuid: number, mark: number) =>
    netuid === 0 ? 1 : (prices.get(`${netuid}:${mark}`) ?? null);

  /** Stake that came to or left a position with no stake event, as a movement
   * of it. `external` is what entered or left the account with it. */
  const carry = (
    row: Holding,
    event: PerformanceEvent,
    kind: Transaction["kind"],
    stake: number,
    tao: number,
    external: number,
    counterparty: string | null = null,
  ) => {
    const move: Movement = {
      row: {
        block: event.block,
        event_index: event.event,
        extrinsic_index: event.extrinsic,
        at: new Date(event.ms).toISOString(),
        kind,
        netuid: row.netuid,
        hotkey: row.hotkey,
        counterparty,
        tao: amount(tao),
        alpha: amount(stake),
        source_url: `${SITE_ORIGIN}/events/${event.block}/${event.event}`,
      },
      cash: 0,
      stake,
      fee: 0,
      external,
    };
    row.moves.push(move);
    movements.push(move);
  };

  // One subnet's lending between two marks went through one position: the one
  // whose change it explains, else (none was observed since) the largest. A
  // burn names its own.
  const unstaked = new Map<
    string,
    { netuid: number; mark: number; events: PerformanceEvent[] }
  >();
  for (const event of input.events.filter(isUnstaked)) {
    const mark = marks.findIndex((entry) => entry.block >= event.block);
    if (mark < 0 || !event.alpha) continue;
    // A draw names the subnet that was shorted; the stake is on root.
    const netuid =
      event.kind === "ShortRootCollateralDrawn" ? 0 : event.netuid!;
    const key = `${mark}:${pairKey(netuid, event.hotkey)}`;
    const group = unstaked.get(key);
    if (group) group.events.push(event);
    else unstaked.set(key, { netuid, mark, events: [event] });
  }
  for (const { netuid, mark, events } of unstaked.values()) {
    const signed = (event: PerformanceEvent) =>
      STAKE_TAKES.includes(event.kind) ? -event.alpha! : event.alpha!;
    const net = events.reduce((sum, event) => sum + signed(event), 0);
    const { block, hotkey } = events[0]!;
    const shown = (row: Holding) => {
      if (mark === 0 || seenAt(row, mark) < block) return 0;
      const moved = row.moves
        .filter(
          (move) =>
            move.row.block > marks[mark - 1]!.block &&
            move.row.block <= marks[mark]!.block,
        )
        .reduce((sum, move) => sum + move.stake, 0);
      return row.alpha[mark]! - row.alpha[mark - 1]! - moved;
    };
    const [row] = [...holdings.values()]
      .filter(
        (entry) =>
          entry.netuid === netuid &&
          (hotkey === null || entry.hotkey === hotkey),
      )
      .sort(
        (a, b) =>
          Math.sign(net) * (shown(b) - shown(a)) ||
          b.alpha[mark]! - a.alpha[mark]!,
      );
    if (!row) continue;
    const price = priceAt(netuid, mark) ?? priceAt(netuid, mark - 1) ?? 0;
    for (const event of events) {
      const stake = signed(event);
      marks.forEach((entry, i) => {
        if (
          row.alpha[i] !== null &&
          event.block <= entry.block &&
          event.block > seenAt(row, i)
        )
          row.alpha[i] = settled(row.alpha[i]! + stake);
      });
      const tao = stake * price;
      if (isBurn(event)) carry(row, event, "stake_burned", stake, tao, 0);
      else {
        const kind = stake < 0 ? "stake_sent" : "stake_received";
        carry(row, event, kind, stake, tao, tao);
      }
    }
  }
  const held = [...holdings.values()];
  // More left than was observed: the stake had earned the rest since, and a
  // holding is never below nothing.
  for (const row of held)
    row.alpha = row.alpha.map((alpha) => alpha && Math.max(0, alpha));
  const stakeFrom = state.stake_from;
  const points = marks.map((_, i) =>
    valueMark(i, input, held, balances, priceAt),
  );
  // Before the first held share row, no holding is a fact.
  const measurable = points.map(
    (point) =>
      point.value_tao !== null &&
      stakeFrom !== null &&
      point.block >= stakeFrom,
  );
  const valued = points.flatMap((_, i) => (measurable[i] ? [i] : []));
  if (valued.length < 2) return unavailableAnswer(ss58, window);
  const first = valued[0]!;
  const final = valued.at(-1)!;
  const begin = points[first]!;
  const end = points[final]!;
  /** The registration a netuid held at a block, by the block it began at;
   * -1 once it had ended with none after it. */
  const tenure = (netuid: number, block: number) => {
    const row = state.tenures.findLast(
      (entry) => entry.netuid === netuid && entry.from <= block,
    );
    return row?.to != null && row.to <= block ? -1 : (row?.from ?? 0);
  };

  /** One position between two marks: what was carried in, how much its pool
   * grew, its movements, and the change none of them explains. */
  const between = (row: Holding, a: number, b: number) => {
    const from = points[a]!;
    const to = points[b]!;
    const moves = row.moves.filter(
      (move) => move.row.block > from.block && move.row.block <= to.block,
    );
    const held = row.alpha[a]!;
    // Another registration's alpha: the old stake went with its subnet.
    const removed =
      held !== 0 &&
      tenure(row.netuid, from.block) !== tenure(row.netuid, to.block);
    const was = removed ? 0 : held;
    const before = row.rate[a]!;
    const after = row.rate[b]!;
    const flow = moves.reduce((sum, move) => sum + move.stake, 0);
    const gained = row.alpha[b]! - was - flow;
    // The pool's rise over the step, where it was read at both marks.
    const rise = before && after !== null ? after / before - 1 : 0;
    const whole = was * rise;
    const arrived = moves.reduce(
      (sum, move) => sum + Math.max(0, move.stake),
      0,
    );
    // Stake that left on the way earned for part of the step only, and a pool
    // that was emptied starts again at another rate. So where stake moved, the
    // growth is no more than what the position gained. Stake that arrived on
    // the way earned for part of the step too: the whole rise at most.
    const growth =
      moves.length > 0
        ? Math.min(Math.max(whole, (was + arrived) * rise), Math.max(0, gained))
        : whole;
    return { moves, removed, was, growth, credited: gained - growth };
  };

  /** The spot price a position's changes between two marks are valued at. It
   * is always known where alpha is held at a mark. For stake that came and
   * went between two, its last trade is the only price there is. */
  const priceIn = (
    row: Holding,
    a: number,
    b: number,
    moves: readonly Movement[],
  ) => {
    const trade = moves.at(-1);
    return (
      priceAt(row.netuid, b) ??
      priceAt(row.netuid, a) ??
      Math.abs(trade!.row.tao) / Math.abs(trade!.stake)
    );
  };

  for (const event of input.events.filter(isKeySwap)) {
    const step = valued.findIndex((mark) => points[mark]!.block >= event.block);
    if (step < 1) continue;
    const a = valued[step - 1]!;
    const b = valued[step]!;
    const add = (
      row: Holding,
      kind: Transaction["kind"],
      stake: number,
      counterparty: string | null = null,
    ) => {
      const tao = stake * priceIn(row, a, b, between(row, a, b).moves);
      const external = counterparty === null ? 0 : tao;
      carry(row, event, kind, stake, tao, external, counterparty);
    };
    // Positions that began, and ones that lost stake, with no event for it.
    const open = [...holdings.values()].map((row) => ({
      row,
      credited: between(row, a, b).credited,
    }));
    const began = open.filter(
      ({ row, credited }) => row.alpha[a] === 0 && amount(credited) > 0,
    );
    const lost = open.filter(({ credited }) => amount(credited) < 0);
    if (event.kind === "ColdkeySwapped") {
      // The event's hotkey is the account that took over, its coldkey the one
      // that gave everything up.
      if (event.coldkey !== ss58)
        for (const { row, credited } of began)
          add(row, "stake_received", credited, event.coldkey);
      else
        for (const { row, credited } of lost)
          add(row, "stake_sent", credited, event.hotkey);
      continue;
    }
    for (const into of began) {
      if (event.netuid !== null && event.netuid !== into.row.netuid) continue;
      for (const source of lost) {
        if (source.row.netuid !== into.row.netuid) continue;
        const moved = Math.min(into.credited, -source.credited);
        if (amount(moved) <= 0) continue;
        add(source.row, "move_out", -moved);
        add(into.row, "move_in", moved);
        source.credited += moved;
        into.credited -= moved;
      }
    }
  }
  movements.sort(
    (x, y) =>
      x.row.block - y.row.block || x.row.event_index - y.row.event_index,
  );
  const inRange = movements.filter(
    (move) => move.row.block > begin.block && move.row.block <= end.block,
  );

  const total = {
    pool_growth_tao: 0,
    own_hotkey_tao: 0,
    root_claims_tao: 0,
    market_tao: 0,
    swap_fees_tao: 0,
    removed_subnets_tao: 0,
  };
  const rewards: Reward[] = [];
  const loose = new Map<number, { alpha: number; tao: number }>();
  const positions: Position[] = [];
  let chained: number | null = 1;
  for (let step = 1; step < valued.length; step++) {
    const from = points[valued[step - 1]!]!;
    const to = points[valued[step]!]!;
    const external = inRange
      .filter(
        (move) => move.row.block > from.block && move.row.block <= to.block,
      )
      .reduce((sum, move) => sum + move.external, 0);
    chained =
      chained === null || from.value_tao === 0
        ? null
        : (chained * (to.value_tao! - external)) / from.value_tao!;
  }
  for (const row of held) {
    const position: Position = {
      netuid: row.netuid,
      hotkey: row.hotkey,
      own_hotkey: row.owned,
      begin_alpha: amount(row.alpha[first]!),
      begin_tao: 0,
      end_alpha: amount(row.alpha[final]!),
      end_tao: 0,
      net_flow_tao: 0,
      rewards_alpha: 0,
      rewards_tao: 0,
      market_tao: 0,
      swap_fees_tao: 0,
      unattributed_tao: 0,
    };
    const reward = (
      kind: Reward["kind"],
      from: Point,
      to: Point,
      alpha: number,
      tao: number,
    ) => {
      position.rewards_alpha += alpha;
      position.rewards_tao += tao;
      if (amount(alpha) !== 0)
        rewards.push({
          from_block: from.block,
          to_block: to.block,
          to: to.at,
          kind,
          netuid: row.netuid,
          hotkey: row.hotkey,
          alpha: amount(alpha),
          tao: amount(tao),
        });
    };
    let active = false;
    for (let step = 1; step < valued.length; step++) {
      const a = valued[step - 1]!;
      const b = valued[step]!;
      const from = points[a]!;
      const to = points[b]!;
      const { moves, removed, was, growth, credited } = between(row, a, b);
      const carried = row.alpha[a]!;
      const now = row.alpha[b]!;
      if (carried === 0 && now === 0 && moves.length === 0) continue;
      active = true;
      const priceA = priceAt(row.netuid, a);
      const price = priceIn(row, a, b, moves);
      if (step === 1) position.begin_tao = carried * (priceA ?? 0);
      if (step === valued.length - 1) position.end_tao = now * price;
      if (removed) {
        const lost = carried * priceA!;
        total.removed_subnets_tao -= lost;
        position.unattributed_tao -= lost;
      } else if (was !== 0) position.market_tao += was * (price - priceA!);
      for (const move of moves) {
        if (move.row.kind === "root_claim") {
          total.root_claims_tao += move.stake;
          reward("root_claim", from, to, move.stake, move.stake);
          continue;
        }
        // What the chain priced the trade at, the pool fee apart.
        const executed = Math.sign(move.stake) * Math.abs(move.row.tao);
        const fee = move.stake < 0 ? move.fee * price : move.fee;
        position.net_flow_tao += executed;
        position.swap_fees_tao -= fee;
        position.market_tao += move.stake * price - executed + fee;
      }
      if (growth !== 0) {
        total.pool_growth_tao += growth * price;
        reward("pool_growth", from, to, growth, growth * price);
      }
      if (row.owned && credited > 0) {
        total.own_hotkey_tao += credited * price;
        reward("own_hotkey", from, to, credited, credited * price);
      } else {
        position.unattributed_tao += credited * price;
        const sum = loose.get(row.netuid) ?? { alpha: 0, tao: 0 };
        sum.alpha += credited;
        sum.tao += credited * price;
        loose.set(row.netuid, sum);
      }
    }
    if (!active) continue;
    total.market_tao += position.market_tao;
    total.swap_fees_tao += position.swap_fees_tao;
    positions.push(
      Object.fromEntries(
        Object.entries(position).map(([key, value]) => [
          key,
          typeof value === "number" ? amount(value) : value,
        ]),
      ) as Position,
    );
  }
  // Emission auto-staked to a hotkey the account does not own reaches it with
  // no stake event. The events bound how much of the credit that explains.
  let autoStaked = 0;
  for (const [netuid, credit] of loose) {
    const evidence = input.autoStaked.get(netuid) ?? 0;
    if (credit.alpha > 0)
      autoStaked += credit.tao * Math.min(1, evidence / credit.alpha);
  }

  const cashOf = (...kinds: Transaction["kind"][]) =>
    inRange
      .filter((move) => kinds.includes(move.row.kind))
      .reduce((sum, move) => sum + (move.external || move.cash), 0);
  const beginTao = begin.value_tao!;
  const endTao = end.value_tao!;
  const components = {
    deposits_tao: cashOf("deposit"),
    withdrawals_tao: cashOf("withdrawal"),
    stake_received_tao: cashOf("stake_received"),
    stake_sent_tao: cashOf("stake_sent"),
    stake_burned_tao: inRange
      .filter((move) => move.row.kind === "stake_burned")
      .reduce((sum, move) => sum + move.row.tao, 0),
    pool_growth_tao: total.pool_growth_tao,
    root_claims_tao: total.root_claims_tao,
    own_hotkey_tao: total.own_hotkey_tao,
    auto_staked_tao: autoStaked,
    market_tao: total.market_tao,
    swap_fees_tao: total.swap_fees_tao,
    transaction_fees_tao: cashOf("fee"),
    other_credits_tao: cashOf("credit"),
    protocol_payments_tao: cashOf("protocol_payment"),
    removed_subnets_tao: total.removed_subnets_tao,
  };
  for (const key of Object.keys(components) as (keyof typeof components)[])
    components[key] = amount(components[key]);
  const residual = amount(
    endTao -
      Object.values(components).reduce((sum, value) => sum + value, beginTao),
  );
  const scale = Math.max(beginTao, endTao);
  const external = amount(
    components.deposits_tao +
      components.withdrawals_tao +
      components.stake_received_tao +
      components.stake_sent_tao,
  );
  const heldTao = amount(beginTao + external);
  const difference = amount(endTao - heldTao);
  const usd = end.tao_usd;

  const subnetIds = [
    ...new Set(positions.map((position) => position.netuid)),
  ].sort((a, b) => a - b);
  const alphaOf = (netuid: number) =>
    positions
      .filter((position) => position.netuid === netuid)
      .reduce((sum, position) => sum + position.end_alpha, 0);
  const gains = subnetIds.map((netuid) =>
    subnetGain(
      netuid,
      input.gains,
      tenure(netuid, end.block),
      { from: begin.block, to: end.block },
      { alpha: alphaOf(netuid), price: priceAt(netuid, final) ?? 0 },
    ),
  );
  const alphaGains = gains.filter((gain) => gain.netuid !== 0);

  let exit: number | null = end.balance_tao! + end.root_tao!;
  let poolsAt: number | null = null;
  for (const netuid of subnetIds) {
    const alpha = alphaOf(netuid);
    if (netuid === 0 || alpha <= 0) continue;
    const pool = state.pools.find((row) => row.netuid === netuid);
    const quote = computeStakeQuote({
      netuid,
      direction: "unstake",
      amount: alpha * (1 - (pool?.fee ?? 0)),
      taoInPool: pool?.tao_in,
      alphaInPool: pool?.alpha_in,
    });
    exit = exit === null || !quote.ok ? null : exit + quote.quote.expected_out;
    if (pool) poolsAt = Math.min(poolsAt ?? pool.observed_ms, pool.observed_ms);
  }

  const exitTao = exit === null ? null : amount(exit);

  const transactions = inRange.map((move) => move.row).reverse();
  rewards.sort((a, b) => b.to_block - a.to_block || b.tao - a.tao);
  positions.sort((a, b) => b.end_tao - a.end_tao || a.netuid - b.netuid);
  return {
    ...unavailableAnswer(ss58, window),
    status: "measured",
    reason: null,
    coverage: {
      requested_from: new Date(input.requestedFrom).toISOString(),
      from_block: begin.block,
      from: begin.at,
      to_block: end.block,
      to: end.at,
      truncated: first > 0,
      stake_history_from_block: stakeFrom,
      events_through_block: marks[last]!.block,
      oldest_pool_block: oldestPool,
      event_count: input.events.length,
    },
    begin,
    end,
    reconciliation: {
      begin_tao: beginTao,
      ...components,
      residual_tao: residual,
      end_tao: endTao,
      residual_share: scale > 0 ? Math.abs(residual) / scale : null,
    },
    benchmark: {
      held_tao: heldTao,
      difference_tao: difference,
      held_usd: usd === null ? null : heldTao * usd,
      difference_usd: usd === null ? null : difference * usd,
      time_weighted_return: chained === null ? null : chained - 1,
    },
    gains: {
      lot_method: "fifo_purchased_first",
      realized_tao: sumOrNull(alphaGains.map((gain) => gain.realized_tao)),
      unrealized_tao: sumOrNull(alphaGains.map((gain) => gain.unrealized_tao)),
      subnets: gains,
    },
    exit_estimate: {
      value_tao: exitTao,
      value_usd: exitTao === null || usd === null ? null : exitTao * usd,
      price_impact_tao: exitTao === null ? null : amount(exitTao - endTao),
      pools_observed_at:
        poolsAt === null ? null : new Date(poolsAt).toISOString(),
      basis: "constant_product_pool",
    },
    delegated_by_others: input.delegated,
    points,
    position_count: positions.length,
    positions,
    transaction_count: transactions.length,
    transactions: transactions.slice(0, PERFORMANCE_LIST_CAP),
    reward_count: rewards.length,
    rewards: rewards.slice(0, PERFORMANCE_LIST_CAP),
  };
}
