// The relation reads' refusals and degenerate inputs (ADR 0029 phase 5,
// migration 0095), each without a database: what a store refuses before it
// reads, what a builder makes of a row the derivation could hold but no
// fixture writes, and the families a snapshot store passes on untouched.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  buildAccountRelations,
  buildAdminActions,
  formatRelationEvent,
  loadAccountRelations,
  loadAdminActions,
  multisigAccount,
} from "../src/account-relations.ts";
import { createPgRelationsStore } from "../src/pg-relations.ts";
import {
  createPgRelationRanges,
  publicKeyHex,
  relationRangeRows,
} from "../src/pg-relation-ranges.ts";
import { createPgStateSnapshotStore } from "../src/pg-state-snapshot.ts";
import {
  selectedRelationsStore,
  type AdminActionRow,
  type RelationEventRow,
  type RelationsStore,
} from "../src/relations-store.ts";
import type { StateSnapshot } from "../schemas-src/state-snapshot.ts";
import { decodeSs58 } from "../src/ss58.ts";

const ALICE = "5GsbTgfvgCH4xdqSkiPb7EaBBFLHjWH5vfEALhJaewSFpZX9";
const BOB = "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u";
const hex = (ss58: string) =>
  Buffer.from(decodeSs58(ss58)!.publicKey).toString("hex");
const key = (n: number) => new Uint8Array(32).fill(n);
const keyHex = (n: number) => Buffer.from(key(n)).toString("hex");

function event(overrides: Partial<RelationEventRow> = {}): RelationEventRow {
  return {
    block_number: "100",
    event_index: 3,
    extrinsic_index: 1,
    pallet: "Multisig",
    method: "NewMultisig",
    family: "multisig",
    account: hex(ALICE),
    counterparty: hex(BOB),
    netuid: null,
    item_hash: null,
    item_id: null,
    amount: null,
    args: null,
    detail: null,
    produced_at_ms: "1795952000000",
    ...overrides,
  };
}

function action(overrides: Partial<AdminActionRow> = {}): AdminActionRow {
  return {
    block_number: "200",
    extrinsic_index: 4,
    signer: ALICE,
    via: "sudo",
    pallet: "AdminUtils",
    call: "sudo_set_tempo",
    netuid: 1,
    success: true,
    args: null,
    produced_at_ms: "1795952000000",
    ...overrides,
  };
}

describe("formatRelationEvent", () => {
  test("an identity event serves the identity's fields, a non-string field as null", () => {
    const row = formatRelationEvent(
      event({
        family: "identity",
        pallet: "SubtensorModule",
        method: "ChainIdentitySet",
        detail: { identity: { name: "a", url: 7, discord: "a#1" } },
      }),
      hex(ALICE),
    );
    assert.deepEqual(row.identity, {
      name: "a",
      url: null,
      github_repo: null,
      image: null,
      discord: "a#1",
      description: null,
      additional: null,
    });
    assert.equal(row.multisig, null);
    for (const detail of [null, { identity: null }, { identity: "a" }])
      assert.equal(
        formatRelationEvent(event({ family: "identity", detail }), hex(ALICE))
          .identity,
        null,
      );
  });

  test("a multisig is served only from a composition its hash proves", () => {
    const multisig = Buffer.from(multisigAccount([key(1), key(2)], 2)).toString(
      "hex",
    );
    const proven = { threshold: 2, other_signatories: [keyHex(2)] };
    const multisigOf = (overrides: Partial<RelationEventRow>) =>
      formatRelationEvent(event({ account: multisig, ...overrides }), multisig)
        .multisig;
    // Malformed candidates are passed over, then the proven one is served.
    const served = multisigOf({
      counterparty: keyHex(1),
      detail: {
        multisig: [
          null,
          "x",
          { threshold: 0, other_signatories: [keyHex(2)] },
          { threshold: 65536, other_signatories: [keyHex(2)] },
          { threshold: 1.5, other_signatories: [keyHex(2)] },
          { threshold: 2, other_signatories: "x" },
          { threshold: 2, other_signatories: [keyHex(2).toUpperCase()] },
          { threshold: 2, other_signatories: [7] },
          // well formed, but its hash is another account's
          { threshold: 3, other_signatories: [keyHex(2)] },
          proven,
        ],
      },
    });
    assert.equal((served as { threshold: number }).threshold, 2);
    assert.equal((served as { signatories: unknown[] }).signatories.length, 2);
    // No candidate proves it: no multisig.
    assert.equal(
      multisigOf({
        counterparty: keyHex(1),
        detail: { multisig: [{ threshold: 3, other_signatories: [] }] },
      }),
      null,
    );
    // Without the approver, the other signatories alone hash elsewhere.
    assert.equal(
      multisigOf({ counterparty: null, detail: { multisig: [proven] } }),
      null,
    );
    // An approver that is no key hashes as an empty one, never a throw.
    assert.equal(
      multisigOf({ counterparty: "", detail: { multisig: [proven] } }),
      null,
    );
    // No candidates, or no multisig account: nothing to prove.
    assert.equal(multisigOf({ detail: { multisig: "x" } }), null);
    assert.equal(multisigOf({ detail: null }), null);
    assert.equal(
      formatRelationEvent(
        event({ account: null, detail: { multisig: [proven] } }),
        hex(BOB),
      ).multisig,
      null,
    );
  });

  test("a block or time the row cannot hold is null, never a wrong number", () => {
    const row = formatRelationEvent(
      event({ block_number: "-1", produced_at_ms: null }),
      hex(ALICE),
    );
    assert.equal(row.block_number, null);
    assert.equal(row.observed_at, null);
    assert.equal(row.role, "account");
  });
});

describe("multisigAccount", () => {
  test("is independent of the signatories' order, duplicates included", () => {
    const a = multisigAccount([key(1), key(2), key(1)], 2);
    const b = multisigAccount([key(1), key(1), key(2)], 2);
    assert.deepEqual(a, b);
  });

  test("encodes a signatory count past 63 in two SCALE bytes", () => {
    const many = Array.from({ length: 64 }, (_, i) => key(i + 1));
    const hash = multisigAccount(many, 2);
    assert.equal(hash.length, 32);
    assert.notDeepEqual(hash, multisigAccount(many.slice(1), 2));
  });
});

describe("the builders", () => {
  test("a coverage the store could not read whole is no coverage", () => {
    const build = (coverage: unknown) =>
      buildAccountRelations(
        { coverage: coverage as never, rows: [] },
        ALICE,
        hex(ALICE),
        { family: null, limit: 10 },
      ).coverage;
    assert.equal(build(null), null);
    assert.equal(
      build({ complete_from: "x", complete_through: "9", derived: true }),
      null,
    );
    assert.equal(
      build({ complete_from: "1", complete_through: "-9", derived: true }),
      null,
    );
    assert.deepEqual(
      build({ complete_from: "1", complete_through: "9", derived: "yes" }),
      { complete_from: 1, complete_through: 9, derived: false },
    );
  });

  test("an action's raw args decode as the extrinsic feed decodes the call nested", () => {
    const page = buildAdminActions(
      {
        coverage: null,
        rows: [action({ args: { netuid: [110], tempo: 360 } }), action()],
      },
      { netuid: null, limit: 2 },
    );
    assert.deepEqual(page.actions[0]!.args, { netuid: 110, tempo: 360 });
    assert.equal(page.actions[1]!.args, null);
  });

  test("a full page of admin actions names the cursor of its last action", () => {
    const page = buildAdminActions(
      {
        coverage: null,
        rows: [action(), action({ block_number: "150", extrinsic_index: 2 })],
      },
      { netuid: null, limit: 2 },
    );
    assert.equal(page.next_cursor, "150.2");
    assert.equal(page.action_count, 2);
    assert.equal(
      buildAdminActions(
        { coverage: null, rows: [action()] },
        { netuid: null, limit: 2 },
      ).next_cursor,
      null,
    );
  });
});

describe("the loaders", () => {
  const failing: RelationsStore = {
    coverage: () => Promise.reject(new Error("down")),
    account: () => Promise.reject(new Error("down")),
    adminActions: () => Promise.reject(new Error("down")),
  };
  const options = { before: null, limit: 10 };

  test("a store that fails is the decline, never a thrown route", async () => {
    const env = { RELATIONS_STORE: failing };
    assert.equal(
      await loadAccountRelations(env, ALICE, { ...options, family: null }),
      null,
    );
    assert.equal(
      await loadAdminActions(env, { ...options, netuid: null }),
      null,
    );
  });

  test("a store of the wrong shape is a configuration error", () => {
    for (const store of [null, "x", {}, { ...failing, account: 1 }])
      assert.throws(
        () => selectedRelationsStore({ RELATIONS_STORE: store }),
        /Invalid native relations store/,
      );
    assert.equal(selectedRelationsStore({}), null);
    assert.equal(selectedRelationsStore(null), null);
  });
});

describe("createPgRelationsStore", () => {
  function store(rows: unknown[] = []) {
    const calls: unknown[][] = [];
    return {
      calls,
      store: createPgRelationsStore({
        read: {
          async query<T>(_text: string, values?: unknown[]) {
            calls.push(values ?? []);
            return rows as T[];
          },
        },
      }),
    };
  }
  const options = { family: null, before: null, limit: 10 };

  test("refuses what no route can have asked, before any read", async () => {
    const { calls, store: s } = store();
    const admin = (
      netuid: number | null,
      before: { block: number; index: number } | null,
    ) => s.adminActions({ netuid, before, limit: 10 });
    const refused: [() => Promise<unknown>, RegExp][] = [
      [() => s.account("zz", options), /Invalid native relations account/],
      [
        () => s.account(hex(ALICE), { ...options, family: "nope" as never }),
        /Invalid native relations family/,
      ],
      [() => s.account(hex(ALICE), { ...options, limit: 0 }), /relations page/],
      [
        () => s.account(hex(ALICE), { ...options, limit: Number.NaN }),
        /relations page/,
      ],
      [
        () =>
          s.account(hex(ALICE), {
            ...options,
            before: { block: -1, index: 0 },
          }),
        /relations cursor/,
      ],
      [() => admin(null, { block: 1, index: 1.5 }), /relations cursor/],
      [() => admin(65536, null), /admin actions subnet/],
      [() => admin(-1, null), /admin actions subnet/],
    ];
    for (const [call, pattern] of refused) await assert.rejects(call, pattern);
    assert.equal(calls.length, 0);
  });

  test("an admin action page past a cursor on one subnet binds both", async () => {
    const asked: [string, unknown[]][] = [];
    const s = createPgRelationsStore({
      read: {
        async query<T>(text: string, values?: unknown[]) {
          asked.push([text, values ?? []]);
          return [] as T[];
        },
      },
    });
    await s.adminActions({
      netuid: 1,
      before: { block: 5, index: 1 },
      limit: 10,
    });
    const [text, values] = asked[0]!;
    assert.match(
      text,
      /AND netuid = \? AND \(block_number, extrinsic_index\) < \(\?, \?\) ORDER BY/,
    );
    assert.deepEqual(values.slice(1), [1, 5, 1, 10]);
  });

  test("no coverage row is no coverage", async () => {
    const { store: s } = store([]);
    assert.equal(await s.coverage(), null);
  });

  test("a family still refilling is not derived for a read that asks for it", async () => {
    const coverage = {
      complete_from: "1",
      complete_through: "9",
      derived: true,
      refilling: ["stake"],
    };
    const s = createPgRelationsStore({
      read: {
        async query<T>(text: string) {
          return (/FROM relation_coverage/.test(text) ? [coverage] : []) as T[];
        },
      },
    });
    const claim = (derived: boolean) => ({
      complete_from: "1",
      complete_through: "9",
      derived,
    });
    const page = (family: "stake" | "proxy" | null) =>
      s.account(hex(ALICE), { family, before: null, limit: 10 });
    // The refilling family, and every family, wait on the refill; another
    // family and the admin actions, whose refills are their own, do not.
    assert.deepEqual((await page("stake")).coverage, claim(false));
    assert.deepEqual((await page(null)).coverage, claim(false));
    assert.deepEqual(await s.coverage(), claim(false));
    assert.deepEqual((await page("proxy")).coverage, claim(true));
    assert.deepEqual(
      (await s.adminActions({ netuid: null, before: null, limit: 10 }))
        .coverage,
      claim(true),
    );
    // A retry pending is no claim for anyone.
    coverage.derived = false;
    assert.deepEqual((await page("proxy")).coverage, claim(false));
  });

  test("the root calls wait on their refill, the admin actions on both of 0123's", async () => {
    const coverage = {
      complete_from: "1",
      complete_through: "9",
      derived: true,
      refilling: ["root_calls", "wrapped_admin_actions"],
    };
    const s = createPgRelationsStore({
      read: {
        async query<T>(text: string) {
          return (/FROM relation_coverage/.test(text) ? [coverage] : []) as T[];
        },
      },
    });
    const derived = async (root: boolean) =>
      (await s.adminActions({ netuid: null, before: null, limit: 10, root }))
        .coverage?.derived;
    const family = async () =>
      (await s.account(hex(ALICE), { family: null, before: null, limit: 10 }))
        .coverage?.derived;
    assert.equal(await derived(true), false);
    assert.equal(await derived(false), false);
    // Neither is a relation family: an account's relations do not wait.
    assert.equal(await family(), true);
    coverage.refilling = ["wrapped_admin_actions"];
    assert.equal(await derived(true), true);
    assert.equal(await derived(false), false);
    coverage.refilling = [];
    assert.equal(await derived(false), true);
  });

  test("a root call page binds each filter it names, and refuses one no route sends", async () => {
    const asked: [string, unknown[]][] = [];
    const s = createPgRelationsStore({
      read: {
        async query<T>(text: string, values?: unknown[]) {
          asked.push([text, values ?? []]);
          return [] as T[];
        },
      },
    });
    await s.adminActions({
      netuid: null,
      before: { block: 50, index: 2 },
      limit: 25,
      root: true,
      call: "sudo_set_tempo",
      success: false,
      blockStart: 10,
      blockEnd: 40,
      fromMs: 1000,
      toMs: 2000,
    });
    const [text, values] = asked[0]!;
    assert.match(
      text,
      /WHERE network_id = \? AND \(via LIKE 'Sudo\.%' OR pallet = 'Sudo'\) AND call = \? AND success = \? AND block_number >= \? AND block_number <= \? AND produced_at >= .* AND produced_at <= .* AND \(block_number, extrinsic_index\) < \(\?, \?\) ORDER BY/,
    );
    assert.deepEqual(values, [
      "finney",
      "sudo_set_tempo",
      false,
      10,
      40,
      1000,
      2000,
      50,
      2,
      25,
    ]);
    // The page and its coverage: refusals read neither.
    const read = asked.length;
    const base = { netuid: null, before: null, limit: 10, root: true };
    for (const [bad, pattern] of [
      [{ call: "x; DROP" }, /admin actions call/],
      [{ success: "yes" as never }, /admin actions outcome/],
      [{ blockStart: -1 }, /admin actions range/],
      [{ toMs: 1.5 }, /admin actions range/],
    ] as const)
      await assert.rejects(s.adminActions({ ...base, ...bad }), pattern);
    assert.equal(asked.length, read);
  });
});

describe("the snapshot stores pass on the families they do not keep", () => {
  const untouched = {
    transaction: () => {
      throw new Error("no transaction for a family this store does not keep");
    },
  };
  const read = {
    block_number: 5,
    block_hash: `0x${"ab".repeat(32)}`,
    captured_at: 1_795_952_000_000,
  };

  test("the app snapshot store answers a relation family with no rows", async () => {
    const receipt = await createPgStateSnapshotStore(
      untouched as never,
    ).replace({
      family: "identities",
      ...read,
      rows: [],
    } as unknown as StateSnapshot);
    assert.deepEqual(receipt, {
      family: "identities",
      block_number: 5,
      rows: {},
    });
  });

  test("the range store answers an app family with nothing", async () => {
    assert.deepEqual(
      await createPgRelationRanges(untouched as never).observe({
        family: "swap",
        ...read,
      } as unknown as StateSnapshot),
      {},
    );
  });

  test("a storage chunk whose range is empty is refused", async () => {
    const database = {
      transaction: <T>(
        callback: (tx: { query<R>(): Promise<R[]> }) => Promise<T>,
      ) => callback({ query: async <R>() => [] as R[] }),
    };
    await assert.rejects(
      createPgRelationRanges(database as never).observe({
        family: "storage",
        ...read,
        pallet: "Proxy",
        item: "Announcements",
        range: { from: "0xbb", to: "0xaa" },
        entries: [],
      } as unknown as StateSnapshot),
      /storage Proxy\.Announcements range is empty/,
    );
  });

  test("a storage entry with no value opens with a null value", async () => {
    const asked: [string, unknown[]][] = [];
    const database = {
      transaction: <T>(
        callback: (tx: {
          query<R>(text: string, values?: unknown[]): Promise<R[]>;
        }) => Promise<T>,
      ) =>
        callback({
          query: async <R>(text: string, values?: unknown[]) => {
            asked.push([text, values ?? []]);
            return [] as R[];
          },
        }),
    };
    const outcome = await createPgRelationRanges(database as never).observe({
      family: "storage",
      ...read,
      pallet: "Proxy",
      item: "Announcements",
      entries: [{ key_suffix: "0xaa", key: ["k"], digest: "0xdd" }],
    } as unknown as StateSnapshot);
    assert.deepEqual(outcome, { "state.storage_entries": 1 });
    const insert = asked.find(([text]) =>
      text.startsWith("INSERT INTO storage_entries"),
    )!;
    assert.deepEqual(JSON.parse(insert[1][3] as string), [
      { key_suffix: "aa", key: ["k"], value: null, digest: "dd" },
    ]);
  });

  test("a range row keeps a null as null, and an address it cannot decode is refused", () => {
    const [[, announcements], [, policy]] = relationRangeRows({
      family: "coldkey-swaps",
      ...read,
      policy: { announcement_delay: null, reannouncement_delay: 7 },
      announcements: [
        {
          coldkey: ALICE,
          new_coldkey: null,
          announcement_hash: null,
          execute_at: null,
          disputed: false,
          disputed_at: null,
          policy_snapshot: null,
        },
      ],
      successors: [],
    } as never);
    assert.deepEqual(announcements, [
      {
        coldkey: hex(ALICE),
        new_coldkey: null,
        announcement_hash: null,
        execute_at: null,
        disputed_at: null,
        policy_snapshot: null,
      },
    ]);
    assert.deepEqual(policy, [
      { announcement_delay: null, reannouncement_delay: "7" },
    ]);
    assert.throws(() => publicKeyHex("5short"), /relation snapshot account/);
  });
});
