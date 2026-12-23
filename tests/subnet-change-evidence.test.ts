import assert from "node:assert/strict";
import { test } from "vitest";
import { confirmSubnetChanges } from "../src/db/subnet-change-evidence.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { buildSubnetOwnershipHistory } from "../src/subnet-ownership-history.ts";
import type { SubnetTimelineRead } from "../src/subnet-state-store.ts";
import { timelineEntries } from "../src/subnet-timeline.ts";

const bytes = Array(32).fill(1);
const hotkey = encodeAccountId32(bytes)!;
const subnet = {
  registered_at_block: 146,
  owner_coldkey: "A",
  owner_hotkey: "X",
  token_symbol: "a",
};

function history(): SubnetTimelineRead {
  return {
    walk: null,
    times: {},
    observed_block: 250,
    observed_ms: 5000,
    subnets: [
      { ...subnet, valid_from: 150, valid_to: 200 },
      {
        ...subnet,
        owner_hotkey: hotkey,
        token_symbol: "b",
        valid_from: 200,
        valid_to: 250,
      },
    ],
    identities: [
      {
        valid_from: 150,
        valid_to: 200,
        fields: { subnet_name: "one" },
      },
    ],
  };
}

function event(method: string, args: unknown, seen = 200, block = seen - 5) {
  return { method, args, block, seen, ms: block * 12, event_index: 1 };
}

async function resolve(rows: unknown[], read = history()) {
  await confirmSubnetChanges(
    { query: async <T>() => rows as T[] },
    new Map([[7, read]]),
  );
  return timelineEntries(read)
    .filter((entry) => entry.event_method)
    .map((entry) => [entry.kind, entry.block_number]);
}

const symbol = event("SymbolUpdated", { netuid: [7], symbol: [98] });
const hot = event("SubnetOwnerHotkeySet", [[7], [bytes]]);
const keys = { old_coldkey: "A", new_coldkey: "B" };

test("separate exact boundaries for hotkey, symbol, removal and deregistration", async () => {
  assert.deepEqual(
    await resolve([
      symbol,
      hot,
      event("NetworkRemoved", [[7]], 250),
      event("SubnetIdentityRemoved", [[7]]),
      event("SubnetIdentitySet", [[7]], 200, 150),
    ]),
    [
      ["owner_changed", 195],
      ["token_changed", 195],
      ["identity_changed", 195],
      ["deregistered", 245],
    ],
  );
});

test("ambiguous, stale, malformed or contradictory evidence stays observed", async () => {
  assert.deepEqual(
    await resolve([
      hot,
      hot,
      symbol,
      event("SymbolUpdated", { netuid: 7, symbol: [97] }),
      event("SubnetIdentitySet", [[7]]),
      event("NetworkRemoved", [[8]], 250),
    ]),
    [],
  );
  for (const candidate of [
    event("SubnetOwnerHotkeySet", [[7]]),
    event("SubnetOwnerHotkeySet", { netuid: 7 }),
    event("SubnetOwnerHotkeySet", [[7], []]),
    event("SubnetOwnerHotkeySet", [[7], [[0]]]),
    event("SubnetOwnerChanged", { netuid: 7, ...keys }),
    event("ColdkeySwapped", null),
    event("ColdkeySwapped", { ...keys, old_coldkey: "Z" }),
    event("SymbolUpdated", { netuid: 7, symbol: [99] }),
    event("SymbolUpdated", { netuid: 7 }),
    event("SubnetIdentityRemoved", [[7]], 150, 146),
    event("SubnetIdentitySet", [[7]], 150, 145),
    { ...symbol, ms: null },
  ])
    assert.deepEqual(await resolve([candidate]), []);
  assert.deepEqual(await resolve(Array(65).fill(symbol)), []);
});

test("a coldkey change requires both keys and does not prove a hotkey change", async () => {
  const read = history();
  read.subnets[1]!.owner_coldkey = "B";
  assert.deepEqual(
    await resolve([event("ColdkeySwapped", keys), hot], read),
    [],
  );
  assert.deepEqual(await resolve([event("ColdkeySwapped", keys)], read), []);
  assert.deepEqual(await resolve([hot], read), []);
  assert.deepEqual(
    await resolve([event("SubnetOwnerChanged", { netuid: 7, ...keys })], read),
    [["owner_changed", 195]],
  );
});

test("a reassignment's hotkey and owner events are one change, in that order", async () => {
  const changed = { netuid: [7], ...keys };
  const at = (
    method: string,
    args: unknown,
    event_index: number,
    block = 195,
  ) => ({
    ...event(method, args, 200, block),
    event_index,
    extrinsic_index: null,
  });
  const read = () => {
    const one = history();
    one.subnets[1]!.owner_coldkey = "B";
    one.subnets[1]!.token_symbol = "a";
    return one;
  };
  const set = at("SubnetOwnerHotkeySet", [[7], [bytes]], 209);
  const one = read();
  assert.deepEqual(
    await resolve([at("SubnetOwnerChanged", changed, 210), set], one),
    [["owner_changed", 195]],
  );
  const [entry] = timelineEntries(one).filter((row) => row.event_method);
  assert.equal(entry!.cause, "owner-reassigned");
  assert.equal(entry!.event_index, 210);
  assert.equal(entry!.extrinsic_index, null);
  assert.equal(entry!.first_observed_block, 200);
  for (const pair of [
    // The owner event first, another block, another hotkey, the same event twice.
    [at("SubnetOwnerChanged", changed, 208), set],
    [at("SubnetOwnerChanged", changed, 1, 196), set],
    [
      at("SubnetOwnerChanged", changed, 210),
      at("SubnetOwnerHotkeySet", [[7], [Array(32).fill(9)]], 209),
    ],
    [
      at("SubnetOwnerChanged", changed, 210),
      at("SubnetOwnerChanged", changed, 211),
    ],
  ]) {
    const unmatched = read();
    assert.deepEqual(await resolve(pair, unmatched), []);
    assert.equal(
      timelineEntries(unmatched).find((row) => row.kind === "owner_changed")!
        .cause,
      "unmatched",
    );
  }
  // At a block the walk recorded, outside any extrinsic.
  const walked = read();
  walked.walk = {
    complete_from: 0,
    exact_from: 0,
    subnets_floor: 300,
    identities_floor: 300,
  };
  assert.deepEqual(
    await resolve(
      [
        at("SubnetOwnerHotkeySet", [[7], [bytes]], 209, 200),
        at("SubnetOwnerChanged", changed, 210, 200),
      ],
      walked,
    ),
    [["owner_changed", 200]],
  );
  const [recorded] = timelineEntries(walked).filter((row) => row.event_method);
  assert.equal(recorded!.cause, "owner-reassigned");
  assert.equal(recorded!.event_index, 210);
  assert.equal(recorded!.extrinsic_index, null);
  assert.equal(recorded!.first_observed_block, undefined);
});

test("a missing event source leaves the state answer unchanged", async () => {
  const read = history();
  const prior = timelineEntries(read);
  await confirmSubnetChanges(
    {
      async query() {
        throw new Error("event timeout");
      },
    },
    new Map([[7, read]]),
  );
  assert.deepEqual(timelineEntries(read), prior);
});

test("a later confirmed transfer can repeat a pair in the contest stream", () => {
  const observations = [
    { owner_coldkey: "A" },
    {
      owner_coldkey: "B",
      event_method: "SubnetOwnerChanged",
      block_number: 50,
      captured_at: 600,
    },
  ];
  const change = {
    block_number: 50,
    observed_at: 600,
    args: { netuid: 7, ...keys },
  };
  const history = (events: (typeof change)[]) =>
    buildSubnetOwnershipHistory(events, 7, { observations }).ownership_changes;
  const result = history([change]);
  assert.deepEqual(history([]), result);
  assert.deepEqual(
    history([{ ...change, block_number: 10 }, change]),
    history([{ ...change, block_number: 10 }]),
  );
});
