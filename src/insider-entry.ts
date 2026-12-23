// A prepared entry: the owner makes registering cheaper or easier, a group of
// accounts with one first funder registers within a day, and the group takes a
// share of the miner pay after that (signal D6).
//
// Each step is a chain fact and the order is theirs. None says the owner knew
// the group, or why the change was made: a lower price draws unrelated
// newcomers too, and they show as separate accounts with their own shares.
import type {
  InsiderEntryChange,
  InsiderNeuron,
  InsiderRegistrant,
  InsiderSignalsRead,
} from "./insider-signals-store.ts";
import { INSIDER_BLOCKS_PER_DAY } from "./insider-signals-store.ts";

/** Each owner call that prices or limits entry, and the parameter it sets. */
export const INSIDER_ENTRY_CALL_PARAMS: Readonly<Record<string, string>> = {
  sudo_set_min_burn: "min_burn",
  sudo_set_max_burn: "max_burn",
  sudo_set_burn_half_life: "burn_half_life",
  sudo_set_burn_increase_mult: "burn_increase_mult",
  sudo_set_network_registration_allowed: "registration_allowed",
};

/** A group is a burst from this many of its accounts registering. One account
 * taking several slots is not one: a wallet may run many miners. */
export const INSIDER_BURST_ACCOUNTS = 3;

/** Whether a change made registering cheaper or easier. Every parameter here
 * does so by falling, except the switch that allows registration at all. */
export function easesEntry(change: InsiderEntryChange): boolean {
  return change.param === "registration_allowed"
    ? change.after > change.before
    : change.after < change.before;
}

export interface PreparedEntry {
  /** Every eased change the whole burst followed within a day, oldest first. */
  changes: InsiderEntryChange[];
  /** The accounts of the group, and the slots they took in the burst. */
  accounts: string[];
  slots: number;
  first_block: number;
  last_block: number;
  /** The group's share of miner incentive in the epochs read after the
   * burst, and at the newest one. */
  share: number;
  /** The group's paid neurons at the newest epoch. */
  neurons: InsiderNeuron[];
}

type Burst = Omit<PreparedEntry, "neurons" | "changes"> & { group: string };

/**
 * The prepared entry whose group took the largest share of the pay after it,
 * or null when no eased entry was followed by a group's burst with an epoch
 * read since. `groupOf` names an account's group, null for one with no funder
 * to group it by.
 *
 * Changes and registrations are both anyone's to add to, and this runs on a
 * public read. So each registrant and each neuron is read once: a change is
 * then compared with the few groups that could be a burst at all, and a
 * group's pay on a day is a lookup.
 */
export function preparedEntry(
  read: InsiderSignalsRead,
  changes: readonly InsiderEntryChange[],
  groupOf: (coldkey: string) => string | null,
  paid: (neuron: InsiderNeuron) => number,
): PreparedEntry | null {
  const eased = changes.filter(easesEntry);
  if (eased.length === 0) return null;
  const registered = new Map<string, InsiderRegistrant[]>();
  for (const row of read.registrants) {
    const group = groupOf(row.coldkey);
    if (group === null) continue;
    const rows = registered.get(group);
    if (rows) rows.push(row);
    else registered.set(group, [row]);
  }
  const accountsOf = (rows: readonly InsiderRegistrant[]) => [
    ...new Set(rows.map((row) => row.coldkey)),
  ];
  const groups = [...registered].filter(
    ([, rows]) => accountsOf(rows).length >= INSIDER_BURST_ACCOUNTS,
  );
  if (groups.length === 0) return null;
  const days = read.days.map((day) => {
    const byGroup = new Map<string, number>();
    let whole = 0;
    for (const neuron of day.neurons) {
      const pay = paid(neuron);
      if (pay === 0) continue;
      whole += pay;
      const group = groupOf(neuron.coldkey);
      if (group !== null) byGroup.set(group, (byGroup.get(group) ?? 0) + pay);
    }
    return { block_number: day.block_number, byGroup, whole };
  });

  let best: Burst | null = null;
  for (const change of eased)
    for (const [group, all] of groups) {
      const rows = all.filter(
        (row) =>
          row.block_number > change.block_number &&
          row.block_number <= change.block_number + INSIDER_BLOCKS_PER_DAY,
      );
      if (rows.length < INSIDER_BURST_ACCOUNTS) continue;
      const accounts = accountsOf(rows);
      if (accounts.length < INSIDER_BURST_ACCOUNTS) continue;
      // The registrants arrive oldest first.
      const last = rows.at(-1)!.block_number;
      let part = 0;
      let whole = 0;
      for (const day of days) {
        if (day.block_number <= last) continue;
        part += day.byGroup.get(group) ?? 0;
        whole += day.whole;
      }
      if (!(whole > 0)) continue;
      const share = part / whole;
      // Of one share, the change more of the group's burst followed.
      if (
        best &&
        (best.share > share ||
          (best.share === share && best.slots >= rows.length))
      )
        continue;
      best = {
        group,
        accounts,
        slots: rows.length,
        first_block: rows[0]!.block_number,
        last_block: last,
        share,
      };
    }
  if (!best) return null;
  const { group, ...entry } = best;
  return {
    ...entry,
    changes: eased
      .filter(
        (change) =>
          change.block_number < entry.first_block &&
          change.block_number + INSIDER_BLOCKS_PER_DAY >= entry.last_block,
      )
      .sort(
        (a, b) =>
          a.block_number - b.block_number ||
          a.extrinsic_index - b.extrinsic_index,
      ),
    neurons: read.days[0]!.neurons.filter(
      (neuron) => paid(neuron) > 0 && groupOf(neuron.coldkey) === group,
    ),
  };
}
