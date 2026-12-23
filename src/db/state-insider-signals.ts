// A subnet's insider-signal inputs from the state schema and the chain core,
// behind src/insider-signals-store.ts.
//
// Three sources, each the schema's search_path:
//
// - `state`: each UTC day's last epoch over the window
//   (state.metagraph_epochs, the (netuid, block_time DESC) index), the UID
//   holders at each of those blocks (state.neuron_registrations, the rows
//   valid there), the current weights (state.weights, mechanism 0's index is
//   the netuid), the recent registrations and the subnet's own registration
//   block (state.subnets).
// - `views` (state_views): the owner-linked set's admin calls on the subnet
//   (admin_action_rows, the (network_id, netuid, block_number DESC) index),
//   the coldkey-swap events naming the owner coldkey (relation_event_rows)
//   and the range the derivation is complete over (relation_coverage).
// - `chain`: for every current UID coldkey and recent registrant, its first
//   funder and that funder's hub count, as account funding reads them
//   (readFirstFunders, src/account-funding.ts), over the account-event
//   window (chain.coverage); and for the owner-linked set its stake events
//   on the subnet by day (chain.account_event_rollups, its primary key by
//   account) and the TAO it sent outside the set (chain.transfer_pair_spans
//   by sender), each recipient's sender count bounded as account funding's
//   recipient count is.
//
// The lever reads (stake, locks, splits, burned fractions, ownership) are
// the second method, asked with the owner-linked set the owner-links read
// resolved; each reads null on its own when its family is unobserved.
//
// Null until the producer has observed the subnets and metagraph families,
// and for a subnet with no epoch, so an unfilled table is the decline and
// never "no insiders".

import {
  INSIDER_ACTION_CAP,
  INSIDER_BLOCKS_PER_DAY,
  INSIDER_DAYS,
  INSIDER_ENTRY_CHANGE_CAP,
  INSIDER_FUNDER_CAP,
  INSIDER_LEVER_WINDOW_BLOCKS,
  INSIDER_LOCK_WINDOW_BLOCKS,
  INSIDER_EMISSION_EPOCH_CAP,
  INSIDER_HUB_SPAN_CAP,
  INSIDER_OUTFLOW_CAP,
  INSIDER_REGISTRANT_CAP,
  INSIDER_REGISTRANT_WINDOW_BLOCKS,
  dayBefore,
  type InsiderDay,
  type InsiderEntryChange,
  type InsiderLeversQuery,
  type InsiderLeversRead,
  type InsiderOwnerEvent,
  type InsiderSignalsRead,
  type InsiderSignalsStore,
  type InsiderSplit,
} from "../insider-signals-store.ts";
import {
  FUNDING_HUB_RECIPIENTS,
  readFirstFunders,
} from "../chain-core-account-funding.ts";
import { INSIDER_ENTRY_CALL_PARAMS } from "../insider-entry.ts";
import { finneyKeyHex, ss58FromKeyHex } from "../state-account-keys.ts";
import { completeFrom, heldSince } from "./history-served.ts";
import { TOP_HOLDER_FLOW_WINDOW_SQL } from "../chain-core-top-holder-flows.ts";
import { STAKE_ADDED_KIND, STAKE_REMOVED_KIND } from "../chain-stake-flow.ts";
import { NEWEST_REGISTRATION } from "./registrations.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** The only network the chain core's transfer spans are read for. */
const NETWORK = "finney";

/** A transfer span is 1,000 blocks (migration 0105). */
const SPAN_BLOCKS = 1000;

const ms = (column: string) =>
  `(extract(epoch FROM ${column}) * 1000)::bigint::text`;

const utcDay = "to_char(block_time AT TIME ZONE 'UTC', 'YYYY-MM-DD')";

function checkNetuid(netuid: number) {
  if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
    throw new TypeError("Invalid native insider signals subnet");
}

/** The families every read rests on. */
const REQUIRED = ["subnets", "metagraph"] as const;

/** An epoch the neuron reads may use: a live one, or one from where their
 * families' history is whole (migration 0146). */
const SERVED = "block_time >= (SELECT served_time FROM neuron_history_start)";

/** (netuid, netuid): each UTC day's last epoch over the window, newest day
 * first, anchored to the subnet's newest epoch. */
const DAYS_SQL =
  "SELECT day, block::text AS block, captured, validator_permit, dividends, incentive, stake FROM (" +
  `SELECT DISTINCT ON (${utcDay}) ${utcDay} AS day, block_number AS block, ` +
  `${ms("block_time")} AS captured, validator_permit, dividends, incentive, ` +
  "total_stake::text[] AS stake FROM metagraph_epochs WHERE netuid = ? " +
  `AND ${SERVED} AND validator_permit IS NOT NULL AND dividends IS NOT NULL ` +
  "AND incentive IS NOT NULL AND total_stake IS NOT NULL " +
  "AND block_time > (SELECT max(block_time) FROM metagraph_epochs WHERE netuid = ?) " +
  `- interval '${INSIDER_DAYS} days' ORDER BY ${utcDay} DESC, block_time DESC) d ORDER BY day DESC`;

/** (blocks, netuid): who held each UID at each day's block. A UID's ranges
 * never overlap, so the newest one begun by the block is the only one that can
 * hold it: one probe a UID and day, however long its history. */
const HOLDERS_SQL =
  "SELECT d.block::text AS block, r.uid, encode(r.hotkey, 'hex') AS hotkey, " +
  "encode(r.coldkey, 'hex') AS coldkey, r.registered_at_block::text AS registered FROM unnest(?::bigint[]) AS d(block) " +
  "CROSS JOIN (SELECT ?::integer AS netuid) n CROSS JOIN LATERAL generate_series(0, " +
  "(SELECT max(m.uid) FROM neuron_registrations m WHERE m.netuid = n.netuid)) AS s(uid) " +
  "JOIN LATERAL (SELECT x.* FROM neuron_registrations x WHERE x.netuid = n.netuid AND x.uid = s.uid " +
  "AND x.valid_from <= d.block ORDER BY x.valid_from DESC LIMIT 1) r " +
  "ON r.valid_to IS NULL OR r.valid_to > d.block";

/** (netuid, uids, registration blocks, netuid): whether each registration was
 * paid in the first two epochs after it. Only those two epochs are read. A
 * tempo is the distance between the newest two epochs, and the pair must lie
 * within three of them, so a gap in the held epochs is not read as an early
 * or a late first payment. */
const ARRIVALS_SQL =
  "WITH t AS (SELECT max(x.epoch_block) - min(x.epoch_block) AS tempo FROM (SELECT epoch_block " +
  "FROM metagraph_epochs WHERE netuid = ? ORDER BY block_time DESC LIMIT 2) x) " +
  "SELECT s.uid, s.block::text AS block, count(e.paid)::int AS epochs, " +
  "COALESCE(bool_or(e.paid), false) AS paid " +
  "FROM unnest(?::int[], ?::bigint[]) AS s(uid, block) LEFT JOIN LATERAL (" +
  "SELECT COALESCE(m.incentive[s.uid + 1], 0) > 0 AS paid FROM metagraph_epochs m " +
  `WHERE m.netuid = ? AND m.${SERVED} AND m.incentive IS NOT NULL AND m.block_number > s.block ` +
  "AND m.block_number <= s.block + 3 * (SELECT tempo FROM t) " +
  "ORDER BY m.block_number LIMIT 2) e ON true GROUP BY s.uid, s.block";

/** (netuid, lever window start, parameter names): each change of the named
 * parameters, newest first. A change happened after one observation and by
 * the next, so it is bounded by both. One value on both sides of a block, as
 * where a walk of old blocks meets a new subnet, is no change. */
const PARAM_CHANGES_SQL =
  "SELECT h.name AS param, p.changed_after::text AS after_block, p.valid_from::text AS block, " +
  "o.value::text AS before, p.value::text AS now FROM subnet_hyperparams p " +
  "JOIN hyperparams h ON h.id = p.param AND h.scope = 'hyperparameter' " +
  "JOIN subnet_hyperparams o ON o.netuid = p.netuid AND o.param = p.param AND o.valid_to = p.valid_from " +
  `WHERE p.netuid = ? AND p.valid_from >= greatest(?::bigint, ${completeFrom("subnet-hyperparams")}) ` +
  "AND p.changed_after IS NOT NULL AND o.value IS DISTINCT FROM p.value " +
  "AND h.name = ANY(?::text[]) " +
  `ORDER BY p.valid_from DESC, h.name LIMIT ${INSIDER_ENTRY_CHANGE_CAP}`;

/** (netuid): the current weights, mechanism 0. */
const WEIGHTS_SQL =
  "SELECT uid, targets, weights FROM weights WHERE netuid_index = ? AND valid_to IS NULL ORDER BY uid";

/** (netuid, from block): each registration since the block, oldest first. */
const REGISTRANTS_SQL =
  "SELECT DISTINCT ON (registered_at_block, uid) uid, registered_at_block::text AS block, " +
  "encode(hotkey, 'hex') AS hotkey, encode(coldkey, 'hex') AS coldkey " +
  "FROM neuron_registrations WHERE netuid = ? AND registered_at_block >= ? " +
  `AND (valid_to IS NULL OR valid_to > ${completeFrom("neuron-registrations")}) ` +
  `ORDER BY registered_at_block, uid, valid_from LIMIT ${INSIDER_REGISTRANT_CAP}`;

/** (netuid): the current registration's block. */
const SUBNET_SQL =
  "SELECT registered_at_block::text AS block FROM subnets WHERE netuid = ? AND valid_to IS NULL";

/** (network): the account-event window the spans fold. */
const COVERAGE_SQL =
  "SELECT complete_from::text AS floor, complete_through::text AS head FROM chain.coverage " +
  "WHERE network_id = ? AND family = 'account_events'";

/** (netuid, three times, coldkey hexes as JSON): the coldkeys' alpha on the
 * subnet now, each share position valued at its hotkey's newest pool since the netuid was
 * last registered. */
export const HOLDINGS_SQL =
  "WITH e AS (SELECT hotkeys, total_alpha, total_shares FROM hotkey_alpha_epochs " +
  `WHERE netuid = ? AND block_number >= ${NEWEST_REGISTRATION} ` +
  "ORDER BY block_number DESC LIMIT 1), " +
  "p AS (SELECT p.hotkey, p.alpha, p.shares FROM e " +
  "CROSS JOIN LATERAL unnest(e.hotkeys, e.total_alpha, e.total_shares) AS p(hotkey, alpha, shares)) " +
  "SELECT COALESCE(sum(floor(s.shares * p.alpha / NULLIF(p.shares, 0))), 0)::text AS alpha " +
  "FROM stake_shares s JOIN p ON p.hotkey = s.hotkey WHERE s.netuid = ? AND s.valid_to IS NULL " +
  "AND s.coldkey IN (SELECT decode(value, 'hex') FROM jsonb_array_elements_text(?::jsonb))";

/** (netuid, netuid, uids): each asked UID's emission over the newest 7 and 30
 * days of the subnet's epochs. Only the asked UIDs' elements are read, never
 * every UID of every epoch, and at most INSIDER_EMISSION_EPOCH_CAP epochs. */
const EMISSION_SQL =
  "SELECT u.uid, " +
  "COALESCE(sum(m.emission[u.uid + 1]) FILTER (WHERE m.block_time > x.newest - interval '7 days'), 0)::text AS d7, " +
  "COALESCE(sum(m.emission[u.uid + 1]), 0)::text AS d30 FROM (SELECT max(block_time) AS newest " +
  "FROM metagraph_epochs WHERE netuid = ?) x CROSS JOIN LATERAL (SELECT e.block_time, e.emission " +
  `FROM metagraph_epochs e WHERE e.netuid = ? AND e.${SERVED} AND e.block_time > x.newest - interval '30 days' ` +
  `ORDER BY e.block_time DESC LIMIT ${INSIDER_EMISSION_EPOCH_CAP}) m ` +
  "CROSS JOIN unnest(?::int[]) AS u(uid) GROUP BY u.uid";

/** (lock window start twice, netuid, coldkey hexes as JSON, lock window
 * start): each owner-linked lock's mass now and at the window's start. */
const LOCKS_SQL =
  "SELECT encode(coldkey, 'hex') AS coldkey, encode(hotkey, 'hex') AS hotkey, " +
  "COALESCE(sum(locked_mass) FILTER (WHERE valid_to IS NULL), 0)::text AS now, " +
  "COALESCE(sum(locked_mass) FILTER (WHERE valid_from <= ? AND (valid_to IS NULL OR valid_to > ?)), 0)::text AS before " +
  "FROM stake_locks WHERE netuid = ? " +
  "AND coldkey IN (SELECT decode(value, 'hex') FROM jsonb_array_elements_text(?::jsonb)) " +
  "AND (valid_to IS NULL OR valid_to > ?) GROUP BY coldkey, hotkey";

/** (netuid, coldkey hexes as JSON): the owner-linked coldkeys whose locks
 * decay now, and since when. */
const DECAYING_SQL =
  `SELECT encode(coldkey, 'hex') AS coldkey, ${heldSince("decaying_locks", "l", ["coldkey", "netuid"], "decaying")}::text AS since ` +
  "FROM decaying_locks l " +
  "WHERE netuid = ? AND valid_to IS NULL AND decaying " +
  "AND coldkey IN (SELECT decode(value, 'hex') FROM jsonb_array_elements_text(?::jsonb))";

/** (netuid, block, block): the current emission split and the one held at
 * the block. */
const SPLITS_SQL =
  "SELECT (valid_to IS NULL) AS current, owner_parts::text AS owner, validator_parts::text AS validator, " +
  "miner_parts::text AS miner, burn_parts::text AS burn, recycle_parts::text AS recycle " +
  "FROM subnet_emission_splits WHERE netuid = ? " +
  "AND (valid_to IS NULL OR (valid_from <= ? AND valid_to > ?))";

/** (netuid, first day): each day's burned miner fraction, oldest first. */
const BURNED_SQL =
  "SELECT miner_burned_fraction AS fraction FROM subnet_days WHERE netuid = ? " +
  "AND day >= ?::date AND miner_burned_fraction IS NOT NULL ORDER BY day";

/** (netuid, netuid, lever window start): the current registration's owner
 * rows that were valid in the window, oldest first. */
const OWNER_HISTORY_SQL =
  "SELECT valid_from::text AS block, encode(owner_coldkey, 'hex') AS coldkey, " +
  "encode(owner_hotkey, 'hex') AS hotkey FROM subnets WHERE netuid = ? " +
  "AND registered_at_block = (SELECT registered_at_block FROM subnets WHERE netuid = ? AND valid_to IS NULL) " +
  "AND (valid_to IS NULL OR valid_to > ?) ORDER BY valid_from";

/** (network, owner hex, lever window start): the coldkey-swap events naming
 * the owner coldkey as the old key in the window. */
const OWNER_SWAPS_SQL =
  "SELECT block_number::text AS block, method FROM relation_event_rows " +
  "WHERE network_id = ? AND family = 'key_swap' " +
  "AND method IN ('ColdkeySwapScheduled', 'ColdkeySwapAnnounced', 'ColdkeySwapped') " +
  "AND account = decode(?, 'hex') AND block_number >= ? ORDER BY block_number";

/** (network): whether the relation derivation covers anything. */
const RELATIONS_COVERED_SQL =
  "SELECT complete_from::text AS complete_from FROM relation_coverage WHERE network_id = ?";

/** (network, netuid, lever window start, signer addresses): the successful
 * admin calls made on the subnet with the owner's authority, newest first. A
 * subnet's AdminUtils call outside Sudo succeeds for its owner alone, and an
 * owner who acts through a proxy or a multisig is not its signer. */
const ACTIONS_SQL =
  "SELECT block_number::text AS block, extrinsic_index, signer, call FROM admin_action_rows " +
  "WHERE network_id = ? AND netuid = ? AND block_number >= ? AND success " +
  "AND (signer = ANY(?::text[]) OR (pallet = 'AdminUtils' " +
  "AND (via IS NULL OR via NOT LIKE 'Sudo.%'))) " +
  `ORDER BY block_number DESC, extrinsic_index DESC LIMIT ${INSIDER_ACTION_CAP}`;

/** (network, first day, netuid, addresses): the set's stake events on the
 * subnet per UTC day and kind, as the event's coldkey (sides 1 and 3). */
const STAKE_DAYS_SQL =
  "SELECT r.day::text AS day, k.name AS kind, " +
  "CASE WHEN bool_or(r.alpha_rao IS NULL) THEN NULL ELSE sum(r.alpha_rao) END::text AS alpha, " +
  "CASE WHEN bool_or(r.amount_rao IS NULL) THEN NULL ELSE sum(r.amount_rao) END::text AS tao, " +
  "min(r.first_block)::text AS first_block, max(r.last_block)::text AS last_block " +
  "FROM chain.accounts a JOIN chain.account_event_rollups r ON r.network_id = ? " +
  "AND r.account = a.account AND r.side IN (1, 3) AND r.day >= ?::date AND r.netuid = ? " +
  "JOIN chain.event_kinds k ON k.kind = r.kind " +
  `AND k.name IN ('${STAKE_ADDED_KIND}', '${STAKE_REMOVED_KIND}') ` +
  "WHERE a.ss58 = ANY(?::text[]) GROUP BY r.day, k.name ORDER BY r.day, k.name";

/** (addresses, network, span floor, network, span floor): TAO the set sent
 * each outside account since the floor, the largest first, and each listed
 * recipient's distinct senders over its newest INSIDER_HUB_SPAN_CAP spans of
 * the same window: every read is bounded by the window and by both caps, so
 * one request reads at most (INSIDER_OUTFLOW_CAP + 1) x INSIDER_HUB_SPAN_CAP
 * spans for the hub count. */
const OUTFLOWS_SQL =
  "WITH l AS (SELECT a.account FROM chain.accounts a WHERE a.ss58 = ANY(?::text[])), " +
  "o AS (SELECT s.recipient, CASE WHEN bool_and(s.valued) THEN sum(s.amount_rao) END AS amount " +
  "FROM chain.transfer_pair_spans s WHERE s.network_id = ? AND s.sender IN (SELECT account FROM l) " +
  "AND s.span >= ? AND s.recipient IS NOT NULL AND s.recipient NOT IN (SELECT account FROM l) " +
  `GROUP BY s.recipient ORDER BY amount DESC NULLS LAST LIMIT ${INSIDER_OUTFLOW_CAP + 1}) ` +
  "SELECT a.ss58 AS recipient, o.amount::text AS amount, h.senders::text AS senders FROM o " +
  "JOIN chain.accounts a ON a.account = o.recipient LEFT JOIN LATERAL (" +
  "SELECT count(DISTINCT x.sender) AS senders FROM (SELECT y.sender FROM chain.transfer_pair_spans y " +
  "WHERE y.network_id = ? AND y.recipient = o.recipient AND y.sender IS NOT NULL " +
  "AND y.sender <> y.recipient AND y.span >= ? " +
  `ORDER BY y.span DESC LIMIT ${INSIDER_HUB_SPAN_CAP}) x) h ON true ORDER BY o.amount DESC NULLS LAST`;

type SplitRow = {
  current: boolean;
  owner: string;
  validator: string;
  miner: string;
  burn: string;
  recycle: string;
};

type DayRow = {
  day: string;
  block: string;
  captured: string;
  validator_permit: boolean[];
  dividends: number[];
  incentive: number[];
  stake: string[];
};
type HolderRow = {
  block: string;
  uid: number;
  hotkey: string;
  coldkey: string;
  /** Null where a sampled row's runtime did not keep it. */
  registered: string | null;
};
type ArrivalRow = {
  uid: number;
  block: string;
  epochs: number;
  paid: boolean;
};
type ParamChangeRow = {
  param: string;
  after_block: string;
  block: string;
  before: string;
  now: string;
};
type WeightRow = { uid: number; targets: number[]; weights: number[] };
type RegistrantRow = {
  uid: number;
  block: string;
  hotkey: string;
  coldkey: string;
};

const whole = (value: unknown): number | null =>
  value == null ? null : Number(value);

async function observedFamilies(state: Query, families: readonly string[]) {
  const rows = await state.query<{ family: string }>(
    "SELECT family FROM observations WHERE family = ANY(?::text[])",
    [[...families]],
  );
  return new Set(rows.map((row) => row.family));
}

const split = (row: SplitRow | undefined): InsiderSplit | null =>
  row
    ? {
        owner: Number(row.owner),
        validator: Number(row.validator),
        miner: Number(row.miner),
        burn: Number(row.burn),
        recycle: Number(row.recycle),
      }
    : null;

/** Each parameter change the owner's own call accounts for: the newest such
 * call between the observations the change lies between. A change with none
 * (the runtime's, or root's) is not the owner's. */
function ownerEntryChanges(
  rows: readonly ParamChangeRow[],
  actions: NonNullable<InsiderLeversRead["actions"]>,
): InsiderEntryChange[] {
  return rows.flatMap((row) => {
    const call = actions.find(
      (action) =>
        INSIDER_ENTRY_CALL_PARAMS[action.call] === row.param &&
        action.block_number > Number(row.after_block) &&
        action.block_number <= Number(row.block),
    );
    return call
      ? [
          {
            block_number: call.block_number,
            extrinsic_index: call.extrinsic_index,
            param: row.param,
            before: Number(row.before),
            after: Number(row.now),
          },
        ]
      : [];
  });
}

async function readLevers(
  state: Query,
  views: Query,
  chain: Query,
  netuid: number,
  query: InsiderLeversQuery,
): Promise<InsiderLeversRead> {
  checkNetuid(netuid);
  const hexes = query.coldkeys.flatMap((address) => {
    const key = finneyKeyHex(address);
    return key === null ? [] : [key];
  });
  const ownerHex = finneyKeyHex(query.owner_coldkey);
  const keys = JSON.stringify(hexes);
  const head = query.block_number;
  const leverFrom = Math.max(0, head - INSIDER_LEVER_WINDOW_BLOCKS);
  const lockFrom = Math.max(0, head - INSIDER_LOCK_WINDOW_BLOCKS);
  const seen = await observedFamilies(state, [
    "stake_shares",
    "hotkey_alpha",
    "stake_locks",
    "subnet_hyperparams",
  ]);
  const locksSeen = seen.has("stake_locks");

  const [
    holdings,
    emission,
    locks,
    decaying,
    splits,
    burned,
    ownerRows,
    [relations],
    paramRows,
  ] = await Promise.all([
    seen.has("stake_shares") && seen.has("hotkey_alpha")
      ? state.query<{ alpha: string }>(HOLDINGS_SQL, [
          netuid,
          netuid,
          netuid,
          keys,
        ])
      : Promise.resolve(null),
    query.uids.length === 0
      ? Promise.resolve([])
      : state.query<{ uid: number; d7: string; d30: string }>(EMISSION_SQL, [
          netuid,
          netuid,
          query.uids,
        ]),
    locksSeen
      ? state.query<{
          coldkey: string;
          hotkey: string;
          now: string;
          before: string;
        }>(LOCKS_SQL, [lockFrom, lockFrom, netuid, keys, lockFrom])
      : Promise.resolve(null),
    locksSeen
      ? state.query<{ coldkey: string; since: string }>(DECAYING_SQL, [
          netuid,
          keys,
        ])
      : Promise.resolve(null),
    state.query<SplitRow>(SPLITS_SQL, [netuid, leverFrom, leverFrom]),
    state.query<{ fraction: number }>(BURNED_SQL, [
      netuid,
      dayBefore(query.day, INSIDER_DAYS - 1),
    ]),
    state.query<{ block: string; coldkey: string; hotkey: string }>(
      OWNER_HISTORY_SQL,
      [netuid, netuid, leverFrom],
    ),
    views.query<{ complete_from: string | null }>(RELATIONS_COVERED_SQL, [
      NETWORK,
    ]),
    seen.has("subnet_hyperparams")
      ? state.query<ParamChangeRow>(PARAM_CHANGES_SQL, [
          netuid,
          leverFrom,
          [...new Set(Object.values(INSIDER_ENTRY_CALL_PARAMS))],
        ])
      : Promise.resolve(null),
  ]);

  // The relation-derived reads answer only where the derivation covers.
  let actions: InsiderLeversRead["actions"] = null;
  let owner_events: InsiderOwnerEvent[] | null = null;
  if (relations && relations.complete_from !== null) {
    const [actionRows, swapRows] = await Promise.all([
      views.query<{
        block: string;
        extrinsic_index: number;
        signer: string;
        call: string;
      }>(ACTIONS_SQL, [NETWORK, netuid, leverFrom, query.coldkeys]),
      ownerHex === null
        ? Promise.resolve([])
        : views.query<{ block: string; method: string }>(OWNER_SWAPS_SQL, [
            NETWORK,
            ownerHex,
            leverFrom,
          ]),
    ]);
    actions = actionRows.map((row) => ({
      block_number: Number(row.block),
      extrinsic_index: Number(row.extrinsic_index),
      signer: row.signer,
      call: row.call,
    }));
    // An owner row that differs from the one before it, inside the window,
    // is a change of owner key.
    const changes: InsiderOwnerEvent[] = [];
    ownerRows.forEach((row, i) => {
      const before = ownerRows[i - 1];
      if (!before || Number(row.block) < leverFrom) return;
      if (row.coldkey !== before.coldkey)
        changes.push({
          block_number: Number(row.block),
          event: "owner-coldkey-changed",
        });
      if (row.hotkey !== before.hotkey)
        changes.push({
          block_number: Number(row.block),
          event: "owner-hotkey-changed",
        });
    });
    owner_events = [
      ...changes,
      ...swapRows.map((row) => ({
        block_number: Number(row.block),
        event: row.method,
      })),
    ].sort((a, b) => a.block_number - b.block_number);
  }

  // The chain core's reads: the set's stake days and its outflows.
  const [coverage] = await chain.query<{
    floor: string | null;
    head: string | null;
  }>(COVERAGE_SQL, [NETWORK]);
  let stake_days: InsiderLeversRead["stake_days"] = null;
  let stake_days_from: string | null = null;
  let outflows: InsiderLeversRead["outflows"] = null;
  let outflows_capped = false;
  if (coverage && coverage.head !== null) {
    const outflowFloor = Math.max(
      0,
      Math.floor(
        (Number(coverage.head) - INSIDER_LOCK_WINDOW_BLOCKS) / SPAN_BLOCKS,
      ),
    );
    const [[window], dayRows, outflowRows] = await Promise.all([
      chain.query<{ rolled: boolean | null; whole_from: string | null }>(
        TOP_HOLDER_FLOW_WINDOW_SQL,
        [NETWORK],
      ),
      chain.query<{
        day: string;
        kind: "StakeAdded" | "StakeRemoved";
        alpha: string | null;
        tao: string | null;
        first_block: string;
        last_block: string;
      }>(STAKE_DAYS_SQL, [
        NETWORK,
        dayBefore(
          query.day,
          INSIDER_LEVER_WINDOW_BLOCKS / INSIDER_BLOCKS_PER_DAY - 1,
        ),
        netuid,
        query.coldkeys,
      ]),
      chain.query<{
        recipient: string;
        amount: string | null;
        senders: string | null;
      }>(OUTFLOWS_SQL, [
        query.coldkeys,
        NETWORK,
        outflowFloor,
        NETWORK,
        outflowFloor,
      ]),
    ]);
    if (window?.rolled === true) {
      stake_days_from = window.whole_from;
      stake_days = dayRows.map((row) => ({
        day: row.day,
        kind: row.kind,
        alpha: whole(row.alpha),
        tao: whole(row.tao),
        first_block: Number(row.first_block),
        last_block: Number(row.last_block),
      }));
    }
    outflows_capped = outflowRows.length > INSIDER_OUTFLOW_CAP;
    outflows = outflowRows.slice(0, INSIDER_OUTFLOW_CAP).map((row) => ({
      recipient: row.recipient,
      tao: whole(row.amount),
      hub: (whole(row.senders) ?? 0) >= FUNDING_HUB_RECIPIENTS,
    }));
  }

  const ss58 = (hex: string) => ss58FromKeyHex(hex) as string;
  return {
    holdings_alpha: holdings === null ? null : Number(holdings[0]?.alpha ?? 0),
    emission: emission.map((row) => ({
      uid: Number(row.uid),
      alpha_7d: Number(row.d7),
      alpha_30d: Number(row.d30),
    })),
    stake_days,
    stake_days_from,
    locks:
      locks === null
        ? null
        : locks.map((row) => ({
            coldkey: ss58(row.coldkey),
            hotkey: ss58(row.hotkey),
            locked_now: Number(row.now),
            locked_before: Number(row.before),
          })),
    decaying:
      decaying === null
        ? null
        : decaying.map((row) => ({
            coldkey: ss58(row.coldkey),
            since_block: Number(row.since),
          })),
    outflows,
    outflows_capped,
    actions,
    entry_changes:
      actions === null || paramRows === null
        ? null
        : ownerEntryChanges(paramRows, actions),
    split: split(splits.find((row) => row.current)),
    split_before: split(splits.find((row) => !row.current)),
    burned_fractions: burned.map((row) => Number(row.fraction)),
    owner_events,
  };
}

export function createStateInsiderSignalsStore(
  state: Query,
  views: Query,
  chain: Query,
): InsiderSignalsStore {
  return Object.freeze({
    levers: (netuid: number, query: InsiderLeversQuery) =>
      readLevers(state, views, chain, netuid, query),
    async inputs(netuid: number) {
      checkNetuid(netuid);
      const seen = await observedFamilies(state, [...REQUIRED, "weights"]);
      if (!REQUIRED.every((family) => seen.has(family))) return null;
      const dayRows = await state.query<DayRow>(DAYS_SQL, [netuid, netuid]);
      if (dayRows.length === 0) return null;
      const newest = dayRows[0]!;
      const head = Number(newest.block);

      // Every key is crossed once: a subnet's keys repeat across its days.
      const addresses = new Map<string, string>();
      const ss58 = (hex: string) => {
        let address = addresses.get(hex);
        if (address === undefined) {
          address = ss58FromKeyHex(hex) as string;
          addresses.set(hex, address);
        }
        return address;
      };

      const [holders, weightRows, registrantRows, [subnet]] = await Promise.all(
        [
          state.query<HolderRow>(HOLDERS_SQL, [
            dayRows.map((row) => row.block),
            netuid,
          ]),
          seen.has("weights")
            ? state.query<WeightRow>(WEIGHTS_SQL, [netuid])
            : Promise.resolve(null),
          state.query<RegistrantRow>(REGISTRANTS_SQL, [
            netuid,
            Math.max(0, head - INSIDER_REGISTRANT_WINDOW_BLOCKS),
          ]),
          state.query<{ block: string }>(SUBNET_SQL, [netuid]),
        ],
      );

      // Whether each registration paid in the window was paid on arrival.
      const incentiveAt = new Map(
        dayRows.map((row) => [row.block, row.incentive]),
      );
      const paid = new Map<string, HolderRow>();
      for (const row of holders)
        if (Number(incentiveAt.get(row.block)![row.uid]) > 0)
          paid.set(`${row.uid}:${row.registered}`, row);
      const slots = [...paid.values()];
      const arrivals = new Map<string, boolean | null>(
        (slots.length === 0
          ? []
          : await state.query<ArrivalRow>(ARRIVALS_SQL, [
              netuid,
              slots.map((row) => row.uid),
              slots.map((row) => row.registered),
              netuid,
            ])
        ).map((row) => [
          `${row.uid}:${row.block}`,
          row.paid ? true : Number(row.epochs) === 2 ? false : null,
        ]),
      );

      const byBlock = new Map<string, Map<number, HolderRow>>();
      for (const row of holders) {
        const uids = byBlock.get(row.block) ?? new Map<number, HolderRow>();
        uids.set(Number(row.uid), row);
        byBlock.set(row.block, uids);
      }
      const days: InsiderDay[] = dayRows.map((row) => {
        const uids = byBlock.get(row.block) ?? new Map<number, HolderRow>();
        return {
          day: row.day,
          block_number: Number(row.block),
          // A UID nobody held at the block (a pruned slot) carries no key, so
          // it is no one's share.
          neurons: row.stake.flatMap((stake, uid) => {
            const holder = uids.get(uid);
            return holder
              ? [
                  {
                    uid,
                    hotkey: ss58(holder.hotkey),
                    coldkey: ss58(holder.coldkey),
                    validator_permit: row.validator_permit[uid] === true,
                    stake: Number(stake),
                    dividends: Number(row.dividends[uid] ?? 0),
                    incentive: Number(row.incentive[uid] ?? 0),
                    paid_on_arrival:
                      arrivals.get(`${uid}:${holder.registered}`) ?? null,
                  },
                ]
              : [];
          }),
        };
      });

      const registrants = registrantRows.map((row) => ({
        uid: Number(row.uid),
        hotkey: ss58(row.hotkey),
        coldkey: ss58(row.coldkey),
        block_number: Number(row.block),
      }));

      // The funders of every current UID coldkey and recent registrant.
      const [coverage] = await chain.query<{
        floor: string | null;
        head: string | null;
      }>(COVERAGE_SQL, [NETWORK]);
      let funders: InsiderSignalsRead["funders"] = null;
      if (coverage && coverage.head !== null) {
        const coldkeys = [
          ...new Set([
            ...[...(byBlock.get(newest.block)?.values() ?? [])].map(
              (row) => row.coldkey,
            ),
            ...registrantRows.map((row) => row.coldkey),
          ]),
        ].slice(0, INSIDER_FUNDER_CAP);
        funders = await readFirstFunders(
          chain,
          coldkeys,
          Number(coverage.head),
        );
      }

      return {
        block_number: head,
        captured_ms: Number(newest.captured),
        registered_at_block: whole(subnet?.block),
        days,
        weights:
          weightRows === null
            ? null
            : weightRows.map((row) => ({
                uid: Number(row.uid),
                targets: row.targets.map(Number),
                weights: row.weights.map(Number),
              })),
        registrants,
        registrants_capped: registrantRows.length >= INSIDER_REGISTRANT_CAP,
        funders,
        funders_from: whole(coverage?.floor),
      };
    },
  });
}
