// The metagraph's neurons, rendered from the state schema (ADR 0029 phase 2,
// migration 0070) in the row contract the neuron stores served from the
// D1-era documents: `NEURON_COLUMNS` (src/metagraph-neurons.ts), plus the
// netuid, the UTC day and each amount in rao.
//
// A subnet's metagraph is one row of per-UID arrays (element 1 is UID 0):
// `metagraph_current` as the newest pass observed it, `metagraph_history` one
// row per epoch plus, for a day with no epoch, that day's first pass
// (migration 0122: root runs none). The hotkey at a UID is the registration valid at the row's
// block; a UID with no registration (the chain holds the zero account there)
// is no neuron, as it was none to the producer that wrote the documents.
//
// Each field, as that producer defined it:
//
//   - active, validator_permit and is_immunity_period are 0 or 1; trust is
//     0 (dead under dynamic TAO);
//   - consensus, incentive, dividends, validator_trust and take are the
//     chain's u16 parts over 65535 (take is null for a hotkey that is no
//     delegate);
//   - rank is the 1-based position by incentive, descending, among the
//     subnet's neurons with incentive, ties by UID; null without incentive;
//   - emission_tao and stake_tao are the epoch's emission and the total stake,
//     in rao over 10^9, as exact decimal text;
//   - is_immunity_period is registered_at_block > 0 and the blocks since it
//     below the subnet's immunity_period at the row's block;
//   - axon is "ip:port" (the bare address when the port is 0), an address
//     at or below 2^32 written as IPv4, and null when none is served;
//   - block_number and captured_at are the observation's block and its time
//     in epoch ms: for a current row, the newer of the row's own pass and the
//     family's newest whole pass, because a row is rewritten only when a
//     value changed and holds as of every pass since.
//
// A day's row (`snapshot_date`) is the subnet's last epoch row of that UTC
// day, as the daily documents were the last capture of each day.
//
// A mechanism above 0 (#13162) is its subnet's current metagraph with the
// mechanism's own Incentive swapped in from `mechanism_current` (migration
// 0117), and rank derived from it, as the runtime's get_mechagraph swaps it;
// every other field is keyed by the subnet on chain and is the subnet's.

import { decodeSs58, encodeAccountId32 } from "../ss58.ts";
import { registerModuleStateReset } from "../module-state-registry.ts";
import { liveFrom } from "./history-served.ts";

/** The runtime's GLOBAL_MAX_SUBNET_COUNT: a mechanism's storage index is
 * netuid + mechid * this (pallets/subtensor/src/subnets/mechanism.rs). */
export const MECHANISM_STRIDE = 4096;
/** The runtime's MAX_MECHANISM_COUNT_PER_SUBNET. */
export const MECHANISM_LIMIT = 16;

export interface StateQuery {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** One neuron in the documents' row contract. */
export interface StateNeuron {
  netuid: number;
  snapshot_date: string;
  uid: number;
  hotkey: string;
  coldkey: string;
  active: number;
  validator_permit: number;
  rank: number | null;
  trust: number;
  validator_trust: number;
  consensus: number;
  incentive: number;
  dividends: number;
  emission_tao: string;
  stake_tao: string;
  registered_at_block: number | null;
  is_immunity_period: number;
  axon: string | null;
  block_number: number;
  captured_at: number;
  take: number | null;
  emission_rao: bigint;
  stake_rao: bigint;
}

/** The newest whole metagraph pass: its block and time (epoch ms), or null
 * before the producer's first. */
export async function metagraphObserved(
  state: StateQuery,
): Promise<{ block: number; ms: number } | null> {
  const [row] = await state.query<{ block: string; ms: string }>(
    "SELECT block_number::text AS block, " +
      "(extract(epoch FROM observed_at) * 1000)::bigint::text AS ms " +
      "FROM observations WHERE family = 'metagraph'",
  );
  return row ? { block: Number(row.block), ms: Number(row.ms) } : null;
}

/** An amount in rao as TAO, exact: trailing zeros of the fraction dropped,
 * no point for a whole amount. */
export function raoText(rao: bigint): string {
  const whole = rao / 1_000_000_000n;
  const fraction = (rao % 1_000_000_000n).toString().padStart(9, "0");
  const trimmed = fraction.replace(/0+$/, "");
  return trimmed ? `${whole}.${trimmed}` : whole.toString();
}

/** An SS58 hotkey as its stored key (hex), or null when the text is not one
 * in this network's format, which no stored key can match. */
export function keyHex(address: string): string | null {
  const decoded = decodeSs58(address);
  if (!decoded || encodeAccountId32(decoded.publicKey) !== address) return null;
  return Buffer.from(decoded.publicKey).toString("hex");
}

/** A netuid the state can hold, null for an integer it cannot (no rows),
 * and a refusal for a value that is no integer. */
export function netuidKey(netuid: number): number | null {
  if (!Number.isInteger(netuid))
    throw new TypeError("Invalid state neuron netuid");
  return netuid >= 0 && netuid <= 65535 ? netuid : null;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A UTC day as the instant it starts. */
function dayStart(day: string): string {
  if (!DAY.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`)))
    throw new TypeError("Invalid state neuron day");
  return `${day}T00:00:00Z`;
}

/** Which current neurons a read selects. `hotkeys` are stored keys (hex),
 * matched against the current registrations. */
export interface CurrentSelection {
  /** A mechanism above 0 to read the subnet's neurons under; 0 or absent is
   * the subnet's own arrays (mechanism 0). */
  mechid?: number;
  netuid?: number;
  uid?: number;
  hotkeys?: readonly string[];
  excludeRoot?: boolean;
  validatorsOnly?: boolean;
}

/** Which subnets' days a daily read selects: one, or every subnet. */
export interface DailySelection {
  netuid?: number;
  validatorsOnly?: boolean;
}

/** Which days a daily read covers: from `fromDay` (inclusive) to
 * `beforeDay` (exclusive), and only `days` when named. */
export interface DayRange {
  fromDay?: string | null;
  beforeDay?: string | null;
  days?: readonly string[];
  /** The most days a read can need from one subnet (its page), walked
   * newest first, or oldest first when `oldest`; unbounded when absent. */
  cap?: number;
  oldest?: boolean;
}

export type NeuronOrder = "subnet" | "newest" | "oldest";

interface Statement {
  text: string;
  values: unknown[];
}

const ARRAYS = [
  "active",
  "validator_permit",
  "validator_trust",
  "consensus",
  "incentive",
  "dividends",
  "emission",
  "total_stake",
] as const;

/** A key's row of a range table, by `match` over its alias: the current one,
 * or the one that held at the row's block. A key's ranges never overlap, so
 * the newest one begun by the block is the only one that can hold it, and one
 * probe of the primary key finds it however long the key's history is. */
const joined = (
  join: "JOIN" | "LEFT JOIN",
  table: string,
  alias: string,
  match: string,
  current: boolean,
) =>
  current
    ? `${join} ${table} ${alias} ON ${match} AND ${alias}.valid_to IS NULL `
    : `${join} LATERAL (SELECT ${alias}.* FROM ${table} ${alias} WHERE ${match} ` +
      `AND ${alias}.valid_from <= m.as_of ORDER BY ${alias}.valid_from DESC LIMIT 1) ${alias} ` +
      `ON ${alias}.valid_to IS NULL OR ${alias}.valid_to > m.as_of `;

const AXON =
  "CASE WHEN a.ip IS NULL OR host(a.ip) IN ('0.0.0.0', '::') THEN NULL ELSE " +
  "CASE WHEN family(a.ip) = 6 AND a.ip <= '::255.255.255.255'::inet " +
  "THEN host('0.0.0.0'::inet + (a.ip - '::'::inet)) ELSE host(a.ip) END || " +
  "CASE WHEN a.port > 0 THEN ':' || a.port ELSE '' END END";

/** The joins every neuron row takes beside its registration: the axon its
 * hotkey serves, its delegate take and the subnet's immunity period. */
const extras = (current: boolean) =>
  joined(
    "LEFT JOIN",
    "axons",
    "a",
    "a.netuid = m.netuid AND a.hotkey = r.hotkey",
    current,
  ) +
  joined("LEFT JOIN", "delegate_takes", "t", "t.hotkey = r.hotkey", current) +
  joined(
    "LEFT JOIN",
    "subnet_hyperparams",
    "ip",
    "ip.netuid = m.netuid AND ip.param = " +
      "(SELECT id FROM hyperparams WHERE scope = 'hyperparameter' AND name = 'immunity_period')",
    current,
  );

/** The columns every mode selects, given how it reads one element. */
function columns(element: (name: string) => string, rank: string) {
  return (
    "m.netuid, r.uid, encode(r.hotkey, 'hex') AS hotkey, encode(r.coldkey, 'hex') AS coldkey, " +
    "r.registered_at_block::text AS registered_at_block, " +
    `${element("active")} AS active, ${element("validator_permit")} AS validator_permit, ` +
    `${element("validator_trust")} AS validator_trust, ${element("consensus")} AS consensus, ` +
    `${element("incentive")} AS incentive, ${element("dividends")} AS dividends, ` +
    `${element("emission")}::text AS emission, ${element("total_stake")}::text AS total_stake, ` +
    `(${rank})::integer AS rank, ${AXON} AS axon, t.take, ` +
    "(r.registered_at_block > 0 AND greatest(m.as_of - r.registered_at_block, 0) < " +
    "coalesce(ip.value, 0)) AS immune, m.as_of::text AS block_number, " +
    "(extract(epoch FROM m.as_of_time) * 1000)::bigint::text AS captured_at, " +
    "to_char(m.as_of_time AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS snapshot_date"
  );
}

/** Each subnet's last epoch row of each UTC day in the range, through the
 * (netuid, block_time) index, one subnet at a time. Named days probe each
 * day; otherwise a walk steps from day to day by one index probe each, so a
 * read with a page (`cap`) touches that many days of a subnet and no more,
 * whatever the window. */
function pickedDays(netuids: string, range: DayRange, values: unknown[]) {
  const named = range.days?.map(dayStart);
  const bounds = [
    range.fromDay != null
      ? dayStart(range.fromDay)
      : named?.length
        ? named.reduce((a, b) => (a < b ? a : b))
        : "-infinity",
    range.beforeDay != null ? dayStart(range.beforeDay) : "infinity",
  ];
  // The newest epoch row of one UTC day inside the bounds.
  const lastOf = (day: string) =>
    "(SELECT e.block_number FROM metagraph_history e WHERE e.netuid = n.netuid " +
    `AND e.block_time >= greatest(${day}, ?::timestamptz) ` +
    `AND e.block_time < least(${day} + interval '1 day', ?::timestamptz) ` +
    "ORDER BY e.block_time DESC LIMIT 1)";
  if (named) {
    values.push(...bounds, range.days);
    return (
      "picked AS (SELECT n.netuid, d.block_number FROM (" +
      `${netuids}) n CROSS JOIN LATERAL (SELECT ${lastOf("w.day")} AS block_number ` +
      "FROM unnest(?::date[]) AS u(day) CROSS JOIN LATERAL " +
      "(SELECT (u.day::timestamp AT TIME ZONE 'UTC') AS day) w) d " +
      "WHERE d.block_number IS NOT NULL)"
    );
  }
  // One probe finds the next day holding an epoch row in the walk's
  // direction; the walk stops at the cap.
  const step = (after: string) =>
    range.oldest
      ? "date_trunc('day', (SELECT e.block_time FROM metagraph_history e WHERE e.netuid = n.netuid " +
        `AND e.block_time >= greatest(${after}, ?::timestamptz) AND e.block_time < ?::timestamptz ` +
        "ORDER BY e.block_time LIMIT 1), 'UTC')"
      : "date_trunc('day', (SELECT e.block_time FROM metagraph_history e WHERE e.netuid = n.netuid " +
        `AND e.block_time >= ?::timestamptz AND e.block_time < least(${after}, ?::timestamptz) ` +
        "ORDER BY e.block_time DESC LIMIT 1), 'UTC')";
  const cap = range.cap ?? 2_147_483_647;
  values.push(...bounds, ...bounds, cap, ...bounds);
  const first = range.oldest
    ? "'-infinity'::timestamptz"
    : "'infinity'::timestamptz";
  const next = range.oldest ? "w.day + interval '1 day'" : "w.day";
  return (
    "picked AS (SELECT n.netuid, d.block_number FROM (" +
    `${netuids}) n CROSS JOIN LATERAL (WITH RECURSIVE w(day, k) AS (` +
    `SELECT ${step(first)}, 1 UNION ALL SELECT ${step(next)}, w.k + 1 FROM w ` +
    "WHERE w.day IS NOT NULL AND w.k < ?) " +
    `SELECT ${lastOf("w.day")} AS block_number FROM w WHERE w.day IS NOT NULL) d)`
  );
}

/** The subnets a read covers, as one `netuid` column: one subnet, the
 * subnets a current hotkey holds a UID on, or every netuid up to the
 * table's largest, each then read through its own index range. */
function selectedNetuids(
  selection: CurrentSelection,
  table: string,
  values: unknown[],
) {
  if (selection.netuid !== undefined) {
    values.push(selection.netuid);
    return "SELECT ?::integer AS netuid";
  }
  if (selection.hotkeys) {
    values.push(selection.hotkeys);
    return (
      "SELECT DISTINCT netuid FROM neuron_registrations WHERE valid_to IS NULL AND hotkey IN " +
      "(SELECT decode(h, 'hex') FROM unnest(?::text[]) h)"
    );
  }
  return (
    `SELECT generate_series(${selection.excludeRoot ? 1 : 0}, ` +
    `coalesce((SELECT max(netuid) FROM ${table}), -1)) AS netuid`
  );
}

/** Whole subnets' neurons, every UID unnested once: the current metagraph,
 * or each selected day's. Rank needs the whole subnet, so the UID, hotkey and
 * permit filters apply after it. */
function wholeSubnets(
  selection: CurrentSelection,
  range: DayRange | null,
): Statement {
  const values: unknown[] = [];
  const current = range === null;
  // A mechanism's own Incentive replaces the subnet's, element for element; a
  // subnet without the mechanism has no row to join, so no neurons under it.
  const mechanism = current && (selection.mechid ?? 0) > 0;
  if (mechanism) values.push(selection.mechid);
  const netuids = selectedNetuids(
    selection,
    current ? "metagraph_current" : "metagraph_history",
    values,
  );
  const source = current
    ? "WITH m AS (SELECT c.*, " +
      (mechanism ? "k.incentive AS mechanism_incentive, " : "") +
      "greatest(c.block_number, o.block_number) AS as_of, " +
      "CASE WHEN o.block_number >= c.block_number THEN o.observed_at ELSE c.block_time END AS as_of_time " +
      "FROM metagraph_current c " +
      (mechanism
        ? "JOIN mechanism_current k ON k.netuid = c.netuid AND k.mechid = ? "
        : "") +
      `CROSS JOIN observations o WHERE o.family = 'metagraph' AND c.netuid IN (${netuids}))`
    : `WITH ${pickedDays(netuids, range, values)}, m AS (SELECT e.*, e.block_number AS as_of, ` +
      "e.block_time AS as_of_time FROM picked p JOIN metagraph_history e USING (netuid, block_number))";
  const rank =
    "CASE WHEN u.incentive > 0 THEN row_number() OVER (PARTITION BY m.netuid, m.as_of, " +
    "u.incentive > 0 ORDER BY u.incentive DESC, u.i) END";
  // A mechanism's array keeps the chain's own length: a UID past its end
  // reads the ValueQuery default, 0.
  const element = (name: string) =>
    mechanism && name === "incentive"
      ? "coalesce(u.incentive, 0)"
      : `u.${name}`;
  const arrays = ARRAYS.map((name) =>
    mechanism && name === "incentive" ? "m.mechanism_incentive" : `m.${name}`,
  );
  let text =
    `${source} SELECT * FROM (SELECT ${columns(element, rank)} FROM m ` +
    `CROSS JOIN LATERAL unnest(${arrays.join(", ")}) ` +
    `WITH ORDINALITY AS u(${ARRAYS.join(", ")}, i) ` +
    joined(
      "JOIN",
      "neuron_registrations",
      "r",
      "r.netuid = m.netuid AND r.uid = u.i - 1",
      current,
    ) +
    `${extras(current)}) n WHERE TRUE`;
  if (selection.uid !== undefined) {
    text += " AND n.uid = ?";
    values.push(selection.uid);
  }
  if (selection.hotkeys) {
    text += " AND n.hotkey = ANY(?::text[])";
    values.push(selection.hotkeys);
  }
  if (selection.validatorsOnly) text += " AND n.validator_permit";
  return { text, values };
}

/** One slot's days, or one hotkey's: each subnet's day rows read by
 * subscript at the UID the slot or hotkey held, rather than unnesting every
 * UID of every day. */
function slotDays(
  slot: { netuid: number; uid: number } | { hotkey: string; netuid?: number },
  range: DayRange,
  ranked: boolean,
): Statement {
  const values: unknown[] = [];
  let held: string;
  if ("uid" in slot) {
    held = "netuid = ? AND uid = ?";
    values.push(slot.netuid, slot.uid);
  } else {
    held = "hotkey = decode(?, 'hex')";
    values.push(slot.hotkey);
    if (slot.netuid !== undefined) {
      held += " AND netuid = ?";
      values.push(slot.netuid);
    }
  }
  const head =
    "WITH r AS MATERIALIZED (SELECT * FROM neuron_registrations " +
    `WHERE ${held}), ${pickedDays("SELECT DISTINCT netuid FROM r", range, values)}, ` +
    "m AS (SELECT e.*, e.block_number AS as_of, e.block_time AS as_of_time FROM picked p " +
    "JOIN metagraph_history e USING (netuid, block_number))";
  const element = (name: string) => `m.${name}[r.uid + 1]`;
  // Before this neuron: more incentive, or as much at a lower UID, among the
  // UIDs registered at the block.
  const rank = ranked
    ? `CASE WHEN ${element("incentive")} > 0 THEN 1 + (SELECT count(*) FROM unnest(m.incentive) ` +
      `WITH ORDINALITY x(v, i) WHERE (x.v > ${element("incentive")} OR (x.v = ${element("incentive")} ` +
      "AND x.i <= r.uid)) AND EXISTS (SELECT 1 FROM (SELECT o.valid_to FROM neuron_registrations o " +
      "WHERE o.netuid = m.netuid AND o.uid = x.i - 1 AND o.valid_from <= m.as_of " +
      "ORDER BY o.valid_from DESC LIMIT 1) o WHERE o.valid_to IS NULL OR o.valid_to > m.as_of)) END"
    : "NULL";
  return {
    text:
      `${head} SELECT ${columns(element, rank)} FROM m JOIN r ON r.netuid = m.netuid ` +
      "AND r.valid_from <= m.as_of AND (r.valid_to IS NULL OR r.valid_to > m.as_of) " +
      extras(false),
    values,
  };
}

interface Raw {
  netuid: number;
  uid: number;
  hotkey: string;
  coldkey: string;
  /** Null for a block whose runtime kept none. */
  registered_at_block: string | null;
  active: boolean;
  validator_permit: boolean;
  validator_trust: number;
  consensus: number;
  incentive: number;
  dividends: number;
  emission: string;
  total_stake: string;
  rank: number | null;
  axon: string | null;
  take: number | null;
  immune: boolean;
  block_number: string;
  captured_at: string;
  snapshot_date: string;
}

const ORDERS: Record<NeuronOrder, string> = {
  subnet: "netuid, uid",
  newest: "snapshot_date DESC, netuid, uid",
  oldest: "snapshot_date, netuid, uid",
};

/** Run a neuron statement and render its rows, each key encoded once. */
async function render(
  state: StateQuery,
  statement: Statement,
  order: NeuronOrder,
  limit: number | undefined,
): Promise<StateNeuron[]> {
  const values = [...statement.values];
  let text = `SELECT * FROM (${statement.text}) n ORDER BY ${ORDERS[order]}`;
  if (limit !== undefined) {
    text += " LIMIT ?";
    values.push(limit);
  }
  const keys = new Map<string, string>();
  const ss58 = (hex: string) => {
    let address = keys.get(hex);
    if (address === undefined) {
      address = encodeAccountId32(Buffer.from(hex, "hex")) as string;
      keys.set(hex, address);
    }
    return address;
  };
  return (await state.query<Raw>(text, values)).map((row) => {
    const emission = BigInt(row.emission);
    const stake = BigInt(row.total_stake);
    return {
      netuid: row.netuid,
      snapshot_date: row.snapshot_date,
      uid: row.uid,
      hotkey: ss58(row.hotkey),
      coldkey: ss58(row.coldkey),
      active: Number(row.active),
      validator_permit: Number(row.validator_permit),
      rank: row.rank,
      trust: 0,
      validator_trust: row.validator_trust / 65535,
      consensus: row.consensus / 65535,
      incentive: row.incentive / 65535,
      dividends: row.dividends / 65535,
      emission_tao: raoText(emission),
      stake_tao: raoText(stake),
      registered_at_block:
        row.registered_at_block === null
          ? null
          : Number(row.registered_at_block),
      is_immunity_period: Number(row.immune),
      axon: row.axon,
      block_number: Number(row.block_number),
      captured_at: Number(row.captured_at),
      take: row.take === null ? null : row.take / 65535,
      emission_rao: emission,
      stake_rao: stake,
    };
  });
}

// The whole network's current neurons, read once per write (#13579).
//
// Every network-wide route (/chain/concentration, /chain/performance,
// /chain/idle-stake, /chain/yield, /validators/economics, /accounts) read the
// same ~30,000 neurons: every per-UID array of every subnet unnested and
// joined, then each key SS58-encoded, per request, 2.8-4 s apiece. What they
// read changes only when a pass of the families it joins lands a chunk -- the
// metagraph (its arrays, registrations and axons), delegate takes and subnet
// hyperparameters -- and every landed chunk appends to its family's walk in
// the chunk's own transaction. So the read is kept, one per binding, under
// those walks' blocks and chunk counts: any write moves the stamp and the next
// request reads again; concurrent requests under one stamp share one read.
// The age bound caps what a write outside the state-sync writer could leave
// stale.
const CURRENT_FAMILIES = ["metagraph", "subnet_hyperparams", "takes"];
export const CURRENT_NEURONS_MAX_AGE_MS = 5 * 60_000;

interface CurrentRead {
  stamp: string;
  at: number;
  neurons: Promise<readonly StateNeuron[]>;
}
let currentReads = new WeakMap<StateQuery, CurrentRead>();
registerModuleStateReset("src/db/state-neurons.ts", () => {
  currentReads = new WeakMap();
});

/** Every chunk the joined families have landed, as one text. */
async function currentStamp(state: StateQuery): Promise<string> {
  const [row] = await state.query<{ stamp: string | null }>(
    "SELECT string_agg(family || ':' || block_number || ':' || cardinality(received), ',' " +
      "ORDER BY family) AS stamp FROM walks WHERE family = ANY(?::text[])",
    [CURRENT_FAMILIES],
  );
  return row?.stamp ?? "";
}

/** The whole current metagraph, shared while no joined family writes. Each
 * neuron is frozen: readers project or filter, and one that wrote would
 * change every later request's answer. */
async function networkNeurons(
  state: StateQuery,
): Promise<readonly StateNeuron[]> {
  const stamp = await currentStamp(state);
  const now = Date.now();
  const held = currentReads.get(state);
  if (
    held &&
    held.stamp === stamp &&
    now - held.at < CURRENT_NEURONS_MAX_AGE_MS
  )
    return held.neurons;
  const read: CurrentRead = {
    stamp,
    at: now,
    neurons: render(state, wholeSubnets({}, null), "subnet", undefined).then(
      (neurons) => neurons.map((neuron) => Object.freeze(neuron)),
    ),
  };
  currentReads.set(state, read);
  // A failed read is read again by the next request, not pinned.
  read.neurons.catch(() => {
    if (currentReads.get(state) === read) currentReads.delete(state);
  });
  return read.neurons;
}

/** The current metagraph's neurons, by subnet and UID. A network-wide
 * selection answers from the shared read; its root and permit filters apply
 * after rank, as the statement's do. Always a new array. */
export async function currentNeurons(
  state: StateQuery,
  selection: CurrentSelection = {},
): Promise<StateNeuron[]> {
  if (
    selection.netuid !== undefined ||
    selection.uid !== undefined ||
    selection.hotkeys ||
    (selection.mechid ?? 0) > 0
  )
    return render(state, wholeSubnets(selection, null), "subnet", undefined);
  return (await networkNeurons(state)).filter(
    (neuron) =>
      !(selection.excludeRoot && neuron.netuid === 0) &&
      !(selection.validatorsOnly && neuron.validator_permit !== 1),
  );
}

/** One UID's row of a mechanism's Weights or Bonds: the target UIDs and the
 * chain's u16 values, in the order the chain stores them. */
export interface MechanismVector {
  targets: number[];
  values: number[];
}

/** Keep the weights_current index and decline while its rows are changing.
 * The walk and the last observation advance together on the final chunk. */
export const COMPLETED_WEIGHTS =
  "o.family = 'weights' AND NOT EXISTS (SELECT 1 FROM walks x " +
  "WHERE x.family = o.family AND x.block_number > o.block_number)";

/** A mechanism's current Weights and its newest epoch's Bonds, by UID. Both
 * are keyed on chain by the mechanism's storage index, netuid + mechid *
 * 4096 (state.weights and state.bond_epochs, migration 0073), mechanism 0's
 * being the netuid. A family the producer has not observed is null, never
 * "no UID set weights"; an observed family a UID is absent from is an empty
 * vector, as the chain's ValueQuery default reads. A UID reads its own
 * vectors alone: one weights row and its own bond triplets. */
export async function mechanismVectors(
  state: StateQuery,
  netuid: number,
  mechid: number,
  uid?: number,
): Promise<{
  weights: Map<number, MechanismVector> | null;
  bonds: Map<number, MechanismVector> | null;
}> {
  if (
    !Number.isInteger(netuid) ||
    !Number.isInteger(mechid) ||
    netuid < 0 ||
    netuid >= MECHANISM_STRIDE ||
    mechid < 0 ||
    mechid >= MECHANISM_LIMIT
  )
    throw new TypeError("Invalid native mechanism identity");
  const index = netuid + mechid * MECHANISM_STRIDE;
  const rows = await state.query<
    | { uid: number; targets: number[]; weights: number[] }
    | { uid: null; targets: null; weights: null }
  >(
    "SELECT w.uid, w.targets, w.weights FROM observations o " +
      "LEFT JOIN weights w ON w.netuid_index = ? AND w.valid_to IS NULL " +
      "AND (?::integer IS NULL OR w.uid = ?) " +
      `WHERE ${COMPLETED_WEIGHTS} ORDER BY w.uid`,
    [index, uid ?? null, uid ?? null],
  );
  // A null UID means a measured empty vector. No rows means no observation.
  const weights = new Map<number, MechanismVector>();
  for (const row of rows)
    if (row.uid !== null)
      weights.set(Number(row.uid), {
        targets: row.targets.map(Number),
        values: row.weights.map(Number),
      });
  const [observed] = await state.query<{ block: string }>(
    "SELECT block_number::text AS block FROM observations WHERE family = 'bonds'",
  );
  let bonds: Map<number, MechanismVector> | null = null;
  if (observed) {
    const byUid = new Map<number, MechanismVector>();
    // The newest epoch's sparse (uid, target, bond) triplets, in UID order.
    for (const row of await state.query<{
      uid: number;
      target: number;
      bond: number;
    }>(
      "SELECT t.uid, t.target, t.bond FROM (SELECT uids, targets, bonds " +
        "FROM bond_epochs WHERE netuid_index = ? AND block_number <= ? " +
        // One from before live capture is a mechanism that no longer runs.
        `AND block_number >= ${liveFrom("bonds")} ` +
        "ORDER BY block_number DESC LIMIT 1) e " +
        "CROSS JOIN LATERAL unnest(e.uids, e.targets, e.bonds) WITH ORDINALITY " +
        "AS t(uid, target, bond, i) WHERE (?::integer IS NULL OR t.uid = ?) ORDER BY t.i",
      [index, observed.block, uid ?? null, uid ?? null],
    )) {
      let vector = byUid.get(Number(row.uid));
      if (!vector)
        byUid.set(Number(row.uid), (vector = { targets: [], values: [] }));
      vector.targets.push(Number(row.target));
      vector.values.push(Number(row.bond));
    }
    bonds = byUid;
  }
  return { weights: rows.length ? weights : null, bonds };
}

/** Each selected day's neurons, newest or oldest day first, then by subnet
 * and UID. */
export function dailyNeurons(
  state: StateQuery,
  selection: DailySelection,
  range: DayRange,
  order: "newest" | "oldest" = "newest",
  limit?: number,
): Promise<StateNeuron[]> {
  // A page of rows needs at most as many days of each subnet.
  return render(
    state,
    wholeSubnets(selection, {
      ...range,
      cap: limit,
      oldest: order === "oldest",
    }),
    order,
    limit,
  );
}

/** One UID's days on one subnet, whichever neuron held it, newest first. */
export function slotHistory(
  state: StateQuery,
  netuid: number,
  uid: number,
  range: DayRange,
  limit: number,
): Promise<StateNeuron[]> {
  return render(
    state,
    slotDays({ netuid, uid }, { ...range, cap: limit }, true),
    "newest",
    limit,
  );
}

/** One hotkey's days on every subnet it held a UID on (or one), newest first,
 * then by subnet. Rank is not read. */
export function hotkeyHistory(
  state: StateQuery,
  hotkey: string,
  range: DayRange,
  netuid?: number,
  limit?: number,
): Promise<StateNeuron[]> {
  return render(
    state,
    slotDays({ hotkey, netuid }, { cap: limit, ...range }, false),
    "newest",
    limit,
  );
}

/** Per subnet and day, the counts and sums the daily rollups serve. */
export interface NeuronTotals {
  netuid: number;
  snapshot_date: string;
  neuron_count: number;
  validator_count: number;
  stake_rao: bigint;
  emission_rao: bigint;
  max_stake_rao: bigint;
}

async function totals(
  state: StateQuery,
  statement: Statement,
  tail: string,
  values: unknown[] = [],
): Promise<NeuronTotals[]> {
  const rows = await state.query<{
    netuid: number;
    snapshot_date: string;
    neuron_count: string;
    validator_count: string;
    stake: string;
    emission: string;
    max_stake: string;
  }>(
    "SELECT netuid, snapshot_date, count(*)::text AS neuron_count, " +
      "count(*) FILTER (WHERE validator_permit)::text AS validator_count, " +
      "sum(total_stake::numeric)::text AS stake, sum(emission::numeric)::text AS emission, " +
      `max(total_stake::numeric)::text AS max_stake FROM (${statement.text}) n ` +
      `GROUP BY netuid, snapshot_date ${tail}`,
    [...statement.values, ...values],
  );
  return rows.map((row) => ({
    netuid: row.netuid,
    snapshot_date: row.snapshot_date,
    neuron_count: Number(row.neuron_count),
    validator_count: Number(row.validator_count),
    stake_rao: BigInt(row.stake),
    emission_rao: BigInt(row.emission),
    max_stake_rao: BigInt(row.max_stake),
  }));
}

/** The current metagraph's totals per subnet. */
export function currentTotals(state: StateQuery): Promise<NeuronTotals[]> {
  return totals(state, wholeSubnets({}, null), "ORDER BY netuid");
}

/** Each selected day's totals per subnet: newest day first and at most
 * `limit` days for one subnet, else by subnet then day. */
export function dailyTotals(
  state: StateQuery,
  selection: DailySelection,
  range: DayRange,
  limit?: number,
): Promise<NeuronTotals[]> {
  return limit === undefined
    ? totals(
        state,
        wholeSubnets(selection, range),
        "ORDER BY netuid, snapshot_date",
      )
    : totals(
        state,
        wholeSubnets(selection, range),
        "ORDER BY snapshot_date DESC LIMIT ?",
        [limit],
      );
}

/** The newest and oldest UTC day the epoch rows hold, the oldest at or after
 * `from`, for one subnet or all. */
export async function epochDays(
  state: StateQuery,
  netuid: number | undefined,
  from: string | null,
): Promise<{ newest: string | null; oldest: string | null }> {
  const values: unknown[] = [];
  const netuids = selectedNetuids(
    netuid === undefined ? {} : { netuid },
    "metagraph_history",
    values,
  );
  values.push(from === null ? "-infinity" : dayStart(from));
  const [row] = await state.query<{
    newest: string | null;
    oldest: string | null;
  }>(
    "SELECT to_char(max(x.newest) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS newest, " +
      "to_char(min(x.oldest) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS oldest " +
      `FROM (${netuids}) n CROSS JOIN LATERAL (SELECT ` +
      "(SELECT max(block_time) FROM metagraph_history e WHERE e.netuid = n.netuid) AS newest, " +
      "(SELECT min(block_time) FROM metagraph_history e WHERE e.netuid = n.netuid " +
      "AND e.block_time >= ?::timestamptz) AS oldest) x",
    values,
  );
  return { newest: row?.newest ?? null, oldest: row?.oldest ?? null };
}

/** The start of the newest UTC day any subnet of `n` holds an epoch on before
 * an instant. */
const NEWEST_DAY = (before: string) =>
  "date_trunc('day', (SELECT max(x.newest) FROM n CROSS JOIN LATERAL (" +
  "SELECT max(e.block_time) AS newest FROM metagraph_history e " +
  `WHERE e.netuid = n.netuid AND e.block_time < ${before}) x), 'UTC')`;

/** The UTC days the epoch rows hold before `beforeDay`, newest first,
 * skipping `skip`. Each step finds the newest epoch before the last day found,
 * one index probe a subnet, so the walk reads the days it answers and passes
 * and never the whole history. */
export async function epochDaysBefore(
  state: StateQuery,
  beforeDay: string,
  skip: readonly string[],
  limit: number,
): Promise<string[]> {
  const values: unknown[] = [];
  const netuids = selectedNetuids({}, "metagraph_history", values);
  const rows = await state.query<{ day: string }>(
    `WITH RECURSIVE n AS MATERIALIZED (${netuids}), w(day) AS (` +
      `SELECT ${NEWEST_DAY("?::timestamptz")} UNION ALL SELECT ${NEWEST_DAY("w.day")} FROM w WHERE w.day IS NOT NULL) ` +
      "SELECT d.day FROM (SELECT to_char(w.day AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day FROM w " +
      "WHERE w.day IS NOT NULL AND NOT (to_char(w.day AT TIME ZONE 'UTC', 'YYYY-MM-DD') = ANY(?::text[])) " +
      "LIMIT ?) d ORDER BY d.day DESC",
    [...values, dayStart(beforeDay), [...skip], limit],
  );
  return rows.map((row) => row.day);
}
