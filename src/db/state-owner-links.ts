// A subnet's owner links from the state schema and the chain core: the
// owner's own keys, and the accounts one step from the owner coldkey through
// an event the chain recorded, behind src/owner-links-store.ts.
//
// Three sources, each the schema's search_path:
//
// - `state`: the owner row (state.subnets), the subnet's current UIDs
//   (state.neuron_registrations), the owner hotkeys' child keys
//   (state.child_keys) and who holds stake on the subnet (state.stake_shares,
//   whose primary key leads with the coldkey, so each probe is an index read).
// - `views` (state_views): the key-swap events naming the owner coldkey on
//   either side (relation_event_rows, one index walk a side), its stake
//   transfers to other coldkeys (relation_event_rows, the account index, the
//   newest OWNER_LINK_STAKE_TRANSFER_CAP folded per recipient) and the block
//   range the derivation is complete over (relation_coverage, with the
//   families still refilling).
// - `chain`: the owner coldkey's outbound transfer spans
//   (chain.transfer_pair_spans, migration 0111's sender key, newest span
//   first), the account-event floor and head (chain.coverage), the span fill
//   still pending, and the first transfer of each kept funding path
//   (chain.account_events, a Transfer's hotkey column holding its sender and
//   its coldkey column its recipient).
//
// A FUNDING PATH COUNTS ONLY TOWARD A PARTICIPANT. The owner coldkey pays
// exchanges, contractors and services; a recipient that holds neither a UID
// nor stake on this subnet is not listed, because a transfer alone says
// nothing about the subnet. A stake path is held to the same bar, whichever
// subnet its stake moved on. A key swap is listed whatever the account
// holds, since it moves the owner's own key.
//
// Null until the producer has observed the families a read rests on, and for
// a subnet with no owner row, so an unfilled table is the decline and never
// "no links".

import {
  OWNER_LINK_RELATION_CAP,
  OWNER_LINK_STAKE_TRANSFER_CAP,
  OWNER_LINK_SWAP_METHODS,
  OWNER_LINK_TRANSFER_SPAN_CAP,
  type OwnerChildKey,
  type OwnerLinkEvent,
  type OwnerLinkHotkey,
  type OwnerLinkedAccount,
  type OwnerLinksStore,
} from "../owner-links-store.ts";
import { FUNDING_WINDOW_BLOCKS } from "../chain-core-account-funding.ts";
import { ss58FromKeyHex } from "../state-account-keys.ts";
import { heldSince } from "./history-served.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** The only network the state schema's relations are derived for. */
const NETWORK = "finney";

const ms = (column: string) =>
  `(extract(epoch FROM ${column}) * 1000)::bigint::text`;

function checkNetuid(netuid: number) {
  // A netuid is a u16; a store must not widen it into a scan nothing can
  // have asked for.
  if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
    throw new TypeError("Invalid native owner links subnet");
}

/** A 32-byte key crossed as hex, as its finney address. Every key read here
 * is a 32-byte column by its table's own CHECK. */
const ss58 = (hex: string) => ss58FromKeyHex(hex) as string;

/** A number the driver returned as text, or null. */
const whole = (value: unknown): number | null =>
  value == null ? null : Number(value);

/** The families every read rests on. */
const REQUIRED = ["subnets", "metagraph", "stake_shares"] as const;

/** (netuid): the current owner row, at the subnets observation. */
const OWNER_SQL =
  "SELECT encode(s.owner_hotkey, 'hex') AS hotkey, encode(s.owner_coldkey, 'hex') AS coldkey, " +
  `o.block_number::text AS block, ${ms("o.observed_at")} AS captured ` +
  "FROM subnets s JOIN observations o ON o.family = 'subnets' " +
  "WHERE s.netuid = ? AND s.valid_to IS NULL";

/** (netuid): the subnet's current UIDs. A uid is a u16, so the read is
 * bounded by the subnet's own size. */
const UIDS_SQL =
  "SELECT uid, encode(hotkey, 'hex') AS hotkey, encode(coldkey, 'hex') AS coldkey " +
  "FROM neuron_registrations WHERE netuid = ? AND valid_to IS NULL ORDER BY uid";

/** (netuid, hotkey hexes as JSON): the owner hotkeys' current child keys. */
const CHILD_KEYS_SQL =
  "SELECT encode(parent, 'hex') AS parent, encode(child, 'hex') AS child, " +
  `proportion::text AS proportion, ${heldSince("child_keys", "c", ["parent", "netuid", "child"], "proportion")}::text AS since ` +
  "FROM child_keys c WHERE netuid = ? AND valid_to IS NULL " +
  "AND parent IN (SELECT decode(value, 'hex') FROM jsonb_array_elements_text(?::jsonb)) " +
  "ORDER BY parent, proportion DESC, child";

/** (netuid, coldkey hexes as JSON): which of the coldkeys hold stake on the
 * subnet now. */
const STAKERS_SQL =
  "SELECT DISTINCT encode(coldkey, 'hex') AS coldkey FROM stake_shares " +
  "WHERE netuid = ? AND valid_to IS NULL " +
  "AND coldkey IN (SELECT decode(value, 'hex') FROM jsonb_array_elements_text(?::jsonb))";

/** One side of the key-swap events naming the owner coldkey, newest first. */
const SWAP_SIDE = (owner: "account" | "counterparty") => {
  const other = owner === "account" ? "counterparty" : "account";
  const relation = owner === "account" ? "successor" : "predecessor";
  return (
    `(SELECT '${relation}' AS relation, method, encode(${other}, 'hex') AS other, ` +
    "block_number AS b, event_index, " +
    `${ms("produced_at")} AS produced FROM relation_event_rows ` +
    "WHERE network_id = ? AND family = 'key_swap' AND method = ANY(?::text[]) " +
    `AND ${owner} = decode(?, 'hex') AND ${other} IS NOT NULL AND ${other} <> ${owner} ` +
    `ORDER BY block_number DESC, event_index DESC LIMIT ${OWNER_LINK_RELATION_CAP})`
  );
};

/** (the two sides' parameters): the owner coldkey's key swaps, newest first. */
const SWAPS_SQL =
  "SELECT s.relation, s.method, s.other, s.b::text AS block, s.event_index, s.produced FROM (" +
  SWAP_SIDE("account") +
  " UNION ALL " +
  SWAP_SIDE("counterparty") +
  ") s ORDER BY s.b DESC, s.event_index DESC";

/** (network, owner hex): the owner coldkey's stake transfers to another
 * coldkey, the newest OWNER_LINK_STAKE_TRANSFER_CAP folded per recipient:
 * the first and newest read, the first one's event and time, how many. */
const STAKE_TRANSFERS_SQL =
  "SELECT encode(t.counterparty, 'hex') AS other, count(*)::text AS transfers, " +
  "min(t.block_number)::text AS first_block, max(t.block_number)::text AS last_block, " +
  "(array_agg(t.event_index ORDER BY t.block_number, t.event_index))[1] AS event_index, " +
  `(array_agg(${ms("t.produced_at")} ORDER BY t.block_number, t.event_index))[1] AS produced, ` +
  "sum(count(*)) OVER ()::text AS total FROM (" +
  "SELECT counterparty, block_number, event_index, produced_at FROM relation_event_rows " +
  "WHERE network_id = ? AND family = 'stake' AND method = 'StakeTransferred' " +
  "AND account = decode(?, 'hex') AND counterparty IS NOT NULL AND counterparty <> account " +
  `ORDER BY block_number DESC, event_index DESC LIMIT ${OWNER_LINK_STAKE_TRANSFER_CAP}) t ` +
  "GROUP BY t.counterparty";

const RELATION_COVERAGE_SQL =
  "SELECT complete_from::text AS complete_from, complete_through::text AS complete_through, derived, " +
  "refilling FROM relation_coverage WHERE network_id = ?";

/** (network, owner hex, network, network): the window, the owner's account
 * id, and its outbound spans' recipients, the newest OWNER_LINK_TRANSFER_SPAN_CAP
 * spans folded per recipient. One row with null recipient columns when the
 * owner has sent nothing the spans hold. */
const SPANS_SQL =
  "WITH p AS (SELECT c.complete_from AS floor, c.complete_through AS head, " +
  "(SELECT f.pending_through FROM chain.transfer_pair_fill f WHERE f.network_id = ? " +
  "AND f.pending_through >= f.first_block) AS pending, " +
  "(SELECT a.account FROM chain.accounts a WHERE a.public_key = decode(?, 'hex')) AS account " +
  "FROM chain.coverage c WHERE c.network_id = ? AND c.family = 'account_events') " +
  "SELECT p.floor::text AS floor, p.head::text AS head, p.pending::text AS pending, " +
  "p.account::text AS account, r.recipient_id, r.recipient, r.transfers, r.amount_rao, " +
  "r.first_block, r.last_block, r.spans FROM p LEFT JOIN LATERAL (" +
  "SELECT t.recipient::text AS recipient_id, encode(a.public_key, 'hex') AS recipient, " +
  "sum(t.transfers)::text AS transfers, " +
  "CASE WHEN bool_and(t.valued) THEN sum(t.amount_rao)::text END AS amount_rao, " +
  "min(t.first_block)::text AS first_block, max(t.last_block)::text AS last_block, " +
  "sum(count(*)) OVER ()::text AS spans FROM (" +
  "SELECT s.recipient, s.valued, s.transfers, s.amount_rao, s.first_block, s.last_block " +
  "FROM chain.transfer_pair_spans s WHERE s.network_id = ? AND s.sender = p.account " +
  "AND s.recipient IS NOT NULL AND s.recipient <> p.account " +
  `ORDER BY s.span DESC LIMIT ${OWNER_LINK_TRANSFER_SPAN_CAP}) t ` +
  "JOIN chain.accounts a ON a.account = t.recipient GROUP BY t.recipient, a.public_key) r ON p.account IS NOT NULL";

type OwnerRow = {
  hotkey: string;
  coldkey: string;
  block: string;
  captured: string;
};
type UidRow = { uid: number; hotkey: string; coldkey: string };
type ChildRow = {
  parent: string;
  child: string;
  proportion: string;
  since: string;
};
type SwapRow = {
  relation: "successor" | "predecessor";
  method: string;
  other: string;
  block: string;
  event_index: number;
  produced: string | null;
};
type StakeTransferRow = {
  other: string;
  transfers: string;
  first_block: string;
  last_block: string;
  event_index: number;
  produced: string | null;
  total: string;
};
type CoverageRow = {
  complete_from: string | null;
  complete_through: string | null;
  derived: boolean | null;
  refilling: string[] | null;
};
type SpanRow = {
  floor: string | null;
  head: string | null;
  pending: string | null;
  account: string | null;
  recipient_id: string | null;
  recipient: string | null;
  transfers: string | null;
  amount_rao: string | null;
  first_block: string | null;
  last_block: string | null;
  spans: string | null;
};
type FirstTransferRow = {
  recipient_id: string;
  event_index: number | null;
  produced: string | null;
};

/** Whether every family named has a whole observation. */
async function observedFamilies(state: Query, families: readonly string[]) {
  const rows = await state.query<{ family: string }>(
    "SELECT family FROM observations WHERE family = ANY(?::text[])",
    [[...families]],
  );
  return new Set(rows.map((row) => row.family));
}

/** Each key's hotkeys on the subnet, with their UIDs, by coldkey hex. */
function hotkeysByColdkey(uids: UidRow[]) {
  const out = new Map<string, Map<string, number[]>>();
  for (const row of uids) {
    const byHotkey = out.get(row.coldkey) ?? new Map<string, number[]>();
    // A hotkey holds at most one UID on a subnet.
    byHotkey.set(row.hotkey, [Number(row.uid)]);
    out.set(row.coldkey, byHotkey);
  }
  return out;
}

const hotkeyList = (byHotkey: Map<string, number[]> | undefined) =>
  [...(byHotkey ?? new Map<string, number[]>())]
    .map(([hotkey, uids]) => ({ hotkey: ss58(hotkey), uids }))
    .sort((a, b) => a.uids[0]! - b.uids[0]!);

/** The first blocks one citation read holds an arm for. */
export const OWNER_LINK_CITED_BLOCKS_PER_READ = 16;

/** Each kept funding path's first transfer, its event and its block's time.
 *
 * Every first block is an arm of its own, so it reaches the planner as a
 * constant and the plan holds that block's chunk alone. Joined to a list of
 * blocks instead, the plan held every chunk of the account index, as the first
 * funders' did (src/chain-core-account-funding.ts). An owner can have paid many
 * participants, so the arms are read a bounded number at a time. */
export async function readFirstTransfers(
  chain: Query,
  owner: string | null,
  paths: readonly { recipient_id: string | null; first_block: string | null }[],
): Promise<FirstTransferRow[]> {
  const byBlock = new Map<string, string[]>();
  for (const { recipient_id, first_block } of paths)
    byBlock.set(first_block!, [
      ...(byBlock.get(first_block!) ?? []),
      recipient_id!,
    ]);
  const blocks = [...byBlock];
  const arm =
    "SELECT e.block_number AS block, e.coldkey AS recipient, min(e.event_index) AS event_index " +
    "FROM chain.account_events e WHERE e.network_id = ? AND e.block_number = ? " +
    "AND e.hotkey = ?::bigint AND e.coldkey = ANY(?::bigint[]) " +
    "AND e.kind = ANY(chain.transfer_kinds()) GROUP BY e.block_number, e.coldkey";
  const found: FirstTransferRow[] = [];
  for (let at = 0; at < blocks.length; at += OWNER_LINK_CITED_BLOCKS_PER_READ) {
    const read = blocks.slice(at, at + OWNER_LINK_CITED_BLOCKS_PER_READ);
    const rows = await chain.query<FirstTransferRow>(
      "SELECT k.recipient::text AS recipient_id, e.event_index, " +
        `${ms("b.produced_at")} AS produced ` +
        "FROM unnest(?::bigint[], ?::bigint[]) AS k(recipient, block) " +
        `LEFT JOIN (${read.map(() => arm).join(" UNION ALL ")}) e ` +
        "ON e.block = k.block AND e.recipient = k.recipient " +
        "LEFT JOIN chain.blocks b ON b.network_id = ? AND b.block_number = k.block",
      [
        read.flatMap(([, recipients]) => recipients),
        read.flatMap(([block, recipients]) => recipients.map(() => block)),
        ...read.flatMap(([block, recipients]) => [
          NETWORK,
          block,
          owner,
          recipients,
        ]),
        NETWORK,
      ],
    );
    found.push(...rows);
  }
  return found;
}

export function createStateOwnerLinksStore(
  state: Query,
  views: Query,
  chain: Query,
): OwnerLinksStore {
  return Object.freeze({
    async links(netuid: number) {
      checkNetuid(netuid);
      const seen = await observedFamilies(state, [...REQUIRED, "child_keys"]);
      if (!REQUIRED.every((family) => seen.has(family))) return null;
      const [owner] = await state.query<OwnerRow>(OWNER_SQL, [netuid]);
      if (!owner) return null;

      const uids = await state.query<UidRow>(UIDS_SQL, [netuid]);
      const byColdkey = hotkeysByColdkey(uids);

      // The owner's hotkeys: SubnetOwnerHotkey, UID or not, and every hotkey
      // registered under the owner coldkey.
      const ownerHotkeys = new Map(byColdkey.get(owner.coldkey) ?? []);
      if (!ownerHotkeys.has(owner.hotkey))
        ownerHotkeys.set(
          owner.hotkey,
          uids
            .filter((row) => row.hotkey === owner.hotkey)
            .map((row) => Number(row.uid)),
        );
      // A uid belongs to one hotkey, so only SubnetOwnerHotkey can hold none;
      // it sorts last.
      const owner_hotkeys: OwnerLinkHotkey[] = [...ownerHotkeys]
        .map(([hotkey, list]) => ({ hotkey: ss58(hotkey), uids: list }))
        .sort((a, b) => (a.uids[0] ?? Infinity) - (b.uids[0] ?? Infinity));

      const child_keys: OwnerChildKey[] | null = seen.has("child_keys")
        ? (
            await state.query<ChildRow>(CHILD_KEYS_SQL, [
              netuid,
              JSON.stringify([...ownerHotkeys.keys()]),
            ])
          ).map((row) => ({
            parent: ss58(row.parent),
            child: ss58(row.child),
            proportion: row.proportion,
            since_block: Number(row.since),
          }))
        : null;

      const side = [NETWORK, [...OWNER_LINK_SWAP_METHODS], owner.coldkey];
      const [swaps, staked, [relations]] = await Promise.all([
        views.query<SwapRow>(SWAPS_SQL, [...side, ...side]),
        views.query<StakeTransferRow>(STAKE_TRANSFERS_SQL, [
          NETWORK,
          owner.coldkey,
        ]),
        views.query<CoverageRow>(RELATION_COVERAGE_SQL, [NETWORK]),
      ]);

      const spans = await chain.query<SpanRow>(SPANS_SQL, [
        NETWORK,
        owner.coldkey,
        NETWORK,
        NETWORK,
      ]);
      const window = spans[0];
      // The window's one row when the owner has sent nothing carries null
      // recipient columns.
      const recipients = spans.filter((row) => row.recipient !== null);

      // Who among the candidates participates in the subnet: a UID from the
      // registrations already read, stake from one probe.
      const candidates = [
        ...new Set([
          ...swaps.map((row) => row.other),
          ...staked.map((row) => row.other),
          ...recipients.map((row) => row.recipient!),
        ]),
      ].filter((hex) => hex !== owner.coldkey);
      const stakers =
        candidates.length === 0
          ? new Set<string>()
          : new Set(
              (
                await state.query<{ coldkey: string }>(STAKERS_SQL, [
                  netuid,
                  JSON.stringify(candidates),
                ])
              ).map((row) => row.coldkey),
            );
      const participates = (hex: string) =>
        byColdkey.has(hex) || stakers.has(hex);

      const kept = recipients.filter((row) => participates(row.recipient!));
      // A recipient row exists only beside the owner's account id.
      const firsts = await readFirstTransfers(
        chain,
        window?.account ?? null,
        kept,
      );
      const first = new Map(firsts.map((row) => [row.recipient_id, row]));

      const links = new Map<string, OwnerLinkEvent[]>();
      const add = (hex: string, event: OwnerLinkEvent) =>
        links.set(hex, [...(links.get(hex) ?? []), event]);
      for (const row of swaps)
        add(row.other, {
          relation: row.relation,
          method: row.method,
          block_number: Number(row.block),
          event_index: Number(row.event_index),
          produced_ms: whole(row.produced),
          last_block: null,
          amount_rao: null,
          transfers: null,
        });
      for (const row of kept) {
        const cited = first.get(row.recipient_id!);
        add(row.recipient!, {
          relation: "funded-by-owner",
          method: "Transfer",
          block_number: Number(row.first_block),
          event_index: whole(cited?.event_index),
          produced_ms: whole(cited?.produced),
          last_block: whole(row.last_block),
          amount_rao: row.amount_rao,
          transfers: whole(row.transfers),
        });
      }

      for (const row of staked.filter((row) => participates(row.other)))
        add(row.other, {
          relation: "stake-from-owner",
          method: "StakeTransferred",
          block_number: Number(row.first_block),
          event_index: Number(row.event_index),
          produced_ms: whole(row.produced),
          last_block: Number(row.last_block),
          amount_rao: null,
          transfers: Number(row.transfers),
        });

      // Every account the owner sent TAO or stake to, participant or not, and
      // the blocks its transfers span.
      const sent = [...recipients, ...staked].map((row) => ({
        other: "other" in row ? row.other : row.recipient!,
        first: Number(row.first_block),
        last: Number(row.last_block),
      }));
      const payeesUpTo = (events: OwnerLinkEvent[]) => {
        const paths = events.filter((event) => event.transfers !== null);
        if (paths.length === 0) return null;
        const end = Math.max(...paths.map((event) => event.last_block!));
        return new Set(
          sent
            .filter(
              (path) =>
                path.first <= end && path.last > end - FUNDING_WINDOW_BLOCKS,
            )
            .map((path) => path.other),
        ).size;
      };

      const newest = (events: OwnerLinkEvent[]) =>
        Math.max(...events.map((e) => e.last_block ?? e.block_number));
      // The newest link first; a tie in key order, which is address order.
      const accounts: OwnerLinkedAccount[] = [...links]
        .sort(
          ([a, x], [b, y]) =>
            newest(y) - newest(x) ||
            Buffer.compare(Buffer.from(a, "hex"), Buffer.from(b, "hex")),
        )
        .map(([hex, events]) => {
          const hotkeys = hotkeyList(byColdkey.get(hex));
          return {
            coldkey: ss58(hex),
            hotkeys,
            holds_uid: hotkeys.length > 0,
            holds_stake: stakers.has(hex),
            payees: payeesUpTo(events),
            links: events.sort(
              (a, b) =>
                (b.last_block ?? b.block_number) -
                (a.last_block ?? a.block_number),
            ),
          };
        });

      const pending = whole(window?.pending);
      const floor = whole(window?.floor);
      return {
        block_number: Number(owner.block),
        captured_ms: Number(owner.captured),
        owner_coldkey: ss58(owner.coldkey),
        owner_hotkey: ss58(owner.hotkey),
        owner_hotkeys,
        accounts,
        child_keys,
        coverage: {
          relations_from: whole(relations?.complete_from),
          relations_through: whole(relations?.complete_through),
          relations_derived: relations?.derived === true,
          stake_transfers_derived:
            relations?.derived === true &&
            !(relations.refilling ?? []).includes("stake"),
          transfers_from:
            pending === null ? floor : Math.max(Number(floor), pending + 1),
          transfers_through: whole(window?.head),
          transfers_folded: window !== undefined && pending === null,
        },
        transfers_capped:
          (whole(recipients[0]?.spans) ?? 0) >= OWNER_LINK_TRANSFER_SPAN_CAP,
        stake_transfers_capped:
          (whole(staked[0]?.total) ?? 0) >= OWNER_LINK_STAKE_TRANSFER_CAP,
      };
    },
  });
}
