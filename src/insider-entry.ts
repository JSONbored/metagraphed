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
  change: InsiderEntryChange;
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

/**
 * The prepared entry whose group took the largest share of the pay after it,
 * or null when no eased entry was followed by a group's burst with an epoch
 * read since. `groupOf` names an account's group, null for one with no funder
 * to group it by.
 */
export function preparedEntry(
  read: InsiderSignalsRead,
  changes: readonly InsiderEntryChange[],
  groupOf: (coldkey: string) => string | null,
  paid: (neuron: InsiderNeuron) => number,
): PreparedEntry | null {
  let best: PreparedEntry | null = null;
  for (const change of changes.filter(easesEntry)) {
    const bursts = new Map<string, typeof read.registrants>();
    for (const row of read.registrants) {
      if (
        row.block_number <= change.block_number ||
        row.block_number > change.block_number + INSIDER_BLOCKS_PER_DAY
      )
        continue;
      const group = groupOf(row.coldkey);
      if (group !== null)
        bursts.set(group, [...(bursts.get(group) ?? []), row]);
    }
    for (const [group, rows] of bursts) {
      const accounts = [...new Set(rows.map((row) => row.coldkey))];
      if (accounts.length < INSIDER_BURST_ACCOUNTS) continue;
      const blocks = rows.map((row) => row.block_number);
      const last = Math.max(...blocks);
      const days = read.days.filter((day) => day.block_number > last);
      let part = 0;
      let whole = 0;
      for (const day of days)
        for (const neuron of day.neurons) {
          whole += paid(neuron);
          if (groupOf(neuron.coldkey) === group) part += paid(neuron);
        }
      if (!(whole > 0)) continue;
      const share = part / whole;
      if (best && best.share >= share) continue;
      best = {
        change,
        accounts,
        slots: rows.length,
        first_block: Math.min(...blocks),
        last_block: last,
        share,
        neurons: days[0]!.neurons.filter(
          (neuron) => paid(neuron) > 0 && groupOf(neuron.coldkey) === group,
        ),
      };
    }
  }
  return best;
}
