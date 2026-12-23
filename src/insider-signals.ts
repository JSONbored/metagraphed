// The insider-signals serving builder -- shared by the REST handler and the
// MCP tool, so the two surfaces cannot drift. Pure and exported for tests;
// the loader resolves the two stores (owner-links-store.ts and
// insider-signals-store.ts) and hands their reads in.
//
// WHAT A SIGNAL SAYS. Each signal is a measured share of something the chain
// pays or records -- validator stake, weight, dividends, miner incentive,
// registrations -- held by the owner-linked set: the owner account, the owner
// hotkeys, and every account the owner-links read lists one on-chain step
// from the owner account, with their hotkeys. Nothing here is a verdict about
// intent. An account outside the set is unresolved, not cleared, so a share
// is a floor on what the owner's own keys and their one-step links hold.
//
// THE DECLINE IS NULL, NEVER ZERO. Before the producer has observed the
// families a read rests on, every signal would claim a measured zero, so the
// route serves an empty list with signal_count null instead. A single signal
// whose input is missing reads null with the reason in `missing`.
import { loadSubnetOwnerLinks } from "./owner-links.ts";
import type { OwnerLinksRead } from "./owner-links-store.ts";
import { FUNDING_HUB_RECIPIENTS } from "./chain-core-account-funding.ts";
import {
  INSIDER_BLOCKS_PER_DAY,
  INSIDER_EXIT_DAYS,
  INSIDER_LEVER_DAYS,
  INSIDER_LOCK_DAYS,
  dayBefore,
  selectedInsiderSignalsStore,
  type InsiderLeversRead,
  type InsiderNeuron,
  type InsiderSignalsRead,
  type InsiderSplit,
} from "./insider-signals-store.ts";
import { burnOwner, isBurnUid, type BurnOwner } from "./burn-uids.ts";
import {
  easesEntry,
  INSIDER_BURST_ACCOUNTS,
  preparedEntry,
} from "./insider-entry.ts";

type Row = Record<string, unknown>;

/** One account's part of a signal. */
export interface InsiderSignalEvidence {
  coldkey: string;
  hotkey: string | null;
  uid: number | null;
  /** The account's part of the signal's value: a share of the whole. */
  share: number;
}

/** One supporting measurement beside a signal's value. */
export interface InsiderSignalFigure {
  key: string;
  value: number | null;
  unit: "share" | "alpha" | "tao" | "count" | "block";
}

export interface InsiderSignal {
  /** The signal's id in the published method: C1, D2, ... */
  id: string;
  group: "control" | "self-dealing" | "exit" | "levers" | "ownership";
  label: string;
  /** A share in [0, 1], a lift (a ratio, capped) for D3, a count of
   * events, or TAO. Null when the input is missing, with the reason in
   * `missing`. */
  value: number | null;
  unit: "share" | "lift" | "count" | "tao";
  /** True for a signal the method shows but never scores. */
  display_only: boolean;
  /** The newest epoch's figure where the value is a window's; else null. */
  current: number | null;
  window_days: number | null;
  /** What the value divides by what. */
  basis: string;
  missing: string | null;
  /** The owner-linked accounts behind the value, the largest part first. */
  evidence: InsiderSignalEvidence[];
  /** Supporting measurements, each with its unit. */
  figures: InsiderSignalFigure[];
  /** The measured facts behind the value in one sentence, or null. */
  detail: string | null;
}

/** The most evidence rows one signal lists. */
const EVIDENCE_CAP = 20;
/** The eased entry changes D6 writes out; the rest are counted. */
const EASED_NAMED = 3;
/** D3's lift when owner-linked validators weight owner-linked UIDs and
 * nobody else does: a finite ceiling, never Infinity in JSON. */
export const INSIDER_LIFT_CAP = 10;
/** The registrant window D2 reads, in days. */
const REGISTRANT_DAYS = 90;

/** The owner-linked set: the owner's keys and its one-step links. */
interface LinkedSet {
  coldkeys: Set<string>;
  hotkeys: Set<string>;
  owner: BurnOwner | null;
}

function linkedSet(links: OwnerLinksRead): LinkedSet {
  const coldkeys = new Set([
    links.owner_coldkey,
    ...links.accounts.map((account) => account.coldkey),
  ]);
  const hotkeys = new Set([
    links.owner_hotkey,
    ...links.owner_hotkeys.map((key) => key.hotkey),
    ...links.accounts.flatMap((account) =>
      account.hotkeys.map((key) => key.hotkey),
    ),
  ]);
  return {
    coldkeys,
    hotkeys,
    owner: burnOwner(links.owner_hotkey, links.owner_coldkey),
  };
}

const isLinked = (set: LinkedSet, neuron: InsiderNeuron) =>
  set.coldkeys.has(neuron.coldkey) || set.hotkeys.has(neuron.hotkey);

/** A sum's share, or null over an empty whole. */
const ratio = (part: number, whole: number) =>
  whole > 0 ? Math.min(1, part / whole) : null;

/** Each linked neuron's part of `measure` over `neurons`, largest first. */
function evidenceOf(
  set: LinkedSet,
  neurons: InsiderNeuron[],
  measure: (neuron: InsiderNeuron) => number,
): InsiderSignalEvidence[] {
  const whole = neurons.reduce((sum, neuron) => sum + measure(neuron), 0);
  if (!(whole > 0)) return [];
  return neurons
    .filter((neuron) => isLinked(set, neuron) && measure(neuron) > 0)
    .map((neuron) => ({
      coldkey: neuron.coldkey,
      hotkey: neuron.hotkey,
      uid: neuron.uid,
      share: measure(neuron) / whole,
    }))
    .sort((a, b) => b.share - a.share || a.uid! - b.uid!)
    .slice(0, EVIDENCE_CAP);
}

/** A windowed share: the linked part of `measure` summed over every day,
 * over the whole summed over every day, and the newest day's alone. */
function windowShare(
  set: LinkedSet,
  read: InsiderSignalsRead,
  measure: (neuron: InsiderNeuron) => number,
) {
  let part = 0;
  let whole = 0;
  for (const day of read.days)
    for (const neuron of day.neurons) {
      whole += measure(neuron);
      if (isLinked(set, neuron)) part += measure(neuron);
    }
  const newest = read.days[0]?.neurons ?? [];
  const newestWhole = newest.reduce((sum, n) => sum + measure(n), 0);
  const newestPart = newest
    .filter((n) => isLinked(set, n))
    .reduce((sum, n) => sum + measure(n), 0);
  return {
    value: ratio(part, whole),
    current: ratio(newestPart, newestWhole),
    evidence: evidenceOf(set, newest, measure),
  };
}

/** The current weight setters holding a permit, with their newest-epoch
 * stake. */
function setters(read: InsiderSignalsRead) {
  const byUid = new Map(
    (read.days[0]?.neurons ?? []).map((neuron) => [neuron.uid, neuron]),
  );
  return (read.weights ?? []).flatMap((row) => {
    const neuron = byUid.get(row.uid);
    return neuron && neuron.validator_permit && row.targets.length > 0
      ? [{ neuron, row }]
      : [];
  });
}

type Defaulted =
  "current" | "missing" | "evidence" | "figures" | "display_only" | "detail";

function signal(
  fields: Omit<InsiderSignal, Defaulted> &
    Partial<Pick<InsiderSignal, Defaulted>>,
): InsiderSignal {
  return {
    display_only: false,
    current: null,
    missing: null,
    evidence: [],
    figures: [],
    detail: null,
    ...fields,
  };
}

/** What each signal's value divides by what. */
const BASIS = {
  C1: "Each day's last epoch: total stake of owner-linked UIDs holding a validator permit over total stake of every UID holding one, averaged over the days.",
  C2: "The current weights: stake of owner-linked permitted validators that set weights over stake of every permitted validator that sets them.",
  C3: "Each day's last epoch: dividends of owner-linked UIDs over dividends of every UID, summed over the days.",
  D1: "Each day's last epoch: incentive of owner-linked UIDs over incentive of every UID, burn UIDs excluded from both, summed over the days.",
  D2: "Distinct coldkeys registering a UID in the window that are owner-linked, or whose first TAO came from an owner-linked account, over every distinct registering account.",
  D3: `The current weights, burn UIDs excluded: the stake-weighted share of owner-linked validators' weight on owner-linked UIDs, over the same share for every other permitted validator. 0 when no owner-linked validator weights an owner-linked UID; ${INSIDER_LIFT_CAP} at most.`,
  E1: "The owner-linked coldkeys' alpha unstaked from the subnet over 7 days, less alpha they staked and less the emission their UIDs earned, over their alpha at the window's start (now plus that net); 0 when they unstaked no more than they were paid.",
  E2: "Lock events over 30 days: an owner-linked lock that began decaying, and owner-linked locked alpha shrinking by a tenth or more; each counts one.",
  E3: "TAO the owner-linked coldkeys sent accounts outside the set over 30 days; shown, never scored.",
  E5: "The owner's admin calls on the subnet in 90 days, made directly or through its proxy or multisig, that fall within a day's blocks of an owner-linked unstake; shown, never scored.",
  G4: "The owner's admin calls in 90 days, made directly or through its proxy or multisig, that set registration, burn, immunity, UID-limit or commit-reveal parameters within 7 days after an owner-linked account registered a UID.",
  G2: "The owner's cut of the emission split, plus the validator part times the owner-linked dividend share and the miner part times the owner-linked share of miner incentive, at the newest epoch.",
  G3: "Dividends kept by burn UIDs (owner-key UIDs holding a validator permit) over every UID's dividends, summed over the days; the burned fraction's mean, spread and toggles are figures.",
  O1: "Changes of the subnet's owner keys (SubnetOwner or SubnetOwnerHotkey), and coldkey-swap events naming the owner account, in 90 days.",
  D4: `The newest epoch: incentive of the largest group of miner coldkeys sharing a first funder (one paying fewer than ${FUNDING_HUB_RECIPIENTS} accounts in 30 days; otherwise each account alone) over every miner's incentive, burn UIDs excluded.`,
  D5: "Each day's last epoch: incentive of the UIDs whose current registration was first paid within the two epochs after it, over every miner's incentive, burn UIDs excluded, summed over the days. Shown, never scored: a subnet that pays for service pays a new miner at once, and one that judges a contest over days does not, and the chain does not say which a subnet is.",
  D6: `The owner's calls in 90 days that made registering cheaper or easier, each followed within a day's blocks by ${INSIDER_BURST_ACCOUNTS} or more accounts sharing a first funder (as in D4) registering UIDs: that group's miner incentive over every miner's, burn UIDs excluded, in the days' last epochs after its last registration there. The largest such share; 0 when no such group registered.`,
} as const;

const NO_WEIGHTS = "The weights family is not observed yet.";
const NO_FUNDERS = "The chain core's account events are not covered yet.";
const NO_RELATIONS = "The relation derivation does not cover the chain yet.";

/** A share as a percentage, one decimal at most. */
const percent = (share: number) => `${Math.round(share * 1000) / 10}%`;

/** Owner-callable admin calls that set who can enter the subnet and how
 * long a UID is protected. */
const ENTRY_CALLS = new Set([
  "sudo_set_network_registration_allowed",
  "sudo_set_network_pow_registration_allowed",
  "sudo_set_min_burn",
  "sudo_set_max_burn",
  "sudo_set_burn_half_life",
  "sudo_set_burn_increase_mult",
  "sudo_set_immunity_period",
  "sudo_set_max_allowed_uids",
  "sudo_set_owner_immune_neuron_limit",
  "sudo_set_commit_reveal_weights_enabled",
]);
/** A rao amount in whole alpha or TAO. */
const inUnits = (rao: number) => rao / 1e9;
/** The share of a split's parts one recipient holds. */
const part = (split: InsiderSplit, key: keyof InsiderSplit) => {
  const total =
    split.owner + split.validator + split.miner + split.burn + split.recycle;
  return total > 0 ? split[key] / total : null;
};

/** C1-C3: how much of the subnet's validation the owner-linked set holds. */
function controlSignals(
  set: LinkedSet,
  read: InsiderSignalsRead,
): InsiderSignal[] {
  const days = read.days.length;
  const permitted = (n: InsiderNeuron) => (n.validator_permit ? n.stake : 0);
  // C1 is the mean of each day's share, so a day of thin stake weighs the
  // same as any other.
  const daily = read.days.flatMap((day) => {
    const whole = day.neurons.reduce((sum, n) => sum + permitted(n), 0);
    const part = day.neurons
      .filter((n) => isLinked(set, n))
      .reduce((sum, n) => sum + permitted(n), 0);
    const share = ratio(part, whole);
    return share === null ? [] : [share];
  });
  const stake = windowShare(set, read, permitted);
  const c1 = signal({
    id: "C1",
    group: "control",
    label: "Owner-linked share of permitted validator stake",
    value:
      daily.length === 0
        ? null
        : daily.reduce((sum, share) => sum + share, 0) / daily.length,
    unit: "share",
    current: stake.current,
    window_days: days,
    basis: BASIS.C1,
    missing: daily.length === 0 ? "No permitted validator holds stake." : null,
    evidence: stake.evidence,
  });

  let c2: InsiderSignal;
  if (read.weights === null)
    c2 = signal({
      id: "C2",
      group: "control",
      label: "Owner-linked share of stake-weighted weights",
      value: null,
      unit: "share",
      window_days: null,
      basis: BASIS.C2,
      missing: NO_WEIGHTS,
    });
  else {
    const list = setters(read);
    const whole = list.reduce((sum, s) => sum + s.neuron.stake, 0);
    const part = list
      .filter((s) => isLinked(set, s.neuron))
      .reduce((sum, s) => sum + s.neuron.stake, 0);
    const value = ratio(part, whole);
    c2 = signal({
      id: "C2",
      group: "control",
      label: "Owner-linked share of stake-weighted weights",
      value,
      unit: "share",
      window_days: null,
      basis: BASIS.C2,
      missing: value === null ? "No permitted validator sets weights." : null,
      evidence: evidenceOf(
        set,
        list.map((s) => s.neuron),
        (n) => n.stake,
      ),
    });
  }

  const dividends = windowShare(set, read, (n) => n.dividends);
  const c3 = signal({
    id: "C3",
    group: "control",
    label: "Owner-linked share of validator dividends",
    value: dividends.value,
    unit: "share",
    current: dividends.current,
    window_days: days,
    basis: BASIS.C3,
    missing: dividends.value === null ? "No dividends were paid." : null,
    evidence: dividends.evidence,
  });
  return [c1, c2, c3];
}

/** D1-D6: how much of what the subnet pays its miners reaches the
 * owner-linked set or one group of accounts, and how it got there. */
function selfDealingSignals(
  set: LinkedSet,
  read: InsiderSignalsRead,
  levers: InsiderLeversRead,
): InsiderSignal[] {
  const days = read.days.length;
  const burn = (n: InsiderNeuron) => isBurnUid(n, set.owner);
  // The runtime withholds a burn UID's incentive, so it is no one's pay and
  // sits on neither side.
  const paid = (n: InsiderNeuron) => (burn(n) ? 0 : n.incentive);
  const incentive = windowShare(set, read, paid);
  const d1 = signal({
    id: "D1",
    group: "self-dealing",
    label: "Owner-linked share of miner incentive",
    value: incentive.value,
    unit: "share",
    current: incentive.current,
    window_days: days,
    basis: BASIS.D1,
    missing:
      incentive.value === null
        ? "No incentive was paid outside burn UIDs."
        : null,
    evidence: incentive.evidence,
  });

  const funders =
    read.funders === null
      ? null
      : new Map(read.funders.map((row) => [row.address, row]));

  // D2: who registered lately, and whether the owner-linked set funded them.
  const registrants = new Map<string, (typeof read.registrants)[number]>();
  for (const row of read.registrants)
    if (!registrants.has(row.coldkey)) registrants.set(row.coldkey, row);
  let d2: InsiderSignal;
  if (funders === null)
    d2 = signal({
      id: "D2",
      group: "self-dealing",
      label: "Owner-linked share of new registrants",
      value: null,
      unit: "share",
      window_days: REGISTRANT_DAYS,
      basis: BASIS.D2,
      missing: NO_FUNDERS,
    });
  else {
    const linked = [...registrants.values()].filter((row) => {
      const funder = funders.get(row.coldkey)?.funder ?? null;
      return (
        set.coldkeys.has(row.coldkey) ||
        (funder !== null && set.coldkeys.has(funder))
      );
    });
    const value = ratio(linked.length, registrants.size);
    d2 = signal({
      id: "D2",
      group: "self-dealing",
      label: "Owner-linked share of new registrants",
      value,
      unit: "share",
      window_days: REGISTRANT_DAYS,
      basis: BASIS.D2,
      missing:
        value === null ? "No account registered a UID in the window." : null,
      evidence: linked.slice(0, EVIDENCE_CAP).map((row) => ({
        coldkey: row.coldkey,
        hotkey: row.hotkey,
        uid: row.uid,
        share: 1 / registrants.size,
      })),
    });
  }

  // D3: whether owner-linked validators weight owner-linked UIDs more than
  // everyone else does. A weight is a claim on miner pay whichever UID it
  // names, so every owner-linked UID outside the burn set is a target.
  let d3: InsiderSignal;
  if (read.weights === null)
    d3 = signal({
      id: "D3",
      group: "self-dealing",
      label: "Self-weighting lift",
      value: null,
      unit: "lift",
      window_days: null,
      basis: BASIS.D3,
      missing: NO_WEIGHTS,
    });
  else {
    const newest = read.days[0]?.neurons ?? [];
    const byUid = new Map(newest.map((n) => [n.uid, n]));
    const linkedTargets = new Set(
      newest.filter((n) => isLinked(set, n) && !burn(n)).map((n) => n.uid),
    );
    const sides = { linked: [0, 0], others: [0, 0] };
    // Each owner-linked UID's part of the owner-linked validators' weight.
    const received = new Map<number, number>();
    for (const { neuron, row } of setters(read)) {
      let all = 0;
      let toLinked = 0;
      row.targets.forEach((target, i) => {
        const miner = byUid.get(target);
        // A weight on a burn UID is the owner's recycling, not pay.
        if (miner && burn(miner)) return;
        all += row.weights[i] ?? 0;
        if (linkedTargets.has(target)) toLinked += row.weights[i] ?? 0;
      });
      if (!(all > 0)) continue;
      const linkedSetter = isLinked(set, neuron);
      const side = linkedSetter ? sides.linked : sides.others;
      side[0] += neuron.stake * (toLinked / all);
      side[1] += neuron.stake;
      if (linkedSetter)
        row.targets.forEach((target, i) => {
          if (linkedTargets.has(target))
            received.set(
              target,
              (received.get(target) ?? 0) +
                (neuron.stake * (row.weights[i] ?? 0)) / all,
            );
        });
    }
    const linkedShare = ratio(sides.linked[0]!, sides.linked[1]!) ?? 0;
    const othersShare = ratio(sides.others[0]!, sides.others[1]!) ?? 0;
    const value =
      linkedTargets.size === 0 || linkedShare === 0
        ? 0
        : othersShare === 0
          ? INSIDER_LIFT_CAP
          : Math.min(INSIDER_LIFT_CAP, linkedShare / othersShare);
    d3 = signal({
      id: "D3",
      group: "self-dealing",
      label: "Self-weighting lift",
      value,
      unit: "lift",
      window_days: null,
      basis: BASIS.D3,
      evidence: newest
        .filter((n) => (received.get(n.uid) ?? 0) > 0)
        .map((n) => ({
          coldkey: n.coldkey,
          hotkey: n.hotkey,
          uid: n.uid,
          share: received.get(n.uid)! / sides.linked[1]!,
        }))
        .sort((a, b) => b.share - a.share || a.uid - b.uid)
        .slice(0, EVIDENCE_CAP),
    });
  }

  /** The account that first funded this one, or null where none groups it: a
   * hub's payment groups nobody. */
  const funderOf = (coldkey: string) => {
    const first = funders?.get(coldkey);
    return first?.funder != null &&
      (first.funder_recipients ?? 0) < FUNDING_HUB_RECIPIENTS
      ? first.funder
      : null;
  };

  // D4: the largest group of miners one funder paid first, by incentive.
  let d4: InsiderSignal;
  if (funders === null)
    d4 = signal({
      id: "D4",
      group: "self-dealing",
      label: "Largest operator cluster's share of miner incentive",
      value: null,
      unit: "share",
      window_days: null,
      basis: BASIS.D4,
      missing: NO_FUNDERS,
    });
  else {
    const miners = (read.days[0]?.neurons ?? []).filter((n) => paid(n) > 0);
    const whole = miners.reduce((sum, n) => sum + paid(n), 0);
    const clusters = new Map<string, InsiderNeuron[]>();
    for (const miner of miners) {
      const funder = funderOf(miner.coldkey);
      const key =
        funder === null ? `coldkey:${miner.coldkey}` : `funder:${funder}`;
      clusters.set(key, [...(clusters.get(key) ?? []), miner]);
    }
    const sum = (list: InsiderNeuron[]) =>
      list.reduce((total, n) => total + paid(n), 0);
    const largest = [...clusters.values()].sort(
      (a, b) => sum(b) - sum(a) || a[0]!.uid - b[0]!.uid,
    )[0];
    const value = largest ? ratio(sum(largest), whole) : null;
    const accounts = new Set(largest?.map((n) => n.coldkey)).size;
    const funder = largest ? funderOf(largest[0]!.coldkey) : null;
    d4 = signal({
      id: "D4",
      group: "self-dealing",
      label: "Largest operator cluster's share of miner incentive",
      value,
      unit: "share",
      window_days: null,
      basis: BASIS.D4,
      missing:
        value === null ? "No incentive was paid outside burn UIDs." : null,
      evidence: (largest ?? [])
        .map((n) => ({
          coldkey: n.coldkey,
          hotkey: n.hotkey,
          uid: n.uid,
          share: paid(n) / whole,
        }))
        .sort((a, b) => b.share - a.share || a.uid - b.uid)
        .slice(0, EVIDENCE_CAP),
      figures: [
        { key: "group_accounts", value: accounts, unit: "count" },
        { key: "paid_uids", value: miners.length, unit: "count" },
      ],
      detail:
        value === null
          ? null
          : accounts === 1
            ? `At block ${read.block_number}, one account holds ${percent(value)} of miner incentive.`
            : `At block ${read.block_number}, ${accounts} accounts first funded by ${funder} hold ${percent(value)} of miner incentive.`,
    });
  }
  return [
    d1,
    d2,
    d3,
    d4,
    arrivalSignal(read, paid),
    preparedEntrySignal(read, levers, funders === null, funderOf, paid),
  ];
}

/** D5: how much of the pay went to UIDs paid as soon as they registered. */
function arrivalSignal(
  read: InsiderSignalsRead,
  paid: (neuron: InsiderNeuron) => number,
): InsiderSignal {
  let whole = 0;
  let arrived = 0;
  let unknown = 0;
  for (const day of read.days)
    for (const neuron of day.neurons) {
      whole += paid(neuron);
      if (neuron.paid_on_arrival === true) arrived += paid(neuron);
      else if (neuron.paid_on_arrival !== false) unknown += paid(neuron);
    }
  const newest = (read.days[0]?.neurons ?? []).filter((n) => paid(n) > 0);
  const newestWhole = newest.reduce((sum, n) => sum + paid(n), 0);
  const onArrival = newest.filter((n) => n.paid_on_arrival === true);
  const value = unknown < whole ? ratio(arrived, whole) : null;
  return signal({
    id: "D5",
    group: "self-dealing",
    label: "Miner incentive paid to UIDs on arrival",
    value,
    unit: "share",
    display_only: true,
    current: ratio(
      onArrival.reduce((sum, n) => sum + paid(n), 0),
      newestWhole,
    ),
    window_days: read.days.length,
    basis: BASIS.D5,
    missing:
      value !== null
        ? null
        : whole > 0
          ? "The epochs after these UIDs registered are not held."
          : "No incentive was paid outside burn UIDs.",
    evidence: onArrival
      .map((n) => ({
        coldkey: n.coldkey,
        hotkey: n.hotkey,
        uid: n.uid,
        share: paid(n) / newestWhole,
      }))
      .sort((a, b) => b.share - a.share || a.uid - b.uid)
      .slice(0, EVIDENCE_CAP),
    // What the value leaves out: it is a floor where this is above 0.
    figures: [
      {
        key: "arrival_unknown_share",
        value: ratio(unknown, whole),
        unit: "share",
      },
      { key: "paid_uids", value: newest.length, unit: "count" },
    ],
  });
}

/** D6: an eased entry, one funded group registering within a day, and that
 * group's share of the pay since. */
function preparedEntrySignal(
  read: InsiderSignalsRead,
  levers: InsiderLeversRead,
  noFunders: boolean,
  funderOf: (coldkey: string) => string | null,
  paid: (neuron: InsiderNeuron) => number,
): InsiderSignal {
  const fields = {
    id: "D6",
    group: "self-dealing",
    label: "Pay to one group that registered after entry was eased",
    unit: "share",
    window_days: INSIDER_LEVER_DAYS,
    basis: BASIS.D6,
  } as const;
  const changes = levers.entry_changes;
  if (noFunders || changes === null)
    return signal({
      ...fields,
      value: null,
      missing: noFunders
        ? NO_FUNDERS
        : "The owner's calls or the subnet's hyperparameters are not observed yet.",
    });
  const eased = {
    key: "eased_entry_changes",
    value: changes.filter(easesEntry).length,
    unit: "count",
  } as const;
  const found = preparedEntry(read, changes, funderOf, paid);
  if (!found) return signal({ ...fields, value: 0, figures: [eased] });
  const newest = (read.days[0]?.neurons ?? []).reduce(
    (sum, n) => sum + paid(n),
    0,
  );
  const named = found.changes
    .slice(0, EASED_NAMED)
    .map(
      (change) =>
        `at block ${change.block_number} changed ${change.param} from ${change.before} to ${change.after}`,
    )
    .join(", ");
  const unnamed = found.changes.length - EASED_NAMED;
  return signal({
    ...fields,
    value: found.share,
    current: ratio(
      found.neurons.reduce((sum, n) => sum + paid(n), 0),
      newest,
    ),
    evidence: found.neurons
      .map((n) => ({
        coldkey: n.coldkey,
        hotkey: n.hotkey,
        uid: n.uid,
        share: paid(n) / newest,
      }))
      .sort((a, b) => b.share - a.share || a.uid - b.uid)
      .slice(0, EVIDENCE_CAP),
    figures: [
      eased,
      {
        key: "entry_change_block",
        value: found.changes[0]!.block_number,
        unit: "block",
      },
      {
        key: "first_registration_block",
        value: found.first_block,
        unit: "block",
      },
      {
        key: "last_registration_block",
        value: found.last_block,
        unit: "block",
      },
      { key: "group_accounts", value: found.accounts.length, unit: "count" },
      { key: "group_uids", value: found.slots, unit: "count" },
    ],
    detail: `The owner's calls ${named}${unnamed > 0 ? `, and ${unnamed} more eased entry too` : ""} (raw values). In blocks ${found.first_block} to ${found.last_block}, ${found.accounts.length} accounts first funded by ${funderOf(found.accounts[0]!)} registered ${found.slots} UIDs. Accounts with that first funder hold ${percent(found.share)} of the miner incentive read since.`,
  });
}

/** E1-E3 and E5: how the owner-linked set leaves the subnet. */
function exitSignals(
  set: LinkedSet,
  read: InsiderSignalsRead,
  levers: InsiderLeversRead,
): InsiderSignal[] {
  const newest = read.days[0];
  const linkedUids = new Set(
    (newest?.neurons ?? []).filter((n) => isLinked(set, n)).map((n) => n.uid),
  );
  const received = (key: "alpha_7d" | "alpha_30d") =>
    levers.emission
      .filter((row) => linkedUids.has(row.uid))
      .reduce((sum, row) => sum + row[key], 0);
  // The set's net alpha out over a window: unstaked less staked, or null when
  // the rollups do not hold the window whole or a day's amount was unstated.
  const netOut = (days: number) => {
    if (!newest) return null;
    const from = dayBefore(newest.day, days - 1);
    if (
      levers.stake_days === null ||
      levers.stake_days_from === null ||
      levers.stake_days_from > from
    )
      return null;
    let net = 0;
    let tao = 0;
    for (const row of levers.stake_days) {
      if (row.day < from) continue;
      if (row.alpha === null) return null;
      net += row.kind === "StakeRemoved" ? row.alpha : -row.alpha;
      if (row.kind === "StakeRemoved") tao += row.tao ?? 0;
    }
    return { net, tao };
  };
  const week = netOut(7);
  const month = netOut(30);
  const share = (out: { net: number } | null, paid: number) => {
    if (out === null || levers.holdings_alpha === null) return null;
    const start = levers.holdings_alpha + out.net - paid;
    if (!(start > 0)) return null;
    return Math.min(1, Math.max(0, out.net - paid) / start);
  };
  const value = share(week, received("alpha_7d"));
  const e1 = signal({
    id: "E1",
    group: "exit",
    label: "Owner-linked net alpha out",
    value,
    unit: "share",
    window_days: INSIDER_EXIT_DAYS,
    basis: BASIS.E1,
    missing:
      levers.holdings_alpha === null
        ? "The stake and hotkey-alpha families are not observed yet."
        : week === null
          ? "The account rollups do not hold the window whole yet."
          : value === null
            ? "The owner-linked set held no alpha on the subnet."
            : null,
    figures: [
      {
        key: "net_alpha_out_7d",
        value: week && inUnits(week.net),
        unit: "alpha",
      },
      {
        key: "net_alpha_out_30d",
        value: month && inUnits(month.net),
        unit: "alpha",
      },
      {
        key: "alpha_received_7d",
        value: inUnits(received("alpha_7d")),
        unit: "alpha",
      },
      {
        key: "alpha_received_30d",
        value: inUnits(received("alpha_30d")),
        unit: "alpha",
      },
      {
        key: "holdings_alpha",
        value:
          levers.holdings_alpha === null
            ? null
            : inUnits(levers.holdings_alpha),
        unit: "alpha",
      },
      { key: "tao_unstaked_7d", value: week && inUnits(week.tao), unit: "tao" },
      {
        key: "share_30d",
        value: share(month, received("alpha_30d")),
        unit: "share",
      },
    ],
  });

  // E2: lock events. No lock is no event: a set that never locked has
  // nothing to unwind.
  let e2: InsiderSignal;
  if (levers.locks === null || levers.decaying === null)
    e2 = signal({
      id: "E2",
      group: "exit",
      label: "Owner-linked lock events",
      value: null,
      unit: "count",
      window_days: INSIDER_LOCK_DAYS,
      basis: BASIS.E2,
      missing: "The stake-locks family is not observed yet.",
    });
  else {
    const now = levers.locks.reduce((sum, row) => sum + row.locked_now, 0);
    const before = levers.locks.reduce(
      (sum, row) => sum + row.locked_before,
      0,
    );
    const since = read.block_number - 30 * INSIDER_BLOCKS_PER_DAY;
    const decaying = levers.decaying.filter((row) => row.since_block >= since);
    const shrank = before > 0 && now < 0.9 * before;
    e2 = signal({
      id: "E2",
      group: "exit",
      label: "Owner-linked lock events",
      value: (decaying.length > 0 ? 1 : 0) + (shrank ? 1 : 0),
      unit: "count",
      window_days: INSIDER_LOCK_DAYS,
      basis: BASIS.E2,
      figures: [
        { key: "locked_alpha", value: inUnits(now), unit: "alpha" },
        { key: "locked_alpha_30d_ago", value: inUnits(before), unit: "alpha" },
        {
          key: "locked_share",
          value:
            levers.holdings_alpha && levers.holdings_alpha > 0
              ? Math.min(1, now / levers.holdings_alpha)
              : null,
          unit: "share",
        },
        {
          key: "decaying_coldkeys",
          value: levers.decaying.length,
          unit: "count",
        },
      ],
    });
  }

  // E3: TAO out of the set, shown only.
  const outflows = levers.outflows;
  const sum = (hub: boolean) =>
    (outflows ?? [])
      .filter((row) => row.hub === hub)
      .reduce((total, row) => total + (row.tao ?? 0), 0);
  const e3 = signal({
    id: "E3",
    group: "exit",
    label: "Owner-linked TAO sent outside the set",
    value: outflows === null ? null : inUnits(sum(true) + sum(false)),
    unit: "tao",
    display_only: true,
    window_days: INSIDER_LOCK_DAYS,
    basis: BASIS.E3,
    missing: outflows === null ? NO_FUNDERS : null,
    figures:
      outflows === null
        ? []
        : [
            { key: "to_hubs_tao", value: inUnits(sum(true)), unit: "tao" },
            { key: "to_others_tao", value: inUnits(sum(false)), unit: "tao" },
            {
              key: "recipients",
              value: outflows.length,
              unit: "count",
            },
          ],
  });

  // E5: admin calls near an unstake, shown only. E4 counted only the calls an
  // owner-linked account signed itself, so it missed an owner's proxy.
  let e5: InsiderSignal;
  if (levers.actions === null || levers.stake_days === null)
    e5 = signal({
      id: "E5",
      group: "exit",
      label: "Owner admin calls near an unstake",
      value: null,
      unit: "count",
      display_only: true,
      window_days: INSIDER_LEVER_DAYS,
      basis: BASIS.E5,
      missing:
        levers.actions === null
          ? NO_RELATIONS
          : "The account rollups do not answer yet.",
    });
  else {
    const unstakes = levers.stake_days.filter(
      (row) => row.kind === "StakeRemoved",
    );
    const near = levers.actions.filter((action) =>
      unstakes.some(
        (row) =>
          action.block_number >= row.first_block - INSIDER_BLOCKS_PER_DAY &&
          action.block_number <= row.last_block + INSIDER_BLOCKS_PER_DAY,
      ),
    );
    e5 = signal({
      id: "E5",
      group: "exit",
      label: "Owner admin calls near an unstake",
      value: near.length,
      unit: "count",
      display_only: true,
      window_days: INSIDER_LEVER_DAYS,
      basis: BASIS.E5,
      figures: [
        { key: "admin_calls", value: levers.actions.length, unit: "count" },
        { key: "unstake_days", value: unstakes.length, unit: "count" },
      ],
    });
  }
  return [e1, e2, e3, e5];
}

/** G2-G4 and O1: the levers the owner pulls, and who owns the subnet. */
function leverSignals(
  set: LinkedSet,
  read: InsiderSignalsRead,
  levers: InsiderLeversRead,
): InsiderSignal[] {
  // G4: entry changes soon after the set registered. G1 counted only the calls
  // an owner-linked account signed itself, so it missed an owner's proxy.
  let g4: InsiderSignal;
  if (levers.actions === null)
    g4 = signal({
      id: "G4",
      group: "levers",
      label: "Owner entry changes after own registrations",
      value: null,
      unit: "count",
      window_days: INSIDER_LEVER_DAYS,
      basis: BASIS.G4,
      missing: NO_RELATIONS,
    });
  else {
    const entry = levers.actions.filter((action) =>
      ENTRY_CALLS.has(action.call),
    );
    const own = read.registrants.filter((row) => set.coldkeys.has(row.coldkey));
    const flagged = entry.filter((action) =>
      own.some(
        (row) =>
          row.block_number <= action.block_number &&
          row.block_number >= action.block_number - 7 * INSIDER_BLOCKS_PER_DAY,
      ),
    );
    g4 = signal({
      id: "G4",
      group: "levers",
      label: "Owner entry changes after own registrations",
      value: flagged.length,
      unit: "count",
      window_days: INSIDER_LEVER_DAYS,
      basis: BASIS.G4,
      figures: [{ key: "entry_changes", value: entry.length, unit: "count" }],
    });
  }

  // G2: the owner's cut plus what the set takes of the rest.
  const split = levers.split;
  const newest = read.days[0]?.neurons ?? [];
  const sumOf = (list: InsiderNeuron[], key: "dividends" | "incentive") =>
    list.reduce((total, n) => total + n[key], 0);
  const linkedNow = newest.filter((n) => isLinked(set, n));
  const burn = (n: InsiderNeuron) => isBurnUid(n, set.owner);
  const dividendShare = ratio(
    sumOf(linkedNow, "dividends"),
    sumOf(newest, "dividends"),
  );
  // A burn UID's incentive is withheld, so it reaches nobody.
  const incentiveShare = ratio(
    sumOf(
      linkedNow.filter((n) => !burn(n)),
      "incentive",
    ),
    sumOf(newest, "incentive"),
  );
  const owner = split ? part(split, "owner") : null;
  const combined =
    split === null || owner === null
      ? null
      : Math.min(
          1,
          owner +
            (part(split, "validator") ?? 0) * (dividendShare ?? 0) +
            (part(split, "miner") ?? 0) * (incentiveShare ?? 0),
        );
  const g2 = signal({
    id: "G2",
    group: "levers",
    label: "Owner-linked share of the emission split",
    value: combined,
    unit: "share",
    window_days: null,
    basis: BASIS.G2,
    missing:
      combined === null ? "The emission split is not captured yet." : null,
    figures: [
      { key: "owner_cut_share", value: owner, unit: "share" },
      {
        key: "owner_cut_share_90d_ago",
        value: levers.split_before ? part(levers.split_before, "owner") : null,
        unit: "share",
      },
    ],
  });

  // G3: what burn UIDs keep, and how the burn moves.
  let keptPart = 0;
  let keptWhole = 0;
  for (const day of read.days)
    for (const n of day.neurons) {
      keptWhole += n.dividends;
      if (burn(n)) keptPart += n.dividends;
    }
  const fractions = levers.burned_fractions;
  const mean =
    fractions.length === 0
      ? null
      : fractions.reduce((total, f) => total + f, 0) / fractions.length;
  const spread =
    mean === null
      ? null
      : Math.sqrt(
          fractions.reduce((total, f) => total + (f - mean) ** 2, 0) /
            fractions.length,
        );
  const toggles = fractions.filter(
    (f, i) => i > 0 && Math.abs(f - fractions[i - 1]!) >= 0.5,
  ).length;
  const g3value = ratio(keptPart, keptWhole);
  const g3 = signal({
    id: "G3",
    group: "levers",
    label: "Dividends kept by burn UIDs",
    value: g3value,
    unit: "share",
    current: ratio(
      sumOf(newest.filter(burn), "dividends"),
      sumOf(newest, "dividends"),
    ),
    window_days: read.days.length,
    basis: BASIS.G3,
    missing: g3value === null ? "No dividends were paid." : null,
    figures: [
      { key: "burned_fraction_mean", value: mean, unit: "share" },
      { key: "burned_fraction_spread", value: spread, unit: "share" },
      { key: "burn_toggles", value: toggles, unit: "count" },
    ],
  });

  const o1 = signal({
    id: "O1",
    group: "ownership",
    label: "Ownership events",
    value: levers.owner_events === null ? null : levers.owner_events.length,
    unit: "count",
    window_days: INSIDER_LEVER_DAYS,
    basis: BASIS.O1,
    missing: levers.owner_events === null ? NO_RELATIONS : null,
  });
  return [g2, g3, g4, o1];
}

/** Every signal over the three reads, in the method's order. */
export function insiderSignals(
  links: OwnerLinksRead,
  read: InsiderSignalsRead,
  levers: InsiderLeversRead,
): InsiderSignal[] {
  const set = linkedSet(links);
  return [
    ...controlSignals(set, read),
    ...selfDealingSignals(set, read, levers),
    ...exitSignals(set, read, levers),
    ...leverSignals(set, read, levers),
  ];
}

/** The subnet's age in whole days at the newest epoch, or null. */
export function subnetAgeDays(read: InsiderSignalsRead): number | null {
  return read.registered_at_block === null
    ? null
    : Math.max(
        0,
        Math.floor(
          (read.block_number - read.registered_at_block) /
            INSIDER_BLOCKS_PER_DAY,
        ),
      );
}

/** What the reads behind this route do not reach. Stated in every response,
 * the decline included, so a low share is never read as a clearance. */
export const INSIDER_SIGNALS_CANNOT_SEE: readonly string[] = [
  "The owner-linked set is the owner's keys and the accounts one on-chain step from the owner account; an account linked only off chain, or two steps away, counts outside it, so every share is a floor.",
  "A first funder is the oldest transfer the chain core's spans hold for an account: an account funded before coverage.funders_from, or only through a hub, has no funder here.",
  "Weights and stake are read at the newest epoch; a change between epochs is not seen.",
  "Mechanisms other than mechanism 0 are not read.",
  "Emission is credited to a UID's holder at the newest epoch, and alpha moved to another subnet or transferred to another account is not counted as unstaked.",
  "Whether the owner turned off the owner cut's auto-lock, a lease, and a rival's lock conviction are not read.",
  "G4 counts calls and does not read their direction; D6 reads the direction of the burn and registration parameters alone.",
  "Whether a subnet pays for service or judges a contest is not on the chain, so D5 is shown and never scored.",
  "A shared first funder is one transfer on the chain. It does not say that one party controls the accounts, and D6's order of blocks does not say why the entry was changed or that its owner knew the accounts.",
];

export interface InsiderSignalsReads {
  links: OwnerLinksRead;
  inputs: InsiderSignalsRead;
  levers: InsiderLeversRead;
}

export function buildSubnetInsiderSignals(
  reads: InsiderSignalsReads | null,
  netuid: unknown,
): Row {
  const signals = reads
    ? insiderSignals(reads.links, reads.inputs, reads.levers)
    : [];
  const inputs = reads?.inputs ?? null;
  return {
    schema_version: 1,
    netuid,
    observed_block: inputs?.block_number ?? null,
    captured_at:
      inputs && inputs.captured_ms > 0
        ? new Date(inputs.captured_ms).toISOString()
        : null,
    owner_coldkey: reads?.links.owner_coldkey ?? null,
    linked_coldkey_count: reads ? reads.links.accounts.length + 1 : null,
    subnet_age_days: inputs ? subnetAgeDays(inputs) : null,
    signal_count: reads ? signals.length : null,
    signals,
    coverage: inputs
      ? {
          days: inputs.days.length,
          first_day: inputs.days.at(-1)?.day ?? null,
          last_day: inputs.days[0]?.day ?? null,
          weights_observed: inputs.weights !== null,
          registrants_capped: inputs.registrants_capped,
          funders_from: inputs.funders_from,
          stake_days_from: reads?.levers.stake_days_from ?? null,
          outflows_capped: reads?.levers.outflows_capped ?? false,
        }
      : null,
    cannot_see: [...INSIDER_SIGNALS_CANNOT_SEE],
  };
}

/**
 * The store reads, or null.
 *
 * Null for "no store bound", a failed read, or either read declining -- the
 * signals need both, and every case renders as the same schema-stable
 * decline.
 */
export async function loadSubnetInsiderSignals(
  env: unknown,
  netuid: number,
): Promise<InsiderSignalsReads | null> {
  const store = selectedInsiderSignalsStore(env);
  if (!store) return null;
  try {
    const [links, inputs] = await Promise.all([
      loadSubnetOwnerLinks(env, netuid),
      store.inputs(netuid),
    ]);
    if (!links || !inputs) return null;
    // The lever reads are asked about the set the owner-links read resolved,
    // and its UIDs at the newest epoch.
    const set = linkedSet(links);
    const levers = await store.levers(netuid, {
      owner_coldkey: links.owner_coldkey,
      coldkeys: [
        links.owner_coldkey,
        ...links.accounts.map((account) => account.coldkey),
      ],
      uids: (inputs.days[0]?.neurons ?? [])
        .filter((neuron) => isLinked(set, neuron))
        .map((neuron) => neuron.uid),
      block_number: inputs.block_number,
      day: inputs.days[0]!.day,
    });
    return { links, inputs, levers };
  } catch (error) {
    console.error("insider signals store read failed:", error);
    return null;
  }
}
