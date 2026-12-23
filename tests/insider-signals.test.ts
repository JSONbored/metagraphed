// The insider-signals serving family: the pure signals and their decline,
// the native store seam, the state/chain store's reads, and the REST
// handler, router and MCP mirror.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  buildSubnetInsiderSignals,
  INSIDER_LIFT_CAP,
  INSIDER_SIGNALS_CANNOT_SEE,
  insiderSignals as signalsWith,
  loadSubnetInsiderSignals,
  subnetAgeDays,
  type InsiderSignal,
} from "../src/insider-signals.ts";
import {
  FUNDING_HUB_RECIPIENTS,
  FUNDING_WINDOW_BLOCKS,
} from "../src/chain-core-account-funding.ts";
import {
  INSIDER_BLOCKS_PER_DAY,
  INSIDER_EMISSION_EPOCH_CAP,
  INSIDER_HUB_SPAN_CAP,
  INSIDER_LEVER_WINDOW_BLOCKS,
  INSIDER_LOCK_WINDOW_BLOCKS,
  INSIDER_OUTFLOW_CAP,
  INSIDER_REGISTRANT_WINDOW_BLOCKS,
  selectedInsiderSignalsStore,
  type InsiderLeversRead,
  type InsiderNeuron,
  type InsiderSignalsRead,
  type InsiderSignalsStore,
} from "../src/insider-signals-store.ts";
import type {
  OwnerLinksRead,
  OwnerLinksStore,
} from "../src/owner-links-store.ts";
import { createStateInsiderSignalsStore } from "../src/db/state-insider-signals.ts";
import { SubnetInsiderSignalsArtifactSchema } from "../schemas-src/routes/subnet-insider-signals.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { handleSubnetInsiderSignals } from "../workers/request-handlers/entities.ts";
import { handleRequest } from "../workers/api.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import type { Row } from "./row-type.ts";

const CAPTURED_MS = 1_764_633_600_000;
const hex = (byte: string) => byte.repeat(32);
const ss58 = (key: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(key, "hex"))) as string;

// Keys by role, as hex: the owner's coldkey and hotkey, one linked account
// with a validator and a miner hotkey, an outside validator, two outside
// miners sharing a first funder, and a registrant the owner funded.
const OWNER = hex("0a");
const OWNER_HOTKEY = hex("0b");
const LINKED = hex("1a");
const LINKED_VALIDATOR = hex("1b");
const LINKED_MINER = hex("1c");
const OUTSIDE = hex("2a");
const OUTSIDE_VALIDATOR = hex("2b");
const MINER_A = hex("3a");
const MINER_A_HOTKEY = hex("3b");
const MINER_B = hex("4a");
const MINER_B_HOTKEY = hex("4b");
const FUNDER = hex("5a");
const OWNER_FUNDED = hex("6a");
const OWNER_FUNDED_HOTKEY = hex("6b");

const HEAD = 9_000_000;

const LINKS: OwnerLinksRead = {
  block_number: HEAD,
  captured_ms: CAPTURED_MS,
  owner_coldkey: ss58(OWNER),
  owner_hotkey: ss58(OWNER_HOTKEY),
  owner_hotkeys: [{ hotkey: ss58(OWNER_HOTKEY), uids: [0] }],
  accounts: [
    {
      coldkey: ss58(LINKED),
      hotkeys: [
        { hotkey: ss58(LINKED_VALIDATOR), uids: [1] },
        { hotkey: ss58(LINKED_MINER), uids: [3] },
      ],
      holds_uid: true,
      holds_stake: false,
      payees: null,
      links: [
        {
          relation: "funded-by-owner",
          method: "Transfer",
          block_number: 100,
          event_index: 2,
          produced_ms: null,
          last_block: 100,
          amount_rao: "1000000000",
          transfers: 1,
        },
      ],
    },
  ],
  child_keys: [],
  coverage: {
    relations_from: 0,
    relations_through: HEAD,
    relations_derived: true,
    stake_transfers_derived: true,
    transfers_from: 0,
    transfers_through: HEAD,
    transfers_folded: true,
  },
  transfers_capped: false,
  stake_transfers_capped: false,
};

const neuron = (
  uid: number,
  hotkey: string,
  coldkey: string,
  fields: Partial<InsiderNeuron>,
): InsiderNeuron => ({
  uid,
  hotkey: ss58(hotkey),
  coldkey: ss58(coldkey),
  validator_permit: false,
  stake: 0,
  dividends: 0,
  incentive: 0,
  ...fields,
});

// The newest day: the owner's burn UID earns incentive the runtime
// withholds; the linked validator holds 300 of 1,000 permitted stake.
const NEWEST = [
  neuron(0, OWNER_HOTKEY, OWNER, {
    validator_permit: true,
    stake: 100,
    dividends: 1000,
    incentive: 5000,
  }),
  neuron(1, LINKED_VALIDATOR, LINKED, {
    validator_permit: true,
    stake: 300,
    dividends: 3000,
  }),
  neuron(2, OUTSIDE_VALIDATOR, OUTSIDE, {
    validator_permit: true,
    stake: 600,
    dividends: 6000,
  }),
  neuron(3, LINKED_MINER, LINKED, { incentive: 20000 }),
  neuron(4, MINER_A_HOTKEY, MINER_A, { incentive: 30000 }),
  neuron(5, MINER_B_HOTKEY, MINER_B, { incentive: 10000 }),
];
// The day before: less linked stake, and the linked miner earned nothing.
const OLDER = [
  neuron(0, OWNER_HOTKEY, OWNER, {
    validator_permit: true,
    stake: 100,
    dividends: 1000,
    incentive: 5000,
  }),
  neuron(1, LINKED_VALIDATOR, LINKED, {
    validator_permit: true,
    stake: 100,
    dividends: 1000,
  }),
  neuron(2, OUTSIDE_VALIDATOR, OUTSIDE, {
    validator_permit: true,
    stake: 900,
    dividends: 9000,
  }),
  neuron(3, LINKED_MINER, LINKED, {}),
  neuron(4, MINER_A_HOTKEY, MINER_A, { incentive: 30000 }),
  neuron(5, MINER_B_HOTKEY, MINER_B, { incentive: 30000 }),
];

const READ: InsiderSignalsRead = {
  block_number: HEAD,
  captured_ms: CAPTURED_MS,
  registered_at_block: HEAD - 45 * INSIDER_BLOCKS_PER_DAY - 100,
  days: [
    { day: "2025-12-02", block_number: HEAD, neurons: NEWEST },
    {
      day: "2025-12-01",
      block_number: HEAD - INSIDER_BLOCKS_PER_DAY,
      neurons: OLDER,
    },
  ],
  weights: [
    // The linked validator: the burn UID, then three quarters of the rest
    // on the linked miner.
    { uid: 1, targets: [0, 3, 4], weights: [65535, 30000, 10000] },
    // The outside validator: a quarter on the linked miner.
    { uid: 2, targets: [3, 4, 5], weights: [10000, 20000, 10000] },
    // No permit: ignored.
    { uid: 4, targets: [3], weights: [65535] },
  ],
  registrants: [
    {
      uid: 3,
      hotkey: ss58(LINKED_MINER),
      coldkey: ss58(LINKED),
      block_number: HEAD - 1000,
    },
    {
      uid: 4,
      hotkey: ss58(MINER_A_HOTKEY),
      coldkey: ss58(MINER_A),
      block_number: HEAD - 900,
    },
    {
      uid: 6,
      hotkey: ss58(OWNER_FUNDED_HOTKEY),
      coldkey: ss58(OWNER_FUNDED),
      block_number: HEAD - 800,
    },
    // The same coldkey again: one registrant.
    {
      uid: 7,
      hotkey: ss58(LINKED_MINER),
      coldkey: ss58(LINKED),
      block_number: HEAD - 700,
    },
  ],
  registrants_capped: false,
  funders: [
    {
      address: ss58(MINER_A),
      funder: ss58(FUNDER),
      first_block: 50,
      funder_recipients: 3,
    },
    {
      address: ss58(MINER_B),
      funder: ss58(FUNDER),
      first_block: 60,
      funder_recipients: 3,
    },
    // The owner coldkey pays many accounts; D2 counts it whatever its reach.
    {
      address: ss58(OWNER_FUNDED),
      funder: ss58(OWNER),
      first_block: 70,
      funder_recipients: 30,
    },
    {
      address: ss58(LINKED),
      funder: null,
      first_block: null,
      funder_recipients: null,
    },
  ],
  funders_from: 0,
};

const HUB = hex("7a");
const PAYEE = hex("7b");
const TAO = 1e9;

// The owner-linked set's exits and levers: it unstaked 20 and staked 2 alpha
// in the week, its UIDs earned 3, it holds 100; one lock shrank and one began
// decaying; it sent 7 TAO to a hub and 3 elsewhere; two of its three admin
// calls set entry parameters, one a day after its own registration.
const LEVERS: InsiderLeversRead = {
  holdings_alpha: 100 * TAO,
  emission: [
    { uid: 1, alpha_7d: 2 * TAO, alpha_30d: 8 * TAO },
    { uid: 3, alpha_7d: 1 * TAO, alpha_30d: 4 * TAO },
    // Not owner-linked.
    { uid: 4, alpha_7d: 9 * TAO, alpha_30d: 9 * TAO },
  ],
  stake_days: [
    {
      day: "2025-11-10",
      kind: "StakeRemoved",
      alpha: 10 * TAO,
      tao: 2 * TAO,
      first_block: HEAD - 22 * INSIDER_BLOCKS_PER_DAY,
      last_block: HEAD - 22 * INSIDER_BLOCKS_PER_DAY + 100,
    },
    {
      day: "2025-11-30",
      kind: "StakeRemoved",
      alpha: 20 * TAO,
      tao: 5 * TAO,
      first_block: HEAD - 14400,
      last_block: HEAD - 14000,
    },
    {
      day: "2025-12-01",
      kind: "StakeAdded",
      alpha: 2 * TAO,
      tao: 1 * TAO,
      first_block: HEAD - 7000,
      last_block: HEAD - 6000,
    },
  ],
  stake_days_from: "2025-10-01",
  locks: [
    {
      coldkey: ss58(LINKED),
      hotkey: ss58(LINKED_VALIDATOR),
      locked_now: 40 * TAO,
      locked_before: 50 * TAO,
    },
  ],
  decaying: [{ coldkey: ss58(OWNER), since_block: HEAD - 1000 }],
  outflows: [
    { recipient: ss58(HUB), tao: 7 * TAO, hub: true },
    { recipient: ss58(PAYEE), tao: 3 * TAO, hub: false },
  ],
  outflows_capped: false,
  actions: [
    {
      block_number: HEAD - 500,
      extrinsic_index: 1,
      signer: ss58(OWNER),
      call: "sudo_set_immunity_period",
    },
    {
      block_number: HEAD - 14200,
      extrinsic_index: 2,
      signer: ss58(OWNER),
      call: "sudo_set_min_burn",
    },
    {
      block_number: HEAD - 60 * INSIDER_BLOCKS_PER_DAY,
      extrinsic_index: 3,
      signer: ss58(OWNER),
      call: "sudo_set_tempo",
    },
  ],
  entry_changes: [],
  split: { owner: 18, validator: 41, miner: 41, burn: 0, recycle: 0 },
  split_before: { owner: 10, validator: 45, miner: 45, burn: 0, recycle: 0 },
  burned_fractions: [0.1, 0.9, 0.1, 0.2],
  owner_events: [{ block_number: HEAD - 1000, event: "owner-hotkey-changed" }],
};

/** Levers with nothing observed. */
const NO_LEVERS: InsiderLeversRead = {
  holdings_alpha: null,
  emission: [],
  stake_days: null,
  stake_days_from: null,
  locks: null,
  decaying: null,
  outflows: null,
  outflows_capped: false,
  actions: null,
  entry_changes: null,
  split: null,
  split_before: null,
  burned_fractions: [],
  owner_events: null,
};

const insiderSignals = (
  links: OwnerLinksRead,
  read: InsiderSignalsRead,
  levers: InsiderLeversRead = LEVERS,
) => signalsWith(links, read, levers);

const byId = (signals: InsiderSignal[]) =>
  new Map(signals.map((signal) => [signal.id, signal]));
const close = (actual: number | null, expected: number) =>
  assert.ok(
    actual !== null && Math.abs(actual - expected) < 1e-9,
    `${actual} != ${expected}`,
  );

function linksStore(read: OwnerLinksRead | null = LINKS): OwnerLinksStore {
  return { links: async () => read };
}
function store(
  overrides: Partial<InsiderSignalsStore> = {},
): InsiderSignalsStore {
  return {
    inputs: async () => READ,
    levers: async () => LEVERS,
    ...overrides,
  };
}

describe("insiderSignals", () => {
  const signals = byId(insiderSignals(LINKS, READ));

  test("the signals are C, D, E, G then O, in the method's order", () => {
    assert.deepEqual(
      [...signals.keys()],
      [
        "C1",
        "C2",
        "C3",
        "D1",
        "D2",
        "D3",
        "D4",
        "D5",
        "D6",
        "E1",
        "E2",
        "E3",
        "E5",
        "G2",
        "G3",
        "G4",
        "O1",
      ],
    );
    assert.deepEqual(
      [...signals.values()].filter((s) => s.display_only).map((s) => s.id),
      ["D5", "E3", "E5"],
    );
  });

  test("C1 averages each day's owner-linked share of permitted stake", () => {
    const c1 = signals.get("C1")!;
    // (400 / 1000 + 200 / 1100) / 2
    close(c1.value, (0.4 + 200 / 1100) / 2);
    close(c1.current, 0.4);
    assert.equal(c1.window_days, 2);
    assert.deepEqual(
      c1.evidence.map((row) => row.uid),
      [1, 0],
    );
    close(c1.evidence[0]!.share, 0.3);
  });

  test("C2 is the stake behind current weights, a permit required", () => {
    const c2 = signals.get("C2")!;
    close(c2.value, 300 / 900);
    assert.equal(c2.current, null);
    assert.equal(c2.missing, null);
  });

  test("C3 sums dividends over the window", () => {
    close(signals.get("C3")!.value, 6000 / 21000);
    close(signals.get("C3")!.current, 0.4);
  });

  test("D1 leaves burn UIDs out of both sides", () => {
    const d1 = signals.get("D1")!;
    close(d1.value, 20000 / 120000);
    close(d1.current, 20000 / 60000);
    assert.deepEqual(
      d1.evidence.map((row) => row.uid),
      [3],
    );
  });

  test("D2 counts distinct registrants owner-linked or first funded by the set", () => {
    const d2 = signals.get("D2")!;
    close(d2.value, 2 / 3);
    assert.equal(d2.window_days, 90);
    assert.deepEqual(
      d2.evidence.map((row) => row.coldkey).sort(),
      [ss58(LINKED), ss58(OWNER_FUNDED)].sort(),
    );
  });

  test("D3 is the linked validators' weight on linked miners over everyone else's", () => {
    const d3 = signals.get("D3")!;
    // 0.75 of the linked validator's non-burn weight, 0.25 of the outside's.
    close(d3.value, 3);
    assert.equal(d3.unit, "lift");
    assert.deepEqual(
      d3.evidence.map((row) => [row.uid, row.share]),
      [[3, 0.75]],
    );
  });

  test("D4 groups miners by a first funder that is not a hub", () => {
    const d4 = signals.get("D4")!;
    close(d4.value, 40000 / 60000);
    assert.deepEqual(
      d4.evidence.map((row) => row.uid),
      [4, 5],
    );
    assert.deepEqual(d4.figures, [
      { key: "group_accounts", value: 2, unit: "count" },
      { key: "paid_uids", value: 3, unit: "count" },
    ]);
    assert.equal(
      d4.detail,
      `At block ${HEAD}, 2 accounts first funded by ${ss58(FUNDER)} hold 66.7% of miner incentive.`,
    );
  });

  test("a hub's recipients stand alone in D4", () => {
    const funders = READ.funders!.map((row) => ({
      ...row,
      funder_recipients:
        row.funder === ss58(FUNDER)
          ? FUNDING_HUB_RECIPIENTS
          : row.funder_recipients,
    }));
    const d4 = byId(insiderSignals(LINKS, { ...READ, funders })).get("D4")!;
    close(d4.value, 30000 / 60000);
    assert.match(d4.detail!, /one account holds 50% of miner incentive/);
  });

  test("D3 is capped when only the linked validators weight linked miners, and 0 when they do not", () => {
    const capped = byId(
      insiderSignals(LINKS, {
        ...READ,
        weights: [
          { uid: 1, targets: [3], weights: [65535] },
          { uid: 2, targets: [4], weights: [65535] },
        ],
      }),
    ).get("D3")!;
    assert.equal(capped.value, INSIDER_LIFT_CAP);
    const none = byId(
      insiderSignals(LINKS, {
        ...READ,
        weights: [{ uid: 1, targets: [4], weights: [65535] }],
      }),
    ).get("D3")!;
    assert.equal(none.value, 0);
  });

  test("unobserved weights and funders null their signals with the reason", () => {
    const signals = byId(
      insiderSignals(LINKS, { ...READ, weights: null, funders: null }),
    );
    for (const id of ["C2", "D2", "D3", "D4"]) {
      assert.equal(signals.get(id)!.value, null, id);
      assert.ok(signals.get(id)!.missing, id);
    }
    // The epoch signals do not rest on either.
    assert.notEqual(signals.get("C1")!.value, null);
    assert.notEqual(signals.get("D1")!.value, null);
  });

  test("a subnet that paid nothing reads null, not a zero share", () => {
    const quiet = READ.days.map((day) => ({
      ...day,
      neurons: day.neurons.map((n) => ({ ...n, dividends: 0, incentive: 0 })),
    }));
    const signals = byId(insiderSignals(LINKS, { ...READ, days: quiet }));
    assert.equal(signals.get("C3")!.value, null);
    assert.equal(signals.get("D1")!.value, null);
    assert.equal(signals.get("D4")!.value, null);
  });

  test("the subnet's age is whole days since its registration", () => {
    assert.equal(subnetAgeDays(READ), 45);
    assert.equal(subnetAgeDays({ ...READ, registered_at_block: null }), null);
  });
});

describe("the exit, lever and ownership signals", () => {
  const signals = byId(insiderSignals(LINKS, READ));

  test("E1 is the week's net alpha out beyond what the set's UIDs earned, over its holdings at the start", () => {
    const e1 = signals.get("E1")!;
    // Net out 20 - 2 = 18, earned 3: (18 - 3) / (100 + 18 - 3).
    close(e1.value, 15 / 115);
    const figures = new Map(e1.figures.map((f) => [f.key, f.value]));
    close(figures.get("net_alpha_out_7d")!, 18);
    close(figures.get("net_alpha_out_30d")!, 28);
    close(figures.get("alpha_received_30d")!, 12);
    close(figures.get("tao_unstaked_7d")!, 5);
    close(figures.get("share_30d")!, 16 / 116);
  });

  test("E1 is 0 when the set unstaked no more than it earned", () => {
    const e1 = byId(
      insiderSignals(LINKS, READ, {
        ...LEVERS,
        emission: [{ uid: 1, alpha_7d: 30 * TAO, alpha_30d: 30 * TAO }],
      }),
    ).get("E1")!;
    assert.equal(e1.value, 0);
  });

  test("E1 waits for rollups holding the whole window", () => {
    const e1 = byId(
      insiderSignals(LINKS, READ, { ...LEVERS, stake_days_from: "2025-11-28" }),
    ).get("E1")!;
    assert.equal(e1.value, null);
    assert.match(e1.missing!, /rollups/);
  });

  test("E2 counts a lock that began decaying and locked alpha shrinking by a tenth", () => {
    const e2 = signals.get("E2")!;
    assert.equal(e2.value, 2);
    const figures = new Map(e2.figures.map((f) => [f.key, f.value]));
    close(figures.get("locked_share")!, 0.4);
    const steady = byId(
      insiderSignals(LINKS, READ, {
        ...LEVERS,
        locks: [{ ...LEVERS.locks![0]!, locked_now: 46 * TAO }],
        decaying: [{ coldkey: ss58(OWNER), since_block: HEAD - 40 * 7200 }],
      }),
    ).get("E2")!;
    assert.equal(steady.value, 0);
  });

  test("E3 and E5 are shown, never scored", () => {
    const e3 = signals.get("E3")!;
    close(e3.value, 10);
    assert.equal(e3.unit, "tao");
    assert.deepEqual(
      e3.figures.map((f) => [f.key, f.value]),
      [
        ["to_hubs_tao", 7],
        ["to_others_tao", 3],
        ["recipients", 2],
      ],
    );
    // Only the min-burn call falls within a day's blocks of an unstake.
    assert.equal(signals.get("E5")!.value, 1);
  });

  test("G4 counts entry calls within 7 days after an owner-linked registration", () => {
    const g4 = signals.get("G4")!;
    assert.equal(g4.value, 1);
    assert.deepEqual(g4.figures, [
      { key: "entry_changes", value: 2, unit: "count" },
    ]);
  });

  test("G2 adds the set's take of the validator and miner parts to the owner's cut", () => {
    const g2 = signals.get("G2")!;
    close(g2.value, 0.18 + 0.41 * 0.4 + 0.41 * (20000 / 65000));
    const figures = new Map(g2.figures.map((f) => [f.key, f.value]));
    close(figures.get("owner_cut_share")!, 0.18);
    close(figures.get("owner_cut_share_90d_ago")!, 0.1);
  });

  test("G3 is the dividends burn UIDs kept, the burn's toggles a figure", () => {
    const g3 = signals.get("G3")!;
    close(g3.value, 2000 / 21000);
    close(g3.current, 0.1);
    const figures = new Map(g3.figures.map((f) => [f.key, f.value]));
    close(figures.get("burned_fraction_mean")!, 1.3 / 4);
    assert.equal(figures.get("burn_toggles"), 2);
  });

  test("O1 counts ownership events", () => {
    assert.equal(signals.get("O1")!.value, 1);
  });

  test("with nothing observed every exit, lever and ownership signal reads null with its reason", () => {
    const signals = byId(insiderSignals(LINKS, READ, NO_LEVERS));
    for (const id of ["D6", "E1", "E2", "E3", "E5", "G2", "G4", "O1"]) {
      assert.equal(signals.get(id)!.value, null, id);
      assert.ok(signals.get(id)!.missing, id);
    }
    // G3 rests on the epochs alone.
    assert.notEqual(signals.get("G3")!.value, null);
  });
});

describe("buildSubnetInsiderSignals", () => {
  test("no read is the decline: null count, empty list, the blind spots still stated", () => {
    const data = buildSubnetInsiderSignals(null, 7);
    assert.equal(data.netuid, 7);
    assert.equal(data.signal_count, null);
    assert.deepEqual(data.signals, []);
    assert.equal(data.coverage, null);
    assert.equal(data.owner_coldkey, null);
    assert.deepEqual(data.cannot_see, [...INSIDER_SIGNALS_CANNOT_SEE]);
    SubnetInsiderSignalsArtifactSchema.parse(data);
  });

  test("a read serves every signal with its coverage", () => {
    const data = buildSubnetInsiderSignals(
      { links: LINKS, inputs: READ, levers: LEVERS },
      7,
    );
    assert.equal(data.signal_count, 17);
    assert.equal(data.observed_block, HEAD);
    assert.equal(data.captured_at, new Date(CAPTURED_MS).toISOString());
    assert.equal(data.owner_coldkey, ss58(OWNER));
    assert.equal(data.linked_coldkey_count, 2);
    assert.equal(data.subnet_age_days, 45);
    assert.deepEqual(data.coverage, {
      days: 2,
      first_day: "2025-12-01",
      last_day: "2025-12-02",
      weights_observed: true,
      registrants_capped: false,
      funders_from: 0,
      stake_days_from: "2025-10-01",
      outflows_capped: false,
    });
    SubnetInsiderSignalsArtifactSchema.parse(data);
  });
});

describe("selectedInsiderSignalsStore and the loader", () => {
  test("an absent store is the decline", async () => {
    assert.equal(selectedInsiderSignalsStore({}), null);
    assert.equal(await loadSubnetInsiderSignals({}, 7), null);
  });

  test("both reads are needed: no owner-links store is the decline", async () => {
    assert.equal(
      await loadSubnetInsiderSignals({ INSIDER_SIGNALS_STORE: store() }, 7),
      null,
    );
    assert.equal(
      await loadSubnetInsiderSignals(
        {
          INSIDER_SIGNALS_STORE: store(),
          OWNER_LINKS_STORE: linksStore(null),
        },
        7,
      ),
      null,
    );
  });

  test("bound stores answer through the loader, the levers asked about the linked set", async () => {
    const asked: unknown[] = [];
    const levers = async (netuid: number, query: unknown) => {
      asked.push(netuid, query);
      return LEVERS;
    };
    assert.deepEqual(
      await loadSubnetInsiderSignals(
        {
          INSIDER_SIGNALS_STORE: store({ levers }),
          OWNER_LINKS_STORE: linksStore(),
        },
        7,
      ),
      { links: LINKS, inputs: READ, levers: LEVERS },
    );
    assert.deepEqual(asked, [
      7,
      {
        owner_coldkey: ss58(OWNER),
        coldkeys: [ss58(OWNER), ss58(LINKED)],
        // The owner-linked UIDs of the newest epoch: the emission read's.
        uids: [0, 1, 3],
        block_number: HEAD,
        day: "2025-12-02",
      },
    ]);
  });

  test("a failed read is the decline, not a thrown request", async () => {
    const env = {
      INSIDER_SIGNALS_STORE: store({
        inputs: async () => {
          throw new Error("pg down");
        },
      }),
      OWNER_LINKS_STORE: linksStore(),
    };
    assert.equal(await loadSubnetInsiderSignals(env, 7), null);
  });

  test("a misshapen store is a configuration error", () => {
    for (const bad of [null, {}, { inputs: 1 }, { inputs() {} }])
      assert.throws(
        () => selectedInsiderSignalsStore({ INSIDER_SIGNALS_STORE: bad }),
        /Invalid native insider signals store/,
      );
  });
});

describe("createStateInsiderSignalsStore", () => {
  type Call = { text: string; values?: unknown[] };
  function source(rules: Array<[RegExp, (values?: unknown[]) => Row[]]>) {
    const calls: Call[] = [];
    return {
      calls,
      query: async <T>(text: string, values?: unknown[]) => {
        calls.push({ text, values });
        const rule = rules.find(([match]) => match.test(text));
        return (rule ? rule[1](values) : []) as T[];
      },
    };
  }
  const families = (seen: string[]) =>
    [
      /FROM observations WHERE/,
      (values?: unknown[]) =>
        seen
          .filter((family) => (values![0] as string[]).includes(family))
          .map((family) => ({ family })),
    ] as [RegExp, (values?: unknown[]) => Row[]];
  const DAY = {
    day: "2025-12-02",
    block: String(HEAD),
    captured: String(CAPTURED_MS),
    validator_permit: [true, false, false],
    dividends: [65535, 0, 0],
    incentive: [0, 40000, 25535],
    stake: ["1000000000", "0", "5"],
  };

  test("a netuid outside u16 is refused before any read", async () => {
    const state = source([]);
    const signals = createStateInsiderSignalsStore(
      state,
      source([]),
      source([]),
    );
    for (const bad of [-1, 65536, 1.5])
      await assert.rejects(signals.inputs(bad), /Invalid native insider/);
    assert.equal(state.calls.length, 0);
  });

  test("before the families are observed the read is null, and nothing else is read", async () => {
    const state = source([families(["subnets", "weights"])]);
    const chain = source([]);
    assert.equal(
      await createStateInsiderSignalsStore(state, source([]), chain).inputs(7),
      null,
    );
    assert.equal(state.calls.length, 1);
    assert.equal(chain.calls.length, 0);
  });

  test("a subnet with no epoch is null", async () => {
    const state = source([families(["subnets", "metagraph"])]);
    assert.equal(
      await createStateInsiderSignalsStore(
        state,
        source([]),
        source([]),
      ).inputs(7),
      null,
    );
  });

  test("each day's UIDs are keyed by who held them at its block; funders come from the chain core", async () => {
    const state = source([
      families(["subnets", "metagraph", "weights"]),
      [/FROM metagraph_epochs WHERE/, () => [DAY]],
      [
        /FROM neuron_registrations x/,
        () => [
          {
            block: String(HEAD),
            uid: 0,
            hotkey: OWNER_HOTKEY,
            coldkey: OWNER,
            registered: "1000",
          },
          {
            block: String(HEAD),
            uid: 1,
            hotkey: MINER_A_HOTKEY,
            coldkey: MINER_A,
            registered: String(HEAD - 50),
          },
          // UID 2 is held by nobody at the block.
        ],
      ],
      [
        /WITH t AS/,
        () => [{ uid: 1, block: String(HEAD - 50), epochs: 1, paid: false }],
      ],
      [
        /FROM weights WHERE/,
        () => [{ uid: 0, targets: [1, 2], weights: [100, 200] }],
      ],
      [
        /FROM neuron_registrations WHERE/,
        () => [
          {
            uid: 1,
            block: String(HEAD - 50),
            hotkey: MINER_A_HOTKEY,
            coldkey: MINER_A,
          },
        ],
      ],
      [/FROM subnets WHERE/, () => [{ block: "1000" }]],
    ]);
    const chain = source([
      [/FROM chain.coverage/, () => [{ floor: "10", head: String(HEAD) }]],
      [
        /jsonb_array_elements_text/,
        () => [
          {
            key: MINER_A,
            account: "11",
            sender: "21",
            first_block: "40",
            tied: false,
          },
          {
            key: OWNER,
            account: null,
            sender: null,
            first_block: null,
            tied: null,
          },
        ],
      ],
      [
        /AS d\(sender\)/,
        () => [{ sender: "21", funder: FUNDER, recipients: "2" }],
      ],
    ]);
    const read = await createStateInsiderSignalsStore(
      state,
      source([]),
      chain,
    ).inputs(7);
    assert.equal(read!.block_number, HEAD);
    assert.equal(read!.captured_ms, CAPTURED_MS);
    assert.equal(read!.registered_at_block, 1000);
    assert.deepEqual(read!.days, [
      {
        day: "2025-12-02",
        block_number: HEAD,
        neurons: [
          {
            uid: 0,
            hotkey: ss58(OWNER_HOTKEY),
            coldkey: ss58(OWNER),
            validator_permit: true,
            stake: 1_000_000_000,
            dividends: 65535,
            incentive: 0,
            paid_on_arrival: null,
          },
          {
            uid: 1,
            hotkey: ss58(MINER_A_HOTKEY),
            coldkey: ss58(MINER_A),
            validator_permit: false,
            stake: 0,
            dividends: 0,
            incentive: 40000,
            // One epoch since it registered, unpaid: not known yet.
            paid_on_arrival: null,
          },
        ],
      },
    ]);
    const arrivals = state.calls.find((call) =>
      /unnest\(\?::int\[\], \?::bigint\[\]\)/.test(call.text),
    )!;
    assert.deepEqual(arrivals.values, [7, [1], [String(HEAD - 50)], 7]);
    assert.deepEqual(read!.weights, [
      { uid: 0, targets: [1, 2], weights: [100, 200] },
    ]);
    assert.deepEqual(read!.registrants, [
      {
        uid: 1,
        hotkey: ss58(MINER_A_HOTKEY),
        coldkey: ss58(MINER_A),
        block_number: HEAD - 50,
      },
    ]);
    assert.equal(read!.registrants_capped, false);
    assert.deepEqual(read!.funders, [
      {
        address: ss58(MINER_A),
        funder: ss58(FUNDER),
        first_block: 40,
        funder_recipients: 2,
      },
      {
        address: ss58(OWNER),
        funder: null,
        first_block: null,
        funder_recipients: null,
      },
    ]);
    assert.equal(read!.funders_from, 10);

    // The registrant window and the hub window are measured from the reads'
    // own heads; the funder lookup is account funding's own, naming each
    // coldkey once.
    const registrants = state.calls.find((call) =>
      /FROM neuron_registrations WHERE/.test(call.text),
    )!;
    assert.deepEqual(registrants.values, [
      7,
      HEAD - INSIDER_REGISTRANT_WINDOW_BLOCKS,
    ]);
    const funders = chain.calls.find((call) =>
      /jsonb_array_elements_text/.test(call.text),
    )!;
    assert.deepEqual(
      JSON.parse(funders.values![0] as string).sort(),
      [MINER_A, OWNER].sort(),
    );
    const recipients = chain.calls.find((call) =>
      /AS d\(sender\)/.test(call.text),
    )!;
    assert.deepEqual(recipients.values, [
      ["21"],
      "finney",
      Math.floor((HEAD - FUNDING_WINDOW_BLOCKS) / 1000),
    ]);
    assert.match(recipients.text, /y\.recipient <> y\.sender/);
  });

  test("without account-event coverage or weights those inputs are null", async () => {
    const state = source([
      families(["subnets", "metagraph"]),
      [/FROM metagraph_epochs WHERE/, () => [DAY]],
    ]);
    const chain = source([]);
    const read = await createStateInsiderSignalsStore(
      state,
      source([]),
      chain,
    ).inputs(7);
    assert.equal(read!.weights, null);
    assert.equal(read!.funders, null);
    assert.equal(read!.funders_from, null);
    assert.equal(read!.registered_at_block, null);
    assert.ok(
      !state.calls.some((call) => /FROM weights WHERE/.test(call.text)),
    );
    assert.equal(chain.calls.length, 1);
  });
  test("the levers read the set's stake, locks, splits, calls and outflows", async () => {
    const state = source([
      families([
        "stake_shares",
        "hotkey_alpha",
        "stake_locks",
        "subnet_hyperparams",
      ]),
      [
        /FROM subnet_hyperparams p/,
        () => [
          {
            param: "min_burn",
            after_block: String(HEAD - 30),
            block: String(HEAD),
            before: "500000000",
            now: "10000000",
          },
          // No call of the owner's accounts for this one.
          {
            param: "burn_half_life",
            after_block: String(HEAD - 30),
            block: String(HEAD),
            before: "360",
            now: "50",
          },
          // The call came after the change was observed.
          {
            param: "min_burn",
            after_block: String(HEAD - 60),
            block: String(HEAD - 30),
            before: "1",
            now: "500000000",
          },
        ],
      ],
      [/hotkey_alpha_epochs/, () => [{ alpha: "100000000000" }]],
      [/m\.emission\[u\.uid \+ 1\]/, () => [{ uid: 1, d7: "5", d30: "9" }]],
      [
        /FROM stake_locks/,
        () => [
          {
            coldkey: LINKED,
            hotkey: LINKED_VALIDATOR,
            now: "40",
            before: "50",
          },
        ],
      ],
      [
        /FROM decaying_locks/,
        () => [{ coldkey: OWNER, since: String(HEAD - 10) }],
      ],
      [
        /FROM subnet_emission_splits/,
        () => [
          {
            current: true,
            owner: "18",
            validator: "41",
            miner: "41",
            burn: "0",
            recycle: "0",
          },
        ],
      ],
      [/FROM subnet_days/, () => [{ fraction: 0.5 }, { fraction: 0.25 }]],
      [
        /registered_at_block = \(SELECT/,
        () => [
          {
            block: String(HEAD - INSIDER_LEVER_WINDOW_BLOCKS - 10),
            coldkey: OWNER,
            hotkey: OWNER_HOTKEY,
          },
          {
            block: String(HEAD - 1000),
            coldkey: OWNER,
            hotkey: LINKED_VALIDATOR,
          },
        ],
      ],
    ]);
    const views = source([
      [/FROM relation_coverage/, () => [{ complete_from: "0" }]],
      [
        /FROM admin_action_rows/,
        () => [
          {
            block: String(HEAD - 5),
            extrinsic_index: 2,
            signer: ss58(OWNER),
            call: "sudo_set_min_burn",
          },
        ],
      ],
      [
        /FROM relation_event_rows/,
        () => [{ block: String(HEAD - 2000), method: "ColdkeySwapScheduled" }],
      ],
    ]);
    const chain = source([
      [
        /account_event_rollup_fill/,
        () => [{ rolled: true, whole_from: "2025-09-01" }],
      ],
      [/FROM chain.coverage WHERE/, () => [{ floor: "0", head: String(HEAD) }]],
      [
        /account_event_rollups r/,
        () => [
          {
            day: "2025-12-01",
            kind: "StakeRemoved",
            alpha: "7",
            tao: null,
            first_block: "10",
            last_block: "20",
          },
        ],
      ],
      [
        /WITH l AS/,
        () => [
          {
            recipient: ss58(HUB),
            amount: "7",
            senders: String(FUNDING_HUB_RECIPIENTS),
          },
          { recipient: ss58(PAYEE), amount: null, senders: "1" },
        ],
      ],
    ]);
    const query = {
      owner_coldkey: ss58(OWNER),
      coldkeys: [ss58(OWNER), ss58(LINKED)],
      uids: [1],
      block_number: HEAD,
      day: "2025-12-02",
    };
    const read = await createStateInsiderSignalsStore(
      state,
      views,
      chain,
    ).levers(7, query);
    assert.deepEqual(read, {
      holdings_alpha: 100 * TAO,
      emission: [{ uid: 1, alpha_7d: 5, alpha_30d: 9 }],
      stake_days: [
        {
          day: "2025-12-01",
          kind: "StakeRemoved",
          alpha: 7,
          tao: null,
          first_block: 10,
          last_block: 20,
        },
      ],
      stake_days_from: "2025-09-01",
      locks: [
        {
          coldkey: ss58(LINKED),
          hotkey: ss58(LINKED_VALIDATOR),
          locked_now: 40,
          locked_before: 50,
        },
      ],
      decaying: [{ coldkey: ss58(OWNER), since_block: HEAD - 10 }],
      outflows: [
        { recipient: ss58(HUB), tao: 7, hub: true },
        { recipient: ss58(PAYEE), tao: null, hub: false },
      ],
      outflows_capped: false,
      actions: [
        {
          block_number: HEAD - 5,
          extrinsic_index: 2,
          signer: ss58(OWNER),
          call: "sudo_set_min_burn",
        },
      ],
      entry_changes: [
        {
          block_number: HEAD - 5,
          extrinsic_index: 2,
          param: "min_burn",
          before: 500_000_000,
          after: 10_000_000,
        },
      ],
      split: { owner: 18, validator: 41, miner: 41, burn: 0, recycle: 0 },
      split_before: null,
      burned_fractions: [0.5, 0.25],
      // The hotkey change inside the window, and the scheduled swap; the
      // row before the window is only the baseline.
      owner_events: [
        { block_number: HEAD - 2000, event: "ColdkeySwapScheduled" },
        { block_number: HEAD - 1000, event: "owner-hotkey-changed" },
      ],
    });

    // The set crosses as its keys' hex to the state schema, as addresses to
    // the views and the chain core; the windows are the reads' own.
    // Emission is read for the set's UIDs alone, never every UID.
    const paid = state.calls.find((call) =>
      /m\.emission\[u\.uid \+ 1\]/.test(call.text),
    )!;
    assert.deepEqual(paid.values, [7, 7, [1]]);
    assert.doesNotMatch(paid.text, /unnest\(m\.emission\)/);
    assert.match(
      paid.text,
      new RegExp(`LIMIT ${INSIDER_EMISSION_EPOCH_CAP}\\) m `),
    );
    // The outflow read is bounded twice: by the lock window, and by a span
    // cap per listed recipient, so its hub count reads at most
    // (INSIDER_OUTFLOW_CAP + 1) x INSIDER_HUB_SPAN_CAP spans.
    const out = chain.calls.find((call) => /WITH l AS/.test(call.text))!;
    const spanFloor = Math.floor((HEAD - INSIDER_LOCK_WINDOW_BLOCKS) / 1000);
    assert.deepEqual(out.values, [
      [ss58(OWNER), ss58(LINKED)],
      "finney",
      Math.max(0, spanFloor),
      "finney",
      Math.max(0, spanFloor),
    ]);
    assert.match(out.text, /y\.span >= \? ORDER BY y\.span DESC LIMIT (\d+)\)/);
    const cap = Number(/y\.span DESC LIMIT (\d+)\)/.exec(out.text)![1]);
    assert.equal(cap, INSIDER_HUB_SPAN_CAP);
    assert.ok((INSIDER_OUTFLOW_CAP + 1) * cap <= 25_000);
    const locks = state.calls.find((call) =>
      /FROM stake_locks/.test(call.text),
    )!;
    const lockFrom = HEAD - INSIDER_LOCK_WINDOW_BLOCKS;
    assert.deepEqual(locks.values, [
      lockFrom,
      lockFrom,
      7,
      JSON.stringify([OWNER, LINKED]),
      lockFrom,
    ]);
    const actions = views.calls.find((call) =>
      /FROM admin_action_rows/.test(call.text),
    )!;
    assert.deepEqual(actions.values, [
      "finney",
      7,
      HEAD - INSIDER_LEVER_WINDOW_BLOCKS,
      [ss58(OWNER), ss58(LINKED)],
    ]);
    // An owner acting through a proxy is not the signer, and root is not the
    // owner.
    assert.match(actions.text, /OR \(pallet = 'AdminUtils'/);
    assert.match(actions.text, /via NOT LIKE 'Sudo\.%'/);
    const days = chain.calls.find((call) =>
      /account_event_rollups r/.test(call.text),
    )!;
    assert.deepEqual(days.values, [
      "finney",
      "2025-09-04",
      7,
      [ss58(OWNER), ss58(LINKED)],
    ]);
  });

  test("unobserved families and an uncovered chain read null levers", async () => {
    const read = await createStateInsiderSignalsStore(
      source([families([])]),
      source([]),
      source([]),
    ).levers(7, {
      owner_coldkey: ss58(OWNER),
      coldkeys: [ss58(OWNER)],
      uids: [],
      block_number: HEAD,
      day: "2025-12-02",
    });
    assert.equal(read.holdings_alpha, null);
    assert.deepEqual(read.emission, []);
    assert.equal(read.locks, null);
    assert.equal(read.decaying, null);
    assert.equal(read.actions, null);
    assert.equal(read.entry_changes, null);
    assert.equal(read.owner_events, null);
    assert.equal(read.stake_days, null);
    assert.equal(read.outflows, null);
    assert.equal(read.split, null);
  });
});

describe("the REST handler and router", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  const env = {
    INSIDER_SIGNALS_STORE: store(),
    OWNER_LINKS_STORE: linksStore(),
  } as unknown as Env;

  test("no bound store is the schema-stable decline", async () => {
    const res = await handleSubnetInsiderSignals(
      new Request("https://api.metagraph.sh/api/v1/subnets/7/insider-signals"),
      {} as unknown as Env,
      7,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as Row;
    assert.equal((body.data as Row).signal_count, null);
    assert.equal(
      (body.meta as Row).artifact_path,
      "/metagraph/subnets/7/insider-signals.json",
    );
  });

  test("the router dispatches the path to the bound stores", async () => {
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/subnets/7/insider-signals"),
      env,
      ctx,
    );
    assert.equal(res.status, 200);
    const data = ((await res.json()) as Row).data as Row;
    assert.equal(data.signal_count, 17);
  });

  test("a spent data budget is a 429 before any read", async () => {
    let limited = 0;
    let reads = 0;
    const counted = {
      INSIDER_SIGNALS_STORE: store({
        inputs: async () => {
          reads += 1;
          return READ;
        },
      }),
      OWNER_LINKS_STORE: {
        links: async () => {
          reads += 1;
          return LINKS;
        },
      },
      DATA_RATE_LIMITER: {
        limit() {
          limited += 1;
          return Promise.resolve({ success: false });
        },
      },
    } as unknown as Env;
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/subnets/7/insider-signals"),
      counted,
      ctx,
    );
    assert.equal(res.status, 429);
    assert.equal(limited, 1);
    assert.equal(reads, 0);
  });

  test("testnet has no variant (the epoch state has no network column)", async () => {
    const res = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/testnet/subnets/7/insider-signals",
      ),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 404);
  });

  test("rejects a query parameter: the route takes none", async () => {
    const res = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/subnets/7/insider-signals?days=90",
      ),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 400);
  });
});

describe("the MCP mirror", () => {
  test("get_subnet_insider_signals answers the same reading", async () => {
    const res = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "get_subnet_insider_signals",
            arguments: { netuid: 7 },
          },
        }),
      }),
      {
        ...createLocalArtifactEnv(),
        INSIDER_SIGNALS_STORE: store(),
        OWNER_LINKS_STORE: linksStore(),
      } as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    const body = (await res.json()) as Row;
    const data = (body.result as Row).structuredContent as Row;
    assert.equal(data.signal_count, 17);
    assert.equal(((data.signals as Row[])[0] as Row).id, "C1");
  });
});
