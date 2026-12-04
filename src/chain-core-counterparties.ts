// An account's counterparties (GET /api/v1/accounts/{ss58}/counterparties)
// from the chain core's transfer spans, by the account's own keys.
//
// The list folds the account's newest COUNTERPARTIES_SCAN_CAP (5,000) Transfer
// events, either side. Through the account feed that is the account's spans of
// every kind (migration 0068's account_event_spans hold no kind), each opened
// in turn and its rows rendered before a Transfer is picked out: an account
// busy with anything else opened its whole history for a page of transfers
// (9.9 s on 2026-12-03; 17.3 s and 165 core statements for an account of 20
// counterparties the same day).
//
// chain.transfer_pair_spans (migration 0105) already holds that fold per
// 1,000-block span: each (sender, recipient, valued) group's transfers, rao and
// last block. Migration 0111 keys it by sender and by recipient, newest span
// first, so the account's span rows are read from its own keys:
//
// 1. The window (chain.coverage's account_events floor and head, as the feed
//    reads it), the account's id, the fill still pending, and the account's
//    span rows newest first, both sides, at most 5,000 (each holds a transfer
//    at least, so 5,000 rows always reach the cap). The spans above the one
//    the cap falls in are folded whole.
// 2. The rows of the span the cap falls in, or, when the spans never reach it,
//    of the blocks between the floor and the first whole span (at most 999):
//    each side one ordered read of at most 1,000 blocks, its account and kinds
//    as constants, newest first, as many as the cap still needs.
// 3. The addresses of the counterparties the card ranks, and no others, with
//    the time of the newest block the scan read a transfer in: the card's
//    freshness, the newest scanned row's observed_at as the rows give it.
//
// THE SAME CARD. The rows' fold (buildCounterparties) counts every scanned
// transfer, skips a self-transfer, one naming no other side and one with no
// amount, and sums the rest per counterparty in rao; the spans hold exactly
// those groups, so the card is the one the rows give
// (tests/chain-core-counterparties.test.ts holds the two to one fixture). A
// span's rao is summed exactly where the rows sum each row's TAO text read as
// a float: the two agree below about 4.5M TAO a transfer. A span group with an
// amount that is not valued (a negative one) declines, since the rows count it
// and the spans cannot say how much of it is which.
//
// The spans answer only what the rows' read would answer from the core alone:
// the cap reached inside the window, a window that starts at genesis, or a
// window short of the cap with nothing below its floor in any other store.
// That last one is the rows' own answer there (the feed's window answer,
// labelled degraded through src/chain-core-window.ts as the feed labels it),
// read without the feed's walk of every span the account has, which took 37 s
// for an account of 39 transfers while the backfill was lowering the floor
// (2026-12-04). Otherwise -- an account whose transfers below the floor are
// the archive's selection's, or a fill that has not folded the blocks read --
// this declines (undefined) and the caller reads as before. A failed read is
// logged and declines too.
import { chainCoreNetwork, chainViewsStore } from "./chain-core-read.ts";
import type { ChainViewsStore } from "./chain-core-read.ts";
import { type ChainNetworkId, DEFAULT_CHAIN_NETWORK } from "./chain-network.ts";
import {
  COUNTERPARTIES_LIMIT_DEFAULT,
  COUNTERPARTIES_SCAN_CAP,
  type CounterpartiesResult,
  type CounterpartyFlow,
  counterpartiesCap,
  counterpartyVolume,
  summarizeCounterparties,
} from "./counterparties.ts";
import { taoCellOrNull, toRaoBig } from "./lib/rao.ts";
import { recordChainCoreWindowAnswer } from "./chain-core-window.ts";
import { readSelectedHistorySegments } from "./indexed-history-store.ts";
import { archiveAccountIndexLowest } from "./archive-account-feeds.ts";

/** Blocks per row of chain.transfer_pair_spans (migration 0105). */
const SPAN = 1000;

/** (network x3, ss58, network, span rows, network, span rows, span rows): the
 * window, the account and its span rows, newest span first. */
const SPANS_SQL =
  "WITH p AS (SELECT c.complete_from AS floor, c.complete_through AS head, " +
  "(SELECT f.pending_through FROM chain.transfer_pair_fill f WHERE f.network_id = ? " +
  "AND f.pending_through >= f.first_block) AS pending, " +
  "(SELECT a.account FROM chain.accounts a WHERE a.ss58 = ?) AS account, " +
  "chain.transfer_kinds() AS kinds " +
  "FROM chain.coverage c WHERE c.network_id = ? AND c.family = 'account_events') " +
  "SELECT p.floor, p.head, p.pending, p.account::text AS account, " +
  "array_to_string(p.kinds, ',') AS kinds, s.span, s.sender::text AS sender, " +
  "s.recipient::text AS recipient, s.valued, s.transfers, s.amount_rao::text AS amount_rao, s.last_block " +
  "FROM p LEFT JOIN LATERAL (SELECT u.* FROM (" +
  "(SELECT t.span, t.sender, t.recipient, t.valued, t.transfers, t.amount_rao, t.last_block " +
  "FROM chain.transfer_pair_spans t WHERE t.network_id = ? AND t.sender = p.account " +
  "AND t.span >= (p.floor + 999) / 1000 ORDER BY t.span DESC LIMIT ?) " +
  "UNION ALL (SELECT t.span, t.sender, t.recipient, t.valued, t.transfers, t.amount_rao, t.last_block " +
  "FROM chain.transfer_pair_spans t WHERE t.network_id = ? AND t.recipient = p.account " +
  "AND t.sender IS DISTINCT FROM p.account AND t.span >= (p.floor + 999) / 1000 " +
  "ORDER BY t.span DESC LIMIT ?)) u ORDER BY u.span DESC LIMIT ?) s ON true";

/** One side's newest transfers in a block range, the account and kinds bound. */
const SIDE_SQL = (column: "hotkey" | "coldkey") =>
  "(SELECT e.block_number, e.event_index, e.hotkey, e.coldkey, e.amount_rao FROM chain.account_events e " +
  "WHERE e.network_id = ? AND e.block_number BETWEEN ? AND ? " +
  `AND e.${column} = ?::bigint AND e.kind = ANY(?::smallint[])` +
  (column === "coldkey" ? " AND e.hotkey IS DISTINCT FROM ?::bigint" : "") +
  " ORDER BY e.block_number DESC, e.event_index DESC LIMIT ?)";

/** (the two sides' parameters, limit): the account's newest transfers in a
 * block range, each once, with its amount as the feed renders it. */
const ROWS_SQL =
  "SELECT e.block_number, e.hotkey::text AS hotkey, e.coldkey::text AS coldkey, " +
  "chain.tao_text(e.amount_rao) AS amount_tao FROM (" +
  SIDE_SQL("hotkey") +
  " UNION ALL " +
  SIDE_SQL("coldkey") +
  ") e ORDER BY e.block_number DESC, e.event_index DESC LIMIT ?";

/** (account ids, network, block): the addresses of the accounts named, and
 * one row naming none with the block's own time, the feed's observed_at. */
const ADDRESSES_SQL =
  "SELECT a.account::text AS account, a.ss58, NULL::bigint AS newest_ms " +
  "FROM chain.accounts a WHERE a.account = ANY(?::bigint[]) UNION ALL " +
  "SELECT NULL, NULL, chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) " +
  "FROM chain.blocks b WHERE b.network_id = ? AND b.block_number = ?";

type SpanRow = {
  floor: unknown;
  head: unknown;
  pending: unknown;
  account: string | null;
  kinds: string | null;
  span: unknown;
  sender: string | null;
  recipient: string | null;
  valued: unknown;
  transfers: unknown;
  amount_rao: string | null;
  last_block: unknown;
};

/** A non-negative whole number the driver returned, or null. */
function whole(value: unknown): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** An epoch-ms cell as an ISO instant, or null (an absent cell reads as NaN,
 * a null one as 0, and neither is a time). */
function iso(value: unknown): string | null {
  const ms = Number(value);
  return ms > 0 ? new Date(ms).toISOString() : null;
}

/** The account's fold: each counterparty's flow by account id, and the totals. */
class Fold {
  readonly flows = new Map<string, CounterpartyFlow>();
  sentRao = 0n;
  receivedRao = 0n;
  scanned = 0;
  /** The newest block any scanned transfer is in, counted or skipped. */
  newestBlock: number | null = null;

  private readonly account: string;

  constructor(account: string) {
    this.account = account;
  }

  /** `transfers` transfers from `sender` to `recipient` of `rao` in all (null
   * when none had an amount), the newest in `lastBlock`. */
  add(
    sender: string | null,
    recipient: string | null,
    transfers: number,
    rao: bigint | null,
    lastBlock: number,
  ): void {
    this.scanned += transfers;
    if (this.newestBlock === null || lastBlock > this.newestBlock)
      this.newestBlock = lastBlock;
    const sent = sender === this.account && recipient !== this.account;
    const received = recipient === this.account && sender !== this.account;
    const party = sent ? recipient : received ? sender : null;
    if (party === null || rao === null) return;
    const flow = this.flows.get(party) ?? {
      address: party,
      sentRao: 0n,
      receivedRao: 0n,
      count: 0,
      lastBlock: null,
    };
    if (sent) {
      flow.sentRao += rao;
      this.sentRao += rao;
    } else {
      flow.receivedRao += rao;
      this.receivedRao += rao;
    }
    flow.count += transfers;
    if (flow.lastBlock === null || lastBlock > flow.lastBlock)
      flow.lastBlock = lastBlock;
    this.flows.set(party, flow);
  }
}

/** The card and its freshness: the newest scanned transfer's time, which is
 * the newest row's observed_at the rows' read would give; null when the scan
 * holds no transfer. */
export interface ChainCoreCounterparties {
  data: CounterpartiesResult;
  generatedAt: string | null;
}

/**
 * The account's counterparty card from the chain core's transfer spans, or
 * undefined where they cannot answer it as the rows would (see above), so the
 * caller reads the rows.
 */
export async function loadAccountCounterpartiesKeyed(
  env: unknown,
  ss58: string,
  limit: number | undefined,
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<CounterpartiesResult | undefined> {
  const read = await readAccountCounterpartiesKeyed(env, ss58, limit, network);
  return read?.data;
}

/** loadAccountCounterpartiesKeyed's card with its freshness. */
export async function readAccountCounterpartiesKeyed(
  env: unknown,
  ss58: string,
  limit: number | undefined,
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<ChainCoreCounterparties | undefined> {
  const store = chainViewsStore(env);
  if (!store) return undefined;
  try {
    return await readCounterparties(
      store,
      chainCoreNetwork(network),
      ss58,
      limit,
      () => heldBelow(env, network),
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(
      JSON.stringify({
        event: "chain-core-counterparties",
        ok: false,
        reason: reason.slice(0, 300),
      }),
    );
    return undefined;
  }
}

/** The lowest block another store holds account events from: the archive's
 * selected segments (lowest first) and its account index's partitions, the
 * two the rows' read opens below the core's floor. Null when neither holds
 * any, which is nothing below any floor. One that cannot be read throws, and
 * the read declines. */
async function heldBelow(
  env: unknown,
  network: ChainNetworkId,
): Promise<number | null> {
  const [segments, indexed] = await Promise.all([
    readSelectedHistorySegments(env, "account_events", network),
    archiveAccountIndexLowest(env, network),
  ]);
  const lowest = [segments?.[0]?.firstBlock, indexed].filter(
    (block): block is number => typeof block === "number",
  );
  return lowest.length ? Math.min(...lowest) : null;
}

/** The window's own answer: nothing below its floor is the card's, so it is
 * labelled as the feed labels its window answer. */
function windowAnswer(
  answer: ChainCoreCounterparties,
): ChainCoreCounterparties {
  recordChainCoreWindowAnswer();
  return answer;
}

async function readCounterparties(
  store: ChainViewsStore,
  core: string,
  ss58: string,
  limit: number | undefined,
  lowestHeld: () => Promise<number | null>,
): Promise<ChainCoreCounterparties | undefined> {
  // Whether rows below the floor are another store's: then only the rows'
  // read can give the card short of the cap.
  const below = async (floor: number) => {
    const lowest = await lowestHeld();
    return lowest !== null && lowest < floor;
  };
  const cap = COUNTERPARTIES_SCAN_CAP;
  const spans = await store.query<SpanRow>(SPANS_SQL, [
    core,
    ss58,
    core,
    core,
    cap,
    core,
    cap,
    cap,
  ]);
  const window = spans[0];
  const floor = whole(window?.floor);
  const head = whole(window?.head);
  if (!window || floor === null || head === null || floor > head)
    return undefined;
  const pending = whole(window.pending);
  const firstWhole = Math.ceil(floor / SPAN) * SPAN;
  // An address the core has never seen, or a core that has never seen a
  // transfer: no rows in the window, which is the whole answer from genesis,
  // and the window's answer where nothing below the floor is held.
  if (window.account == null || !window.kinds) {
    const empty = {
      data: card([], new Fold(""), ss58, limit),
      generatedAt: null,
    };
    if (floor === 0) return empty;
    return (await below(floor)) ? undefined : windowAnswer(empty);
  }
  const account = window.account;
  const fold = new Fold(account);

  // The spans newest first, each whole until the one the cap falls in.
  const bySpan = new Map<number, SpanRow[]>();
  for (const row of spans) {
    const span = whole(row.span);
    if (span === null) continue;
    bySpan.set(span, [...(bySpan.get(span) ?? []), row]);
  }
  let boundary: number | null = null;
  for (const [span, rows] of bySpan) {
    const transfers = rows.reduce((sum, row) => sum + Number(row.transfers), 0);
    if (fold.scanned + transfers >= cap) {
      boundary = span;
      break;
    }
    for (const row of rows) {
      const valued = row.valued === true;
      // A group with an amount that is not valued holds a negative one, which
      // the rows count and its span cannot apportion.
      if (!valued && row.amount_rao !== null) return undefined;
      fold.add(
        row.sender,
        row.recipient,
        Number(row.transfers),
        valued ? BigInt(row.amount_rao!) : null,
        Number(row.last_block),
      );
    }
  }
  // Every span read down to the one the cap falls in (or to the first whole
  // one) is the writer's whole count only once its fill has passed it.
  if (pending !== null && pending >= (boundary ?? firstWhole / SPAN) * SPAN)
    return undefined;

  // The rest from the rows: the cap's span, or the blocks below the first
  // whole span.
  const [from, through] =
    boundary === null
      ? [floor, Math.min(head, firstWhole - 1)]
      : [boundary * SPAN, Math.min(head, boundary * SPAN + SPAN - 1)];
  if (from <= through) {
    const need = cap - fold.scanned;
    const kinds = `{${window.kinds}}`;
    const rows = await store.query<{
      block_number: unknown;
      hotkey: string | null;
      coldkey: string | null;
      amount_tao: string | null;
    }>(ROWS_SQL, [
      core,
      from,
      through,
      account,
      kinds,
      need,
      core,
      from,
      through,
      account,
      kinds,
      account,
      need,
      need,
    ]);
    for (const row of rows) {
      const amount = taoCellOrNull(row.amount_tao);
      fold.add(
        row.hotkey,
        row.coldkey,
        1,
        amount === null ? null : toRaoBig(amount),
        Number(row.block_number),
      );
    }
  }
  // Short of the cap above a floor: the archive's to read where it holds
  // rows below the floor, and otherwise the window's answer.
  const windowed = fold.scanned < cap && floor > 0;
  if (windowed && (await below(floor))) return undefined;
  const answer = windowed
    ? windowAnswer
    : (read: ChainCoreCounterparties) => read;
  // No transfer scanned: no counterparty, and no time to stamp.
  if (fold.newestBlock === null)
    return answer({ data: card([], fold, ss58, limit), generatedAt: null });

  // Rank by the card's keys before its addresses: the counterparties down to
  // the last one the card shows, with every tie there, are all it can show.
  // Every flow has a last block: a transfer made it.
  const ranked = [...fold.flows.values()].sort(
    (a, b) =>
      counterpartyVolume(b) - counterpartyVolume(a) ||
      b.lastBlock! - a.lastBlock!,
  );
  const edge =
    ranked[counterpartiesCap(limit ?? COUNTERPARTIES_LIMIT_DEFAULT) - 1];
  const shown = edge
    ? ranked.filter(
        (flow) =>
          counterpartyVolume(flow) > counterpartyVolume(edge) ||
          (counterpartyVolume(flow) === counterpartyVolume(edge) &&
            flow.lastBlock! >= edge.lastBlock!),
      )
    : ranked;
  // One statement names them and dates the newest transfer, even when the
  // scan holds only transfers that name no counterparty (none to name).
  const named = await store.query<{
    account: string | null;
    ss58: string | null;
    newest_ms: unknown;
  }>(ADDRESSES_SQL, [
    `{${shown.map((flow) => flow.address).join(",")}}`,
    core,
    fold.newestBlock,
  ]);
  const addresses = new Map(
    named
      .filter((row) => row.account != null)
      .map((row) => [String(row.account), String(row.ss58)]),
  );
  if (shown.some((flow) => !addresses.has(flow.address))) return undefined;
  return answer({
    data: card(
      shown.map((flow) => ({ ...flow, address: addresses.get(flow.address)! })),
      fold,
      ss58,
      limit,
    ),
    generatedAt: iso(named.find((row) => row.account == null)?.newest_ms),
  });
}

/** The card of `fold`, naming `flows` (every counterparty it can show). */
function card(
  flows: CounterpartyFlow[],
  fold: Fold,
  ss58: string,
  limit: number | undefined,
): CounterpartiesResult {
  return summarizeCounterparties(ss58, flows, {
    counterpartyCount: fold.flows.size,
    sentRao: fold.sentRao,
    receivedRao: fold.receivedRao,
    scanned: fold.scanned,
    limit,
  });
}
