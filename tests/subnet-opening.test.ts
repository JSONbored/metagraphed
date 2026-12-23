// How a registration entered the chain (src/db/subnet-opening.ts), read from
// a real engine: a direct call, a multisig, a proxy, a batch with a failed
// item, a queued request and the cases that stay unresolved.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test } from "vitest";
import { SubnetOwnershipHistoryArtifactSchema } from "../schemas-src/routes/subnet-ownership-history.ts";
import { confirmSubnetChanges } from "../src/db/subnet-change-evidence.ts";
import {
  readSubnetOpenings,
  registrationCalls,
} from "../src/db/subnet-opening.ts";
import { createPgSubnetStateStore } from "../src/db/subnet-state.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { buildSubnetOwnershipHistory } from "../src/subnet-ownership-history.ts";
import type {
  SubnetTimelineRead,
  SubnetTimelineSubnetRow,
} from "../src/subnet-state-store.ts";
import { timelineEntries } from "../src/subnet-timeline.ts";

const bytes = (n: number) => Array<number>(31).fill(0).concat(n);
const ss58 = (n: number) => encodeAccountId32(bytes(n))!;
const hex = (n: number) => Buffer.from(bytes(n)).toString("hex");
const OWNER = 11;
const HOTKEY = 12;
const SIGNER = 13;

let db: PGlite;
const chain = {
  query: async <T>(text: string, values: unknown[] = []) =>
    (await db.query(toPositionalPlaceholders(text), values)).rows as T[],
};

beforeEach(async () => {
  db = new PGlite();
  for (const name of [
    "0057_chain_core.sql",
    "0058_chain_core_reads.sql",
    "0060_subnet_emission_state.sql",
    "0061_subnet_commitments.sql",
    "0070_state_subnets_and_stake.sql",
    "0073_state_chain_census.sql",
    "0089_state_param_scopes.sql",
    "0128_state_subnet_history.sql",
    "0148_state_registration_rewrites.sql",
  ])
    await db.exec(
      readFileSync(
        new URL(`../migrations/postgres/${name}`, import.meta.url),
        "utf8",
      ),
    );
  await db.exec(`
    SET search_path TO state, chain;
    SELECT chain.ensure_partitions('finney', 1, 60000);
    INSERT INTO chain.coverage VALUES ('finney', 'events', 0, 60000);
  `);
  for (const n of [OWNER, HOTKEY, SIGNER])
    await db.query(
      "INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block) VALUES (decode($1, 'hex'), $2, 'finney', 0)",
      [hex(n), ss58(n)],
    );
});

async function block(height: number) {
  await db.query(
    "INSERT INTO chain.blocks VALUES ('finney', $1, decode($2, 'hex'), 602, to_timestamp($3), 1, 1, 0, 0, now()) ON CONFLICT DO NOTHING",
    [height, height.toString(16).padStart(64, "0"), height],
  );
}

async function event(
  height: number,
  index: number,
  pallet: string,
  name: string,
  args: unknown,
  extrinsic: number | null = 1,
) {
  await block(height);
  await db.query(
    "INSERT INTO chain.event_kinds (pallet, name) VALUES ($1, $2) ON CONFLICT DO NOTHING",
    [pallet, name],
  );
  await db.query(
    "INSERT INTO chain.events SELECT 'finney', $1::bigint, $2::int, kind, $3::smallint, $4::int, $5::jsonb FROM chain.event_kinds WHERE pallet = $6 AND name = $7",
    [
      height,
      index,
      extrinsic === null ? 2 : 1,
      extrinsic,
      JSON.stringify(args),
      pallet,
      name,
    ],
  );
}

async function extrinsic(
  height: number,
  pallet: string,
  name: string,
  args: unknown,
  signer = SIGNER,
) {
  await block(height);
  await db.query(
    "INSERT INTO chain.calls (pallet, name) VALUES ($1, $2) ON CONFLICT DO NOTHING",
    [pallet, name],
  );
  await db.query(
    "INSERT INTO chain.extrinsics (network_id, block_number, extrinsic_index, signer, call, success, args) " +
      "SELECT 'finney', $1::bigint, 1, a.account, c.call, true, $2::jsonb FROM chain.accounts a, chain.calls c " +
      "WHERE a.ss58 = $3 AND c.pallet = $4 AND c.name = $5",
    [height, JSON.stringify(args), ss58(signer), pallet, name],
  );
}

const added = (height: number, extrinsicIndex: number | null = 1) =>
  event(height, 9, "SubtensorModule", "NetworkAdded", [[7], 1], extrinsicIndex);

const field = (name: string, value: unknown, type = "AccountId32") => ({
  name,
  type,
  value,
});
/** A nested call as the chain core stores it. */
const nested = (hotkey = HOTKEY, name = "register_network") => ({
  name: "SubtensorModule",
  values: [{ name, values: { hotkey: [bytes(hotkey)] } }],
});

const row = (
  registered: number,
  over: Partial<SubnetTimelineSubnetRow> = {},
): SubnetTimelineSubnetRow => ({
  valid_from: registered,
  valid_to: null,
  registered_at_block: registered,
  owner_coldkey: ss58(OWNER),
  owner_hotkey: ss58(HOTKEY),
  token_symbol: null,
  ...over,
});

const read = (...subnets: SubnetTimelineSubnetRow[]): SubnetTimelineRead => ({
  observed_block: 60_000,
  observed_ms: 60_000_000,
  walk: null,
  subnets,
  identities: [],
  times: { 100: 100_000 },
});

const open = async (...rows: SubnetTimelineSubnetRow[]) =>
  readSubnetOpenings(chain, 7, read(...rows));

describe("readSubnetOpenings", () => {
  test("a direct call opens with its signer", async () => {
    await extrinsic(
      100,
      "SubtensorModule",
      "register_network",
      [field("hotkey", [bytes(HOTKEY)])],
      OWNER,
    );
    await added(100);
    // A later row of the same registration is not another opening.
    const openings = await open(row(100), {
      ...row(100),
      valid_from: 500,
      owner_coldkey: ss58(SIGNER),
    });
    assert.deepEqual(openings, [
      {
        registered_at_block: 100,
        block_hash: `0x${(100).toString(16).padStart(64, "0")}`,
        observed_at: new Date(100_000).toISOString(),
        owner_coldkey: ss58(OWNER),
        owner_hotkey: ss58(HOTKEY),
        status: "confirmed",
        reason: null,
        added_event_index: 9,
        request: {
          block_number: 100,
          extrinsic_index: 1,
          event_index: null,
          signer: ss58(OWNER),
          via: [],
          effective_coldkey: ss58(OWNER),
        },
      },
    ]);
  });

  test("a multisig opens with the multisig, not the approver that signed", async () => {
    await extrinsic(100, "Multisig", "as_multi_safe", [
      field("threshold", 2, "u16"),
      field("call", nested(), "RuntimeCall"),
    ]);
    await added(100);
    await event(100, 10, "Multisig", "MultisigExecuted", {
      multisig: [bytes(OWNER)],
      approving: [bytes(SIGNER)],
      result: { name: "Ok", values: [[]] },
    });
    const [opening] = await open(row(100));
    assert.equal(opening!.status, "confirmed");
    assert.deepEqual(opening!.request, {
      block_number: 100,
      extrinsic_index: 1,
      event_index: null,
      signer: ss58(SIGNER),
      via: ["Multisig.as_multi_safe"],
      effective_coldkey: ss58(OWNER),
    });
    // Two executions in one extrinsic: which one registered is not known.
    await event(100, 11, "Multisig", "MultisigExecuted", {
      multisig: [bytes(SIGNER)],
    });
    const [ambiguous] = await open(row(100));
    assert.equal(ambiguous!.status, "unresolved");
    assert.match(ambiguous!.reason!, /could not be read/);
    assert.equal(ambiguous!.request!.effective_coldkey, null);
  });

  test("a batch keeps only the registration that names the held hotkey", async () => {
    await extrinsic(
      100,
      "Utility",
      "force_batch",
      [field("calls", [nested(SIGNER), nested(HOTKEY)], "Vec<RuntimeCall>")],
      OWNER,
    );
    // The first item failed: the runtime kept no NetworkAdded for it.
    await event(100, 3, "Utility", "ItemFailed", {});
    await added(100);
    const [opening] = await open(row(100));
    assert.equal(opening!.status, "confirmed");
    assert.deepEqual(opening!.request!.via, ["Utility.force_batch"]);
  });

  test("a queued request is found before the block that added the subnet", async () => {
    await extrinsic(80, "Proxy", "proxy", [
      field(
        "real",
        { name: "Id", values: [[bytes(OWNER)]] },
        "MultiAddress<AccountId32, ()>",
      ),
      field("call", nested(), "RuntimeCall"),
    ]);
    const queued = (coldkey: number, index: number) =>
      event(80, index, "SubtensorModule", "NetworkRegistrationQueued", {
        coldkey: [bytes(coldkey)],
        hotkey: [bytes(HOTKEY)],
      });
    await queued(SIGNER, 4);
    await added(100, null);
    const [other] = await open(row(100));
    assert.equal(other!.status, "unresolved");
    assert.match(other!.reason!, /outside any extrinsic/);
    assert.equal(other!.request, null);
    await queued(OWNER, 5);
    const [opening] = await open(row(100));
    assert.equal(opening!.status, "confirmed");
    assert.deepEqual(opening!.request, {
      block_number: 80,
      extrinsic_index: 1,
      event_index: 5,
      signer: ss58(SIGNER),
      via: ["Proxy.proxy"],
      effective_coldkey: ss58(OWNER),
    });
    // The event states the accepted origin even where its extrinsic is gone.
    await db.exec("DELETE FROM chain.extrinsics");
    const [bare] = await open(row(100));
    assert.equal(bare!.status, "confirmed");
    assert.equal(bare!.request!.signer, null);
    assert.deepEqual(bare!.request!.via, []);
  });

  test("a different origin, a missing extrinsic and a missing event stay apart", async () => {
    await extrinsic(
      100,
      "SubtensorModule",
      "register_network",
      [field("hotkey", [bytes(HOTKEY)])],
      SIGNER,
    );
    await added(100);
    const [differs] = await open(row(100));
    assert.equal(differs!.status, "unresolved");
    assert.match(differs!.reason!, /is not the first owner/);
    assert.equal(differs!.request!.effective_coldkey, ss58(SIGNER));
    await db.exec("DELETE FROM chain.extrinsics");
    const [unread] = await open(row(100));
    assert.equal(unread!.request!.signer, null);
    assert.match(unread!.reason!, /could not be read/);
    // A reused netuid: each registration has its own opening.
    const both = await open(row(100), row(400, { owner_hotkey: null }));
    assert.deepEqual(
      both.map((opening) => [opening.registered_at_block, opening.status]),
      [
        [100, "unresolved"],
        [400, "not-held"],
      ],
    );
    assert.equal(both[1]!.block_hash, null);
    assert.equal(both[1]!.observed_at, null);
    // An event whose arguments name no netuid is not this subnet's.
    await event(400, 9, "SubtensorModule", "NetworkAdded", {});
    assert.equal((await open(row(400)))[0]!.status, "not-held");
    assert.deepEqual(await open(), []);
  });

  test("an unnamed hotkey accepts the extrinsic's only registration", async () => {
    await extrinsic(
      100,
      "SubtensorModule",
      "register_network",
      [field("hotkey", [bytes(HOTKEY)])],
      OWNER,
    );
    await event(100, 9, "SubtensorModule", "NetworkAdded", [7, 1]);
    const [opening] = await open(row(100, { owner_hotkey: null }));
    assert.equal(opening!.status, "confirmed");
  });
});

test("a wrapper whose effect on the origin is not read names no account", () => {
  const call = {
    call_module: "Utility",
    call_function: "dispatch_as",
    call_args: {
      call: {
        call_module: "SubtensorModule",
        call_function: "register_network",
        call_args: { hotkey: "H" },
      },
    },
  };
  assert.deepEqual(registrationCalls(call, "S", null), [
    { hotkey: "H", account: null, via: ["Utility.dispatch_as"] },
  ]);
  for (const none of [
    { call_module: "Utility", call_function: "batch", call_args: null },
    { call_module: "SubtensorModule", call_function: "add_stake" },
    {
      call_module: "Proxy",
      call_function: "proxy",
      call_args: [null, { value: 1 }],
    },
  ])
    assert.deepEqual(registrationCalls(none, "S", null), []);
});

test("the store serves openings, the registry and the change made at a recorded block", async () => {
  await db.query(
    "INSERT INTO state.observations (family, block_number, observed_at) " +
      "VALUES ('subnets', 300, to_timestamp(300))",
  );
  await db.query(
    "INSERT INTO state.subnets (netuid, valid_from, valid_to, registered_at_block, owner_hotkey, owner_coldkey, token_name, token_symbol) " +
      "VALUES (7, 100, 200, 100, decode($1, 'hex'), decode($2, 'hex'), 't', 'a'), " +
      "(7, 200, NULL, 100, decode($1, 'hex'), decode($3, 'hex'), 't', 'a')",
    [hex(HOTKEY), hex(OWNER), hex(SIGNER)],
  );
  await db.exec(`
    INSERT INTO state.subnet_history
      (netuid, subnets_floor, identities_floor, complete_from, exact_from, block_number)
    VALUES (7, 250, 250, 0, 0, 250)`);
  await extrinsic(
    100,
    "SubtensorModule",
    "register_network",
    [field("hotkey", [bytes(HOTKEY)])],
    OWNER,
  );
  await added(100);
  await event(200, 3, "SubtensorModule", "ColdkeySwapped", {
    old_coldkey: [bytes(OWNER)],
    new_coldkey: [bytes(SIGNER)],
  });
  const store = createPgSubnetStateStore(chain, chain);
  const openings = (await store.openings!(7))!;
  assert.deepEqual(
    openings.map((opening) => [opening.owner_coldkey, opening.status]),
    [[ss58(OWNER), "confirmed"]],
  );
  assert.deepEqual(await store.openings!(8), []);
  const [change] = timelineEntries((await store.timeline!(7))!).filter(
    (entry) => entry.kind === "owner_changed",
  );
  assert.equal(change!.cause, "coldkey-swap");
  assert.equal(change!.block_exact, true);
  assert.equal(change!.event_index, 3);
  assert.equal(change!.extrinsic_index, 1);
  assert.equal(change!.first_observed_block, undefined);
  const history = {
    ...buildSubnetOwnershipHistory([], 7, {
      observations: await store.ownerObservations(7),
    }),
    registrations: openings,
  };
  const parsed = SubnetOwnershipHistoryArtifactSchema.parse(history);
  assert.deepEqual(parsed.ownership_changes, [
    {
      netuid: 7,
      old_coldkey: ss58(OWNER),
      new_coldkey: ss58(SIGNER),
      block_number: 200,
      observed_at: new Date(200_000).toISOString(),
      event_method: "ColdkeySwapped",
      event_index: 3,
      extrinsic_index: 1,
      source: "coldkey-swap",
    },
  ]);

  // A name in force, and one its owner removed at block 150.
  await db.exec(`
    INSERT INTO state.subnet_identities (netuid, valid_from, valid_to, subnet_name)
    VALUES (7, 100, 160, 'Old'), (7, 160, NULL, 'New'), (8, 100, 150, 'Gone')`);
  assert.deepEqual(await store.registry!(), {
    observed_block: 300,
    observed_ms: 300_000,
    identities_block: null,
    subnets: [{ netuid: 7, registered_at_block: 100, token_symbol: "a" }],
    identities: [
      { netuid: 7, since_block: 160, name: "New" },
      { netuid: 8, since_block: 150, name: null },
    ],
  });
  assert.deepEqual(await store.receiptMismatches!(), []);
  await event(250, 1, "SubtensorModule", "NetworkRemoved", [[7]]);
  assert.deepEqual(await store.receiptMismatches!(), [
    "7 removed at 250 and still held since 100",
  ]);
  await db.exec("DELETE FROM state.observations");
  assert.equal(await store.openings!(7), null);
  assert.equal(await store.registry!(), null);
  assert.equal(await store.receiptMismatches!(), null);
});

test("a recorded block's events are read once, and an uncovered one again", async () => {
  let reads = 0;
  const covered: number[] = [];
  const counting = {
    query: async <T>(_text: string, values: unknown[]) => {
      reads += 1;
      return (values[0] as string[])
        .filter((height) => covered.includes(Number(height)))
        .map((height) => ({ seen: height, method: null })) as T[];
    },
  };
  const timeline = (): SubnetTimelineRead => ({
    ...read(
      row(100, { valid_to: 200 }),
      row(100, { valid_from: 200, owner_coldkey: ss58(SIGNER) }),
    ),
    walk: {
      complete_from: 0,
      exact_from: 0,
      subnets_floor: 300,
      identities_floor: 300,
    },
  });
  const held = new Map();
  const cause = async () => {
    const one = timeline();
    await confirmSubnetChanges(counting, new Map([[7, one]]), held);
    return timelineEntries(one).at(-1)!.cause;
  };
  assert.equal(await cause(), "unmatched");
  covered.push(200);
  assert.equal(await cause(), "unmatched");
  assert.equal(await cause(), "unmatched");
  assert.equal(reads, 2);
  const failing = {
    query: async () => {
      throw new Error("timeout");
    },
  };
  await confirmSubnetChanges(failing, new Map([[7, timeline()]]));
});
