// One account's funding (GET /api/v1/accounts/{ss58}/funding): who first
// sent it TAO, and how many accounts it has itself sent TAO to over the last
// 30 days, from the chain core's transfer spans. REST, GraphQL and MCP
// share the same reader and coverage rules.
//
// chain.transfer_pair_spans (migration 0105) folds every Transfer into one row
// per (1,000-block span, sender, recipient); migration 0111 keys it by sender
// and by recipient, span descending. So both halves are index reads of the
// account's own keys:
//
// 1. The window (chain.coverage's account_events floor and head), the span
//    fill still pending, and the account's id and first block.
// 2. The account's EARLIEST inbound spans (its recipient key, walked from the
//    oldest span), at most FUNDING_FIRST_SPAN_SCAN rows, folded to its first
//    distinct senders: FUNDING_FIRST_FUNDER_CAP of them, and every other read
//    that first sent in the block the cap falls in.
// 3. Its outbound spans of the last FUNDING_WINDOW_BLOCKS (its sender key,
//    newest first), at most FUNDING_RECIPIENT_SPAN_CAP rows, grouped by
//    recipient.
// 4. Each of those senders' first transfer (chain.account_events, a
//    Transfer's hotkey column holding its sender and its coldkey column its
//    recipient), for the event a reader can open. A span knows its first
//    block and not the event, so senders that share a block are ordered here,
//    by that event, and only then cut to the cap.
//
// readFirstFunders is the same first funder and hub count for many accounts
// at once, for a reader that groups a subnet's miners by who funded them.
//
// WHAT THE HUB FLAG IS. The attribution method does not follow a funding path
// through an account that sent TAO to FUNDING_HUB_RECIPIENTS or more distinct
// accounts in the window: an exchange, a faucet or a payroll wallet funds
// thousands of unrelated accounts, and a link through one says nothing. The
// flag is that count against that bar, nothing more.
//
// THE DECLINE IS NULL. No chain store bound, a failed read, or no coverage
// row is `first_funders: []` with every count null, never 0.
import { chainViewsStore, type ChainViewsStore } from "./chain-core-read.ts";
import { CHAIN_CORE_ACCOUNT_SPAN } from "./chain-core-account-spans.ts";
import { SITE_ORIGIN } from "./contracts.ts";
import { finneyKeyHex, ss58FromKeyHex } from "./state-account-keys.ts";

/** Blocks in the outbound window: 30 days at 12 seconds a block. */
export const FUNDING_WINDOW_BLOCKS = 216_000;
/** The distinct recipients in the window that make an account a hub. */
export const FUNDING_HUB_RECIPIENTS = 25;
/** The most first funders one response lists. */
export const FUNDING_FIRST_FUNDER_CAP = 5;
/** The most inbound span rows read to find them, oldest first. */
export const FUNDING_FIRST_SPAN_SCAN = 200;
/** The most outbound span rows read in the window, newest first. */
export const FUNDING_RECIPIENT_SPAN_CAP = 5000;
/** The most recipients one response lists; `recipient_count` counts all. */
export const FUNDING_RECIPIENT_LIST_CAP = 100;

/** Blocks per row of chain.transfer_pair_spans (migration 0105). */
const SPAN = 1000;
/** The only network the route serves. */
const NETWORK = "finney";

type Row = Record<string, unknown>;

export interface FundingTransfer {
  /** The other account, SS58. */
  address: string;
  first_block: number;
  last_block: number;
  transfers: number;
  /** Rao over every transfer read, decimal text; null when one carried no
   * amount. */
  amount_rao: string | null;
}

export interface FirstFunder extends FundingTransfer {
  /** The first transfer's event index, or null when it could not be found
   * in its block. */
  event_index: number | null;
  /** The first transfer's block time, epoch ms, or null. */
  produced_ms: number | null;
}

export interface AccountFundingRead {
  /** The account's first block in the chain core; null when the core has
   * never seen it. */
  first_seen_block: number | null;
  coverage: {
    transfers_from: number;
    transfers_through: number;
    transfers_folded: boolean;
  };
  first_funders: FirstFunder[];
  window_from_block: number;
  recipients: FundingTransfer[];
  recipients_capped: boolean;
}

/** A number the driver returned as text, or null. */
const whole = (value: unknown): number | null =>
  value == null ? null : Number(value);

/** (network, key hex, network). The key table records the first insert on
 * either network. A descending backfill can hold earlier evidence. Look up
 * each ordered index at its oldest Finney entry without opening the whole
 * compressed event history. PostgreSQL LEAST ignores null candidates. */
const WINDOW_SQL =
  "SELECT c.complete_from::text AS floor, c.complete_through::text AS head, " +
  "(SELECT f.pending_through FROM chain.transfer_pair_fill f WHERE f.network_id = ? " +
  "AND f.pending_through >= f.first_block)::text AS pending, " +
  "a.account::text AS account, least(" +
  "CASE WHEN a.first_network_id = c.network_id THEN a.first_block END, " +
  "(SELECT b.block_number FROM chain.blocks b WHERE b.network_id = c.network_id " +
  "AND b.author = a.account AND b.block_number > 0 ORDER BY b.block_number LIMIT 1), " +
  "(SELECT x.block_number FROM chain.extrinsic_signers x WHERE x.network_id = c.network_id " +
  "AND x.signer = a.account ORDER BY x.block_number LIMIT 1), " +
  "(SELECT p.first_block FROM chain.transfer_pair_spans p WHERE p.network_id = c.network_id " +
  "AND p.sender = a.account ORDER BY p.span, p.first_block LIMIT 1), " +
  "(SELECT p.first_block FROM chain.transfer_pair_spans p WHERE p.network_id = c.network_id " +
  "AND p.recipient = a.account ORDER BY p.span, p.first_block LIMIT 1))::text AS first_seen, " +
  "least((SELECT s.span FROM chain.account_event_spans s WHERE s.network_id = c.network_id " +
  "AND s.account = a.account AND s.side = 1 ORDER BY s.span LIMIT 1), " +
  "(SELECT s.span FROM chain.account_event_spans s WHERE s.network_id = c.network_id " +
  "AND s.account = a.account AND s.side = 2 ORDER BY s.span LIMIT 1))::text AS first_span " +
  "FROM chain.coverage c LEFT JOIN chain.accounts a ON a.public_key = decode(?, 'hex') " +
  "WHERE c.network_id = ? AND c.family = 'account_events'";

// Use concrete block bounds so the event read can exclude other chunks.
const EARLIEST_EVENT_SQL =
  "SELECT min(e.block_number)::text AS first_event FROM chain.account_events e " +
  "WHERE e.network_id = ? AND e.block_number BETWEEN ?::bigint AND ?::bigint " +
  "AND (e.coldkey = ?::bigint OR e.hotkey = ?::bigint)";

/** (network, account id): its oldest inbound spans. The bound is a plain LIMIT:
 * one block can hold any number of senders, so its ties never widen it. */
const FIRST_SPANS_SQL =
  "SELECT s.sender::text AS sender_id, encode(a.public_key, 'hex') AS sender, " +
  "s.first_block::text AS first_block, s.last_block::text AS last_block, " +
  "s.transfers::text AS transfers, CASE WHEN s.valued THEN s.amount_rao::text END AS amount_rao " +
  "FROM (SELECT t.sender, t.span, t.first_block, t.last_block, t.transfers, t.valued, t.amount_rao " +
  "FROM chain.transfer_pair_spans t WHERE t.network_id = ? AND t.recipient = ?::bigint " +
  "AND t.sender IS NOT NULL AND t.sender <> t.recipient " +
  `ORDER BY t.span, t.first_block, t.sender LIMIT ${FUNDING_FIRST_SPAN_SCAN}) s ` +
  "JOIN chain.accounts a ON a.account = s.sender ORDER BY s.span, s.first_block, s.sender";

/** (network, account id, lowest span): its outbound spans in the window,
 * newest first, folded per recipient. */
const RECIPIENTS_SQL =
  "SELECT encode(a.public_key, 'hex') AS recipient, min(t.first_block)::text AS first_block, " +
  "max(t.last_block)::text AS last_block, sum(t.transfers)::text AS transfers, " +
  "CASE WHEN bool_and(t.valued) THEN sum(t.amount_rao)::text END AS amount_rao, " +
  "sum(count(*)) OVER ()::text AS spans FROM (" +
  "SELECT s.recipient, s.first_block, s.last_block, s.transfers, s.valued, s.amount_rao " +
  "FROM chain.transfer_pair_spans s WHERE s.network_id = ? AND s.sender = ?::bigint " +
  "AND s.recipient IS NOT NULL AND s.recipient <> s.sender AND s.span >= ? " +
  `ORDER BY s.span DESC LIMIT ${FUNDING_RECIPIENT_SPAN_CAP}) t ` +
  "JOIN chain.accounts a ON a.account = t.recipient GROUP BY t.recipient, a.public_key " +
  "ORDER BY max(t.last_block) DESC, a.public_key";

/** Each first funder's first transfer, its event and its block's time.
 *
 * Each block's events are read once, however many of the senders share it, and
 * by an arm of its own, so the block reaches the planner as a constant and the
 * plan holds that block's chunk alone. Joined to a list of blocks instead, the
 * plan held every chunk of the account index. The arms are few: the senders
 * read hold at most FUNDING_FIRST_FUNDER_CAP distinct blocks. */
function firstTransfersStatement(
  senders: readonly { sender_id: string; first_block: string }[],
  account: string,
): { text: string; values: unknown[] } {
  const blocks = [...new Set(senders.map((row) => row.first_block))];
  const arm =
    "SELECT e.block_number AS block, e.hotkey AS sender, min(e.event_index) AS event_index " +
    "FROM chain.account_events e WHERE e.network_id = ? AND e.block_number = ? " +
    "AND e.coldkey = ?::bigint AND e.kind = ANY(chain.transfer_kinds()) " +
    "GROUP BY e.block_number, e.hotkey";
  return {
    text:
      "WITH k AS (SELECT * FROM unnest(?::bigint[], ?::bigint[]) AS u(sender, block)), " +
      `e AS (${blocks.map(() => arm).join(" UNION ALL ")}) ` +
      "SELECT k.sender::text AS sender_id, e.event_index, " +
      "(extract(epoch FROM b.produced_at) * 1000)::bigint::text AS produced " +
      "FROM k LEFT JOIN e ON e.block = k.block AND e.sender = k.sender " +
      "LEFT JOIN chain.blocks b ON b.network_id = ? AND b.block_number = k.block",
    values: [
      senders.map((row) => row.sender_id),
      senders.map((row) => row.first_block),
      ...blocks.flatMap((block) => [NETWORK, block, account]),
      NETWORK,
    ],
  };
}

/** (key hexes as JSON, network): for many accounts at once, each one's oldest
 * inbound span: its sender, its first block, and whether a second span starts
 * in that block (`tied`), where only the events say which sender came first.
 * An account the core has never seen, or one nobody funded, has no sender. */
const OLDEST_SPAN_OF_SQL =
  "WITH k AS (SELECT decode(value, 'hex') AS pk " +
  "FROM jsonb_array_elements_text(?::jsonb)) " +
  "SELECT encode(k.pk, 'hex') AS key, a.account::text AS account, " +
  "s.sender::text AS sender, s.first_block::text AS first_block, s.tied FROM k " +
  "LEFT JOIN chain.accounts a ON a.public_key = k.pk " +
  "LEFT JOIN LATERAL (SELECT (array_agg(t.sender ORDER BY t.first_block))[1] AS sender, " +
  "min(t.first_block) AS first_block, " +
  "count(*) > 1 AND min(t.first_block) = max(t.first_block) AS tied " +
  "FROM (SELECT s.sender, s.first_block FROM chain.transfer_pair_spans s " +
  "WHERE s.network_id = ? AND s.recipient = a.account AND s.sender IS NOT NULL " +
  "AND s.sender <> a.account ORDER BY s.span, s.first_block LIMIT 2) t) s ON true";

/** The blocks one tie read holds an arm for. */
export const FUNDING_TIED_BLOCKS_PER_READ = 16;

/** The sender of each tied account's first transfer in its first block, one
 * arm a block for the reason firstTransfersStatement gives: read in the same
 * statement as the spans, the block was known only as it ran, so every read
 * planned every chunk of the account index, tied or not. */
function firstSendersStatement(blocks: readonly [string, string[]][]): {
  text: string;
  values: unknown[];
} {
  const arm =
    "(SELECT DISTINCT ON (e.coldkey) e.coldkey::text AS account, e.hotkey::text AS sender " +
    "FROM chain.account_events e WHERE e.network_id = ? AND e.block_number = ? " +
    "AND e.coldkey = ANY(?::bigint[]) AND e.hotkey <> e.coldkey " +
    "AND e.kind = ANY(chain.transfer_kinds()) ORDER BY e.coldkey, e.event_index)";
  return {
    text: blocks.map(() => arm).join(" UNION ALL "),
    values: blocks.flatMap(([block, accounts]) => [NETWORK, block, accounts]),
  };
}

/** (sender ids, network, lowest span): each funder's key and its distinct
 * recipients over its newest window spans, the count `hub` is judged on. Read
 * once per DISTINCT funder, so keys sharing one never repeat its scan. */
const FUNDER_RECIPIENTS_SQL =
  "SELECT d.sender::text AS sender, encode(a.public_key, 'hex') AS funder, " +
  "c.recipients::text AS recipients FROM unnest(?::bigint[]) AS d(sender) " +
  "JOIN chain.accounts a ON a.account = d.sender " +
  "CROSS JOIN LATERAL (SELECT count(DISTINCT x.recipient) AS recipients FROM (" +
  "SELECT y.recipient FROM chain.transfer_pair_spans y WHERE y.network_id = ? " +
  "AND y.sender = d.sender AND y.recipient IS NOT NULL AND y.recipient <> y.sender AND y.span >= ? " +
  `ORDER BY y.span DESC LIMIT ${FUNDING_RECIPIENT_SPAN_CAP}) x) c`;

type WindowRow = {
  floor: string;
  head: string;
  pending: string | null;
  account: string | null;
  first_seen: string | null;
  first_span: string | null;
};
type FirstSpanRow = {
  sender_id: string;
  sender: string;
  first_block: string;
  last_block: string;
  transfers: string;
  amount_rao: string | null;
};
type RecipientRow = {
  recipient: string;
  first_block: string;
  last_block: string;
  transfers: string;
  amount_rao: string | null;
  spans: string;
};
type OldestSpanRow = {
  key: string;
  /** The account's id; null when the core has never seen it. */
  account: string | null;
  sender: string | null;
  first_block: string | null;
  tied: boolean | null;
};
type FunderRow = { sender: string; funder: string; recipients: string };
type FirstTransferRow = {
  sender_id: string;
  event_index: number | null;
  produced: string | null;
};

const ss58 = (hex: string) => ss58FromKeyHex(hex) as string;

/** The lowest span of the window that ends at `head`. */
const windowSpan = (head: number) =>
  Math.max(0, Math.floor((head - FUNDING_WINDOW_BLOCKS) / SPAN));

/** One account's first funder, as readFirstFunders reads it. */
export interface FirstFunderOf {
  /** The account, SS58. */
  address: string;
  /** Its first funder, SS58; null when the spans hold no inbound transfer
   * for it. */
  funder: string | null;
  first_block: number | null;
  /** The funder's distinct recipients over the window ending at `head`,
   * counted over its newest FUNDING_RECIPIENT_SPAN_CAP spans; null with no
   * funder. At FUNDING_HUB_RECIPIENTS or more the funder is a hub. */
  funder_recipients: number | null;
}

/** Many accounts' first funders, each as `first_funders[0]` of its own funding
 * read -- the sender of its oldest inbound span or, where a second span starts
 * in that block, of its first transfer there -- with the hub count of each
 * funder over the window ending at `head` (the account-event coverage's head).
 * `keys` are 32-byte public keys as hex. */
export async function readFirstFunders(
  store: ChainViewsStore,
  keys: readonly string[],
  head: number,
): Promise<FirstFunderOf[]> {
  if (keys.length === 0) return [];
  const spans = await store.query<OldestSpanRow>(OLDEST_SPAN_OF_SQL, [
    JSON.stringify(keys),
    NETWORK,
  ]);
  const tied = new Map<string, string[]>();
  for (const row of spans)
    if (row.tied)
      tied.set(row.first_block!, [
        ...(tied.get(row.first_block!) ?? []),
        row.account!,
      ]);
  const blocks = [...tied];
  const firsts = new Map<string, string>();
  for (let at = 0; at < blocks.length; at += FUNDING_TIED_BLOCKS_PER_READ) {
    const read = firstSendersStatement(
      blocks.slice(at, at + FUNDING_TIED_BLOCKS_PER_READ),
    );
    const found = await store.query<{ account: string; sender: string }>(
      read.text,
      read.values,
    );
    for (const row of found) firsts.set(row.account, row.sender);
  }
  // A tie whose transfers were not found keeps its span's sender.
  const senderOf = ({ account, sender }: OldestSpanRow) =>
    firsts.get(account!) ?? sender;
  const senders = [
    ...new Set(spans.map(senderOf).filter((sender) => sender !== null)),
  ];
  const counted = senders.length
    ? await store.query<FunderRow>(FUNDER_RECIPIENTS_SQL, [
        senders,
        NETWORK,
        windowSpan(head),
      ])
    : [];
  const funders = new Map(counted.map((row) => [row.sender, row]));
  return spans.map((row) => {
    const funder = funders.get(senderOf(row)!);
    return {
      address: ss58(row.key),
      funder: funder ? ss58(funder.funder) : null,
      first_block: whole(row.first_block),
      funder_recipients: whole(funder?.recipients),
    };
  });
}

// The event citations depend only on the inbound spans. Start them as soon
// as those arrive, even while the recipient or earliest event scan is busy.
async function readInboundFunding(store: ChainViewsStore, account: string) {
  const firstSpans = await store.query<FirstSpanRow>(FIRST_SPANS_SQL, [
    NETWORK,
    account,
  ]);
  // The first distinct senders, oldest block first, each with its first span
  // read. Those read that share the block the cap falls in all stay until
  // their events say which came first.
  const funders = new Map<string, FirstSpanRow>();
  let newest: string | null = null;
  for (const row of firstSpans) {
    if (funders.has(row.sender_id)) continue;
    if (funders.size >= FUNDING_FIRST_FUNDER_CAP && row.first_block !== newest)
      break;
    funders.set(row.sender_id, row);
    newest = row.first_block;
  }
  const cite = funders.size
    ? firstTransfersStatement([...funders.values()], account)
    : null;
  const firsts = cite
    ? await store.query<FirstTransferRow>(cite.text, cite.values)
    : [];
  const cited = new Map(firsts.map((row) => [row.sender_id, row]));

  // A sender whose first event was not found sorts after its block's others.
  const place = (row: FirstFunder) =>
    row.event_index ?? Number.MAX_SAFE_INTEGER;
  const firstFunders = [...funders.values()]
    .map((row) => ({
      address: ss58(row.sender),
      first_block: Number(row.first_block),
      last_block: Number(row.last_block),
      transfers: Number(row.transfers),
      amount_rao: row.amount_rao,
      event_index: whole(cited.get(row.sender_id)?.event_index),
      produced_ms: whole(cited.get(row.sender_id)?.produced),
    }))
    .sort((a, b) => a.first_block - b.first_block || place(a) - place(b))
    .slice(0, FUNDING_FIRST_FUNDER_CAP);
  return { firstSpans, firstFunders };
}

/** The account's funding from the chain core, or null when the core has no
 * account-event coverage to read it against. */
export async function readAccountFunding(
  store: ChainViewsStore,
  address: string,
): Promise<AccountFundingRead | null> {
  const key = finneyKeyHex(address);
  if (key === null) throw new TypeError("Invalid native funding account");
  const [window] = await store.query<WindowRow>(WINDOW_SQL, [
    NETWORK,
    key,
    NETWORK,
  ]);
  if (!window) return null;
  const floor = Number(window.floor);
  const head = Number(window.head);
  const pending = whole(window.pending);
  const lowestSpan = windowSpan(head);
  const read: AccountFundingRead = {
    first_seen_block: whole(window.first_seen),
    // The fill folds downward from the head, so while it is pending the
    // spans hold only the blocks above it.
    coverage: {
      transfers_from: pending === null ? floor : Math.max(floor, pending + 1),
      transfers_through: head,
      transfers_folded: pending === null,
    },
    first_funders: [],
    window_from_block: lowestSpan * SPAN,
    recipients: [],
    recipients_capped: false,
  };
  // The core has never seen the account: nothing sent it TAO or took any.
  if (window.account === null) return read;

  const span = whole(window.first_span);
  const low = span === null ? null : span * CHAIN_CORE_ACCOUNT_SPAN;
  const [{ firstSpans, firstFunders }, recipients, events] = await Promise.all([
    readInboundFunding(store, window.account),
    store.query<RecipientRow>(RECIPIENTS_SQL, [
      NETWORK,
      window.account,
      lowestSpan,
    ]),
    low !== null &&
    (read.first_seen_block === null || low < read.first_seen_block)
      ? store.query<{ first_event: string | null }>(EARLIEST_EVENT_SQL, [
          NETWORK,
          low,
          low + CHAIN_CORE_ACCOUNT_SPAN - 1,
          window.account,
          window.account,
        ])
      : [],
  ]);

  // The transfer fold can advance between the window and list reads.
  const observed = [
    read.first_seen_block,
    whole(events[0]?.first_event),
    ...firstSpans.map((row) => Number(row.first_block)),
    ...recipients.map((row) => Number(row.first_block)),
  ].filter((block) => block !== null);
  read.first_seen_block = observed.length ? Math.min(...observed) : null;

  read.first_funders = firstFunders;
  read.recipients = recipients.map((row) => ({
    address: ss58(row.recipient),
    first_block: Number(row.first_block),
    last_block: Number(row.last_block),
    transfers: Number(row.transfers),
    amount_rao: row.amount_rao,
  }));
  read.recipients_capped =
    Number(recipients[0]?.spans ?? 0) >= FUNDING_RECIPIENT_SPAN_CAP;
  return read;
}

/**
 * The account's funding, or null.
 *
 * Null for "no chain store bound" AND for a read that failed -- both render
 * as the same schema-stable decline, because a caller cannot act differently
 * on the two.
 */
export async function loadAccountFunding(
  env: unknown,
  address: string,
): Promise<AccountFundingRead | null> {
  const store = chainViewsStore(env);
  if (!store) return null;
  try {
    return await readAccountFunding(store, address);
  } catch (error) {
    console.error("account funding read failed:", error);
    return null;
  }
}

function toIso(ms: number | null): string | null {
  if (!((ms ?? 0) > 0)) return null;
  return new Date(ms!).toISOString();
}

/** What the reads behind this route do not reach. */
export const ACCOUNT_FUNDING_CANNOT_SEE: readonly string[] = [
  "Transfers before coverage.transfers_from: when it is above the account's first block, an earlier funder may exist.",
  `First funders are read from the account's oldest ${FUNDING_FIRST_SPAN_SCAN} inbound transfer spans.`,
  `Recipients are read from the newest ${FUNDING_RECIPIENT_SPAN_CAP} outbound transfer spans of the window; recipients_capped says when that bound was reached, making recipient_count a floor.`,
  "TAO moved other than by a Balances transfer: stake moves, swaps and EVM transfers are not funding here.",
  "A funder or recipient is an account, not a person. Being funded by an account, or funding one, is not a finding about either.",
];

export function buildAccountFunding(
  read: AccountFundingRead | null,
  address: string,
): Row {
  const recipientCount = read ? read.recipients.length : null;
  return {
    schema_version: 1,
    address,
    first_seen_block: read?.first_seen_block ?? null,
    coverage: read?.coverage ?? null,
    // Whether the account may predate what the spans hold.
    coverage_limited: read
      ? read.first_seen_block === null ||
        read.first_seen_block <= read.coverage.transfers_from
      : null,
    first_funders: (read?.first_funders ?? []).map((row) => ({
      address: row.address,
      first_block: row.first_block,
      event_index: row.event_index,
      source_url:
        row.event_index === null
          ? `${SITE_ORIGIN}/blocks/${row.first_block}`
          : `${SITE_ORIGIN}/events/${row.first_block}/${row.event_index}`,
      observed_at: toIso(row.produced_ms),
      last_block: row.last_block,
      transfers: row.transfers,
      amount_rao: row.amount_rao,
    })),
    window_blocks: FUNDING_WINDOW_BLOCKS,
    window_from_block: read?.window_from_block ?? null,
    recipient_count: recipientCount,
    recipients_capped: read?.recipients_capped ?? null,
    hub:
      recipientCount === null ? null : recipientCount >= FUNDING_HUB_RECIPIENTS,
    recipients: (read?.recipients ?? []).slice(0, FUNDING_RECIPIENT_LIST_CAP),
    cannot_see: [...ACCOUNT_FUNDING_CANNOT_SEE],
  };
}
