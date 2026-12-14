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
