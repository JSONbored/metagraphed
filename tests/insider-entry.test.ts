// The prepared entry (src/insider-entry.ts) and pay on arrival, against the
// shape of the subnet that prompted them and against subnets that share one
// step of it but not the others. The two reads behind them run on a real
// engine.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, test } from "vitest";
import { SubnetInsiderScoreArtifactSchema } from "../schemas-src/routes/subnet-insider-score.ts";
import { SubnetInsiderSignalsArtifactSchema } from "../schemas-src/routes/subnet-insider-signals.ts";
import { FUNDING_HUB_RECIPIENTS } from "../src/chain-core-account-funding.ts";
import { createStateInsiderSignalsStore } from "../src/db/state-insider-signals.ts";
import { easesEntry, preparedEntry } from "../src/insider-entry.ts";
import { buildSubnetInsiderScore } from "../src/insider-score.ts";
import {
  INSIDER_BLOCKS_PER_DAY,
  type InsiderEntryChange,
  type InsiderLeversRead,
  type InsiderNeuron,
  type InsiderSignalsRead,
} from "../src/insider-signals-store.ts";
import {
  buildSubnetInsiderSignals,
  insiderSignals,
  type InsiderSignal,
} from "../src/insider-signals.ts";
import type { OwnerLinksRead } from "../src/owner-links-store.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { TEST_INSIDER_METHOD } from "./helpers/insider-score-method.ts";
import type { Row } from "./row-type.ts";

const key = (n: number) =>
  encodeAccountId32(
    Array<number>(30)
      .fill(0)
      .concat(n >> 8, n & 255),
  )!;
const OWNER = 1;
const OWNER_HOTKEY = 2;
const FUNDER = 3;

const links: OwnerLinksRead = {
  block_number: 9_728_633,
  captured_ms: 1_797_348_000_000,
  owner_coldkey: key(OWNER),
  owner_hotkey: key(OWNER_HOTKEY),
  owner_hotkeys: [{ hotkey: key(OWNER_HOTKEY), uids: [0] }],
  accounts: [],
  child_keys: [],
  coverage: {
    relations_from: 0,
    relations_through: 9_728_633,
    relations_derived: true,
    stake_transfers_derived: true,
    transfers_from: 0,
    transfers_through: 9_728_633,
    transfers_folded: true,
  },
  transfers_capped: false,
  stake_transfers_capped: false,
};

const miner = (
  uid: number,
  account: number,
  incentive: number,
  paid_on_arrival: boolean | null = false,
): InsiderNeuron => ({
  uid,
  hotkey: key(1000 + uid),
  coldkey: key(account),
  validator_permit: false,
  stake: 0,
  dividends: 0,
  incentive,
  paid_on_arrival,
});

const minBurn = (
  block_number: number,
  before = 500_000_000,
  after = 10_000_000,
): InsiderEntryChange => ({
  block_number,
  extrinsic_index: 22,
  param: "min_burn",
  before,
  after,
});

/** Nothing owner-linked anywhere: no control, no exits, no lever pulled. */
const levers = (entry_changes: InsiderEntryChange[] | null) =>
  ({
    holdings_alpha: 1,
    emission: [],
    stake_days: [],
    stake_days_from: "2023-03-21",
    locks: [],
    decaying: [],
    outflows: [],
    outflows_capped: false,
    actions: [],
    entry_changes,
    split: { owner: 18, validator: 41, miner: 41, burn: 0, recycle: 0 },
    split_before: null,
    burned_fractions: [],
    owner_events: [],
  }) satisfies InsiderLeversRead;

interface Entrant {
  account: number;
  uid: number;
  block: number;
}

function read(
  head: number,
  neurons: InsiderNeuron[],
  entrants: Entrant[],
  funderOf: (account: number) => number | null,
  over: Partial<InsiderSignalsRead> = {},
): InsiderSignalsRead {
  const accounts = new Map<string, number>();
  for (let account = 1; account < 400; account += 1)
    accounts.set(key(account), account);
  const known = new Set([
    ...neurons.map((neuron) => neuron.coldkey),
    ...entrants.map((entrant) => key(entrant.account)),
  ]);
  return {
    block_number: head,
    captured_ms: 1_797_348_000_000,
    registered_at_block: 7_000_000,
    days: [{ day: "2026-12-15", block_number: head, neurons }],
    weights: [{ uid: 0, targets: [1], weights: [1] }],
    registrants: entrants.map((entrant) => ({
      uid: entrant.uid,
      hotkey: key(1000 + entrant.uid),
      coldkey: key(entrant.account),
      block_number: entrant.block,
    })),
    registrants_capped: false,
    funders: [...known].map((address) => {
      const funder = funderOf(accounts.get(address)!);
      return {
        address,
        funder: funder === null ? null : key(funder),
        first_block: funder === null ? null : 1,
        funder_recipients: funder === null ? null : 10,
      };
    }),
    funders_from: 0,
    ...over,
  };
}

const signalOf = (
  id: string,
  inputs: InsiderSignalsRead,
  lever: InsiderLeversRead,
) =>
  insiderSignals(links, inputs, lever).find(
    (signal) => signal.id === id,
  ) as InsiderSignal;

// Subnet 114 at block 9,728,633, 15 December 2026: min_burn cut at 9,727,839,
// nine accounts paid by one account registering in the nine blocks from
// 9,728,252, and all of the miner incentive with them at the second epoch.
const NINE = Array.from({ length: 9 }, (_, i) => ({
  account: 100 + i,
  uid: 81 + i,
  block: 9_728_252 + i,
}));
const SHARES = [40, 25, 15, 10, 4, 3, 1, 1, 1];
const SN114 = read(
  9_728_633,
  NINE.map((entrant, i) =>
    miner(entrant.uid, entrant.account, SHARES[i]!, true),
  ),
  NINE,
  () => FUNDER,
);
const SN114_LEVERS = levers([
  { ...minBurn(9_727_954, 360, 50), param: "burn_half_life" },
  minBurn(9_727_839),
]);

describe("subnet 114's entry", () => {
  test("the eased entry, the burst and the group's whole pay are one signal", () => {
    const d6 = signalOf("D6", SN114, SN114_LEVERS);
    assert.equal(d6.value, 1);
    assert.equal(d6.current, 1);
    assert.equal(d6.evidence.length, 9);
    const figures = new Map(d6.figures.map((f) => [f.key, f.value]));
    assert.equal(figures.get("eased_entry_changes"), 2);
    assert.equal(figures.get("first_registration_block"), 9_728_252);
    assert.equal(figures.get("last_registration_block"), 9_728_260);
    assert.equal(figures.get("group_accounts"), 9);
    assert.match(d6.detail!, /9 accounts first funded by/);
    assert.match(d6.detail!, /hold 100% of the miner incentive read since/);
    const d5 = signalOf("D5", SN114, SN114_LEVERS);
    assert.equal(d5.value, 1);
    assert.equal(d5.display_only, true);
    SubnetInsiderSignalsArtifactSchema.parse(
      buildSubnetInsiderSignals(
        { links, inputs: SN114, levers: SN114_LEVERS },
        114,
      ),
    );
  });

  test("each eased change is named in chain order, up to three, and the rest counted", () => {
    const d6 = signalOf(
      "D6",
      SN114,
      levers([
        // After the burst began: not part of what the whole of it followed.
        minBurn(9_728_255, 3, 2),
        minBurn(9_728_100, 4, 3),
        { ...minBurn(9_728_000, 6, 5), extrinsic_index: 9 },
        { ...minBurn(9_728_000, 7, 6), extrinsic_index: 8 },
        minBurn(9_727_839, 8, 7),
      ]),
    );
    assert.match(
      d6.detail!,
      /^The owner's calls at block 9727839 changed min_burn from 8 to 7, at block 9728000 changed min_burn from 7 to 6, at block 9728000 changed min_burn from 6 to 5, and 1 more eased entry too \(raw values\)\./,
    );
    assert.equal(
      d6.figures.find((f) => f.key === "entry_change_block")!.value,
      9_727_839,
    );
  });

  test("the answer states the concentration whatever the band, and claims no intent", () => {
    const data = buildSubnetInsiderScore(
      { links, inputs: SN114, levers: SN114_LEVERS },
      114,
      TEST_INSIDER_METHOD,
    );
    SubnetInsiderScoreArtifactSchema.parse(data);
    const notices = data.notices as string[];
    assert.equal(notices.length, 2);
    assert.match(notices[0]!, /hold 100% of the miner incentive \(D4\)/);
    assert.match(notices[1]!, /\(D6\)/);
    const factors = new Map(
      (data.factors as Row[]).map((factor) => [factor.id, factor]),
    );
    assert.equal(factors.get("D4")!.value, 1);
    assert.equal(factors.get("D6")!.value, 1);
    // Both eased changes the burst followed, in chain order.
    assert.match(
      String(factors.get("D6")!.detail),
      /at block 9727839 changed min_burn from .+, at block 9727954 changed burn_half_life from 360 to 50 \(raw values\)\./,
    );
    const words = JSON.stringify([notices, data.factors]);
    assert.doesNotMatch(
      words,
      /collu|insider trad|sybil|scam|deliberate|in order to|belongs to|same party/i,
    );
  });
});

describe("subnets that share a step and not the whole", () => {
  test("a price cut that drew many separate accounts names no group", () => {
    // Subnet 3's shape: the owner cut the price, 56 accounts took over a
    // thousand slots, and one account with two UIDs earns the most.
    const head = 9_783_120;
    const crowd = Array.from({ length: 1_200 }, (_, i) => ({
      account: 100 + (i % 56),
      uid: 10 + i,
      block: 9_765_322 + i,
    }));
    const inputs = read(
      head,
      crowd
        .slice(0, 56)
        .map((entrant, i) =>
          miner(entrant.uid, entrant.account, i === 0 ? 27 : 1, true),
        ),
      crowd,
      (account) => 200 + (account - 100),
    );
    const lever = levers([minBurn(9_765_321, 500_000, 0)]);
    const d6 = signalOf("D6", inputs, lever);
    assert.equal(d6.value, 0);
    assert.equal(d6.detail, null);
    assert.deepEqual(d6.figures, [
      { key: "eased_entry_changes", value: 1, unit: "count" },
    ]);
    const data = buildSubnetInsiderScore(
      { links, inputs, levers: lever },
      3,
      TEST_INSIDER_METHOD,
    );
    assert.deepEqual(data.notices, []);
  });

  test("a funded group that registered and earned little scores its little share", () => {
    const inputs = read(
      9_728_633,
      [
        ...NINE.map((entrant) => miner(entrant.uid, entrant.account, 1)),
        miner(200, 300, 91),
      ],
      NINE,
      (account) => (account < 200 ? FUNDER : null),
    );
    const d6 = signalOf("D6", inputs, SN114_LEVERS);
    assert.ok(Math.abs(d6.value! - 0.09) < 1e-9);
    const data = buildSubnetInsiderScore(
      { links, inputs, levers: SN114_LEVERS },
      9,
      TEST_INSIDER_METHOD,
    );
    const factor = (data.factors as Row[]).find((f) => f.id === "D6")!;
    assert.equal(factor.value, d6.value);
    // The account outside the group holds the rest, which is D4's to state.
    const notices = data.notices as string[];
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /\(D4\)/);
  });

  test("a raised price, a burst before the change or a day after it is no prepared entry", () => {
    for (const change of [
      minBurn(9_727_839, 10_000_000, 500_000_000),
      minBurn(9_728_260),
      minBurn(9_728_251 - INSIDER_BLOCKS_PER_DAY),
    ])
      assert.equal(signalOf("D6", SN114, levers([change])).value, 0);
    // Two accounts are not a group, however many slots they take.
    const two = read(
      9_728_633,
      NINE.map((entrant) => miner(entrant.uid, 100 + (entrant.uid % 2), 1)),
      NINE.map((entrant) => ({ ...entrant, account: 100 + (entrant.uid % 2) })),
      () => FUNDER,
    );
    assert.equal(signalOf("D6", two, SN114_LEVERS).value, 0);
    // No epoch has been read since the burst.
    const early = { ...SN114, days: [{ ...SN114.days[0]!, block_number: 1 }] };
    assert.equal(signalOf("D6", early, SN114_LEVERS).value, 0);
  });

  test("an exchange's customers are not a group", () => {
    const funders = SN114.funders!.map((row) => ({
      ...row,
      funder_recipients: FUNDING_HUB_RECIPIENTS,
    }));
    assert.equal(signalOf("D6", { ...SN114, funders }, SN114_LEVERS).value, 0);
    // A payer whose recipients were not counted is not called an exchange.
    const uncounted = SN114.funders!.map((row) => ({
      ...row,
      funder_recipients: null,
    }));
    assert.equal(
      signalOf("D6", { ...SN114, funders: uncounted }, SN114_LEVERS).value,
      1,
    );
  });

  test("a burst that earned nothing holds nothing, and three accounts must take part in it", () => {
    const rest = [miner(200, 300, 100)];
    const unpaid = read(9_728_633, rest, NINE, (account) =>
      account === 300 ? null : FUNDER,
    );
    const d6 = signalOf("D6", unpaid, SN114_LEVERS);
    assert.equal(d6.value, 0);
    assert.deepEqual(d6.evidence, []);
    // The group's third account registered weeks earlier.
    const early = NINE.map((entrant, i) => ({
      ...entrant,
      account: i === 0 ? 100 : 101 + (i % 2),
      block: i === 0 ? 9_600_000 : entrant.block,
    }));
    const two = read(
      9_728_633,
      early.map((entrant) => miner(entrant.uid, entrant.account, 1)),
      early,
      () => FUNDER,
    );
    assert.equal(signalOf("D6", two, SN114_LEVERS).detail, null);
  });

  test("the group with the larger share is the one named", () => {
    const others = NINE.map((entrant) => ({
      ...entrant,
      account: entrant.account + 100,
      uid: entrant.uid + 100,
    }));
    const inputs = read(
      9_728_633,
      [
        ...NINE.map((entrant) => miner(entrant.uid, entrant.account, 1)),
        ...others.map((entrant) => miner(entrant.uid, entrant.account, 3)),
      ],
      [...others, ...NINE],
      (account) => (account < 200 ? FUNDER : FUNDER + 1),
    );
    const d6 = signalOf("D6", inputs, SN114_LEVERS);
    assert.equal(d6.value, 0.75);
    assert.match(d6.detail!, new RegExp(key(FUNDER + 1)));
  });

  test("a subnet that pays new miners for service shows it and is not scored for it", () => {
    const inputs = read(
      9_728_633,
      Array.from({ length: 40 }, (_, i) => miner(i + 1, 100 + i, 1, i < 30)),
      [{ account: 100, uid: 1, block: 9_700_000 }],
      () => null,
    );
    const d5 = signalOf("D5", inputs, levers([]));
    assert.equal(d5.value, 0.75);
    assert.match(d5.basis, /pays for service/);
    const data = buildSubnetInsiderScore(
      { links, inputs, levers: levers([]) },
      5,
      TEST_INSIDER_METHOD,
    );
    assert.ok(!(data.factors as Row[]).some((factor) => factor.id === "D5"));
    assert.deepEqual(data.notices, []);
    assert.equal(data.band, "low");
  });

  test("what was not read is missing, never a zero", () => {
    const unread = signalOf("D6", SN114, levers(null));
    assert.equal(unread.value, null);
    assert.match(unread.missing!, /hyperparameters/);
    const noFunders = { ...SN114, funders: null };
    assert.match(
      signalOf("D6", noFunders, SN114_LEVERS).missing!,
      /account events/,
    );
    const unknown = read(9_728_633, [miner(1, 100, 1, null)], [], () => null);
    const d5 = signalOf("D5", unknown, levers([]));
    assert.equal(d5.value, null);
    assert.match(d5.missing!, /epochs after these UIDs registered/);
    const partly = read(
      9_728_633,
      [miner(1, 100, 1, null), miner(2, 101, 3, true)],
      [],
      () => null,
    );
    assert.equal(signalOf("D5", partly, levers([])).value, 0.75);
    assert.equal(signalOf("D5", partly, levers([])).figures[0]!.value, 0.25);
    const quiet = { ...SN114, days: [] };
    assert.match(
      signalOf("D5", quiet, levers([])).missing!,
      /No incentive was paid/,
    );
    assert.equal(signalOf("D6", quiet, SN114_LEVERS).value, 0);
  });
});

test("many changes and many groups read each registrant and neuron once", () => {
  const entrants = Array.from({ length: 900 }, (_, i) => ({
    account: 100 + (i % 299),
    uid: i,
    block: 9_000_001 + i,
  }));
  const neurons = Array.from({ length: 1_000 }, (_, i) =>
    miner(i, 100 + (i % 299), 1),
  );
  const inputs = read(9_010_000, neurons, entrants, () => null, {
    days: Array.from({ length: 30 }, (_, i) => ({
      day: `2026-12-${String(30 - i).padStart(2, "0")}`,
      block_number: 9_010_000 - i,
      neurons,
    })),
  });
  let grouped = 0;
  // Three accounts to a group, and one that no funder groups.
  const accounts = new Map(
    neurons.map((neuron, i) => [neuron.coldkey, Math.floor((i % 299) / 3)]),
  );
  const found = preparedEntry(
    inputs,
    Array.from({ length: 500 }, (_, i) => minBurn(9_000_000 - i)),
    (coldkey) => {
      grouped += 1;
      const group = accounts.get(coldkey)!;
      return group === 99 ? null : `group-${group}`;
    },
    (neuron) => neuron.incentive,
  );
  assert.equal(found!.accounts.length, 3);
  // Every registrant, every paid neuron of each day, then the newest day's.
  assert.equal(grouped, 900 + 30 * 1_000 + 1_000);
  assert.equal(
    preparedEntry(
      inputs,
      [minBurn(9_000_000)],
      () => null,
      () => 1,
    ),
    null,
  );
});

test("registration eases by opening, a price by falling", () => {
  const change = (param: string, before: number, after: number) =>
    easesEntry({ ...minBurn(1, before, after), param });
  assert.equal(change("registration_allowed", 0, 1), true);
  assert.equal(change("registration_allowed", 1, 0), false);
  assert.equal(change("burn_half_life", 360, 50), true);
  assert.equal(change("max_burn", 1, 1), false);
});

describe("the reads on a real engine", () => {
  let db: PGlite;
  const state = {
    query: async <T>(text: string, values: unknown[] = []) =>
      (await db.query(toPositionalPlaceholders(text), values)).rows as T[],
  };
  const hex = (n: number) => n.toString(16).padStart(64, "0");
  /** A family's first live block, with no older one held whole. */
  const floor = (family: string, block: number) =>
    db.query(
      "INSERT INTO history_floors (family, floor, floor_time, complete_from) " +
        "VALUES ($1, $2::bigint, to_timestamp($2::bigint), $2::bigint)",
      [family, block],
    );

  beforeAll(async () => {
    db = new PGlite();
    for (const name of [
      "0057_chain_core.sql",
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0070_state_subnets_and_stake.sql",
      "0073_state_chain_census.sql",
      "0089_state_param_scopes.sql",
      "0122_metagraph_day_passes.sql",
      "0145_state_history.sql",
      "0146_state_history_metagraph.sql",
    ])
      await db.exec(
        readFileSync(
          new URL(`../migrations/postgres/${name}`, import.meta.url),
          "utf8",
        ),
      );
    await db.exec("SET search_path TO state, chain");
    const epoch = (block: number, incentive: number[]) =>
      db.query(
        "INSERT INTO metagraph_epochs SELECT 7, $1::bigint, to_timestamp($1::bigint), $1::bigint, 4, 0, 0, " +
          "f, f, z, $2::int[], z, z, b, b, b, b, b FROM (SELECT array_fill(false, ARRAY[4]) AS f, " +
          "array_fill(0, ARRAY[4]) AS z, array_fill(0::bigint, ARRAY[4]) AS b) x",
        [block, incentive],
      );
    // Epochs 360 apart, with those at 5,000 to 6,000 not held.
    await epoch(1000, [0, 9, 0, 0]);
    await epoch(1360, [0, 0, 5, 0]);
    await epoch(1720, [0, 0, 5, 5]);
    await epoch(6480, [0, 0, 5, 5]);
    await epoch(6840, [0, 1, 5, 5]);
    const holder = (uid: number, registered: number) =>
      db.query(
        "INSERT INTO neuron_registrations (netuid, uid, valid_from, hotkey, coldkey, registered_at_block) " +
          "VALUES (7, $1, $2, decode($3, 'hex'), decode($4, 'hex'), $2)",
        [uid, registered, hex(1000 + uid), hex(100 + uid)],
      );
    await holder(1, 5000); // Its first epochs are not held.
    await holder(2, 1100); // Paid at the first epoch after it.
    await holder(3, 600); // Paid at the third.
    await db.exec(`
      INSERT INTO observations (family, block_number, observed_at)
      SELECT f, 6840, now() FROM unnest(ARRAY['subnets','metagraph','subnet_hyperparams']) f`);
    await db.exec(`
      INSERT INTO hyperparams (id, name, kind, scope)
      SELECT 900, 'min_burn', 'tao', 'hyperparameter'
      WHERE NOT EXISTS (SELECT FROM hyperparams WHERE name = 'min_burn');
      INSERT INTO subnet_hyperparams (netuid, param, valid_from, valid_to, changed_after, value)
      SELECT 7, id, v.a, v.b, v.c, v.d FROM hyperparams, (VALUES
        (100::bigint, 2000::bigint, NULL::bigint, 500000000),
        (2000, 3000, 1990, 10000000),
        (3000, NULL, 2990, 20000000)) v(a, b, c, d)
      WHERE name = 'min_burn'`);
  });

  test("each registration's first two epochs say whether it was paid on arrival", async () => {
    const store = createStateInsiderSignalsStore(
      state,
      { query: async () => [] },
      { query: async () => [] },
    );
    const arrivals = async () =>
      (await store.inputs(7))!.days[0]!.neurons.map((n) => [
        n.uid,
        n.paid_on_arrival,
      ]);
    assert.deepEqual(await arrivals(), [
      [1, null],
      [2, true],
      [3, false],
    ]);
    // Older epochs a walk has not landed whole say nothing of an arrival.
    await floor("metagraph", 1720);
    assert.deepEqual(await arrivals(), [
      [1, null],
      [2, true],
      [3, null],
    ]);
  });

  test("a parameter change is the owner's only where the owner's call lies in its window", async () => {
    const views = {
      query: async <T>(text: string) =>
        (/relation_coverage/.test(text)
          ? [{ complete_from: "0" }]
          : /admin_action_rows/.test(text)
            ? [
                {
                  block: "1995",
                  extrinsic_index: 4,
                  signer: key(9),
                  call: "sudo_set_min_burn",
                },
              ]
            : []) as T[],
    };
    // The other lever reads are not this test's.
    const params = {
      query: async <T>(text: string, values?: unknown[]) =>
        /FROM observations|subnet_hyperparams p/.test(text)
          ? state.query<T>(text, values)
          : [],
    };
    const store = createStateInsiderSignalsStore(params, views, {
      query: async () => [],
    });
    const changes = async () =>
      (
        await store.levers(7, {
          owner_coldkey: key(OWNER),
          coldkeys: [key(OWNER)],
          uids: [],
          block_number: 6840,
          day: "2026-12-15",
        })
      ).entry_changes;
    assert.deepEqual(await changes(), [
      {
        block_number: 1995,
        extrinsic_index: 4,
        param: "min_burn",
        before: 500_000_000,
        after: 10_000_000,
      },
    ]);
    // Nor is a change listed from below where the walk is whole.
    await floor("subnet-hyperparams", 2500);
    assert.deepEqual(await changes(), []);
  });
});
