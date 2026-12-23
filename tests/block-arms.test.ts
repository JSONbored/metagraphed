// The reads of a list of blocks in the chain's events (src/db/block-arms.ts),
// on real SQL: each against the one statement it replaced, over one fixture,
// and what each one plans.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, test } from "vitest";
import { ARMS_PER_READ, armReads } from "../src/db/block-arms.ts";
import { registrationEvidence } from "../src/db/state-registrations.ts";
import {
  confirmSubnetChanges,
  type HeldEvents,
} from "../src/db/subnet-change-evidence.ts";
import { readSubnetOpenings } from "../src/db/subnet-opening.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import type {
  SubnetTimelineRead,
  SubnetTimelineSubnetRow,
} from "../src/subnet-state-store.ts";
import { timelineEntries } from "../src/subnet-timeline.ts";

/** One partition of the events. */
const PARTITION = 50_400;
const FIRST = 190 * PARTITION;
/** More blocks than one read takes, over four partitions. */
const COUNT = ARMS_PER_READ + 4;
const steps = Array.from({ length: COUNT }, (_, i) => i);
/** A change recorded at its own block, one observed after it, and a
 * registration. */
const recorded = (i: number) => FIRST + i * 10_000;
const observed = (i: number) => recorded(i) + 500;
const registered = (i: number) => recorded(i) + 2_000;
/** Observed just past a partition's first block: its window is in two. */
const STRADDLES = FIRST + PARTITION + 5;
/** The first recorded change is below what the events cover. */
const COVERED_FROM = recorded(1) + 1;
const NO_EVENT = 4;
const NO_BLOCK = 6;
const FLOODED = 9;

const bytes = (n: number) => Array<number>(31).fill(0).concat(n);
const ss58 = (n: number) => encodeAccountId32(bytes(n))!;
const HOTKEY = 12;
/** The owners take turns: change `i` hands over from the one to the other. */
const owner = (i: number) => (i % 2 === 0 ? 11 : 13);
const swap = (i: number) => ({
  old_coldkey: [bytes(owner(i - 1))],
  new_coldkey: [bytes(owner(i))],
});

interface Read {
  text: string;
  values: unknown[];
}

/** Each read, the blocks it names, and the statement it was. */
const SITES = [
  {
    name: "the events of an observed change's window",
    is: (text: string) => text.includes("LIMIT 65)"),
    blocks: (values: unknown[]) => values.filter((_, i) => i % 3 === 0),
    span: 63,
    was:
      "SELECT w.seen::text, e.block_number::text AS block, e.event_index, e.extrinsic_index, " +
      "k.name AS method, e.args, (extract(epoch FROM b.produced_at) * 1000)::bigint::text AS ms " +
      "FROM unnest(?::bigint[]) AS w(seen) " +
      "JOIN coverage c ON c.network_id = 'finney' AND c.family = 'events' " +
      "AND c.complete_from <= GREATEST(w.seen - 63, 0) AND c.complete_through >= w.seen " +
      "JOIN event_kinds k ON k.pallet = 'SubtensorModule' AND k.name IN " +
      "('ColdkeySwapped','SubnetOwnerChanged','SubnetOwnerHotkeySet','SymbolUpdated'," +
      "'NetworkRemoved','SubnetIdentitySet','SubnetIdentityRemoved') " +
      "JOIN LATERAL (SELECT block_number, event_index, extrinsic_index, args FROM events " +
      "WHERE network_id = 'finney' AND kind = k.kind " +
      "AND block_number BETWEEN w.seen - 63 AND w.seen LIMIT 65) e ON true " +
      "JOIN blocks b ON b.network_id = 'finney' AND b.block_number = e.block_number",
  },
  {
    name: "the events of a recorded change's block",
    is: (text: string) => text.includes("AS w(seen)"),
    blocks: (values: unknown[]) => values.slice(1),
    span: 0,
    was:
      "SELECT w.seen::text, w.seen::text AS block, e.event_index, e.extrinsic_index, " +
      "k.name AS method, e.args, (extract(epoch FROM b.produced_at) * 1000)::bigint::text AS ms " +
      "FROM unnest(?::bigint[]) AS w(seen) " +
      "JOIN coverage c ON c.network_id = 'finney' AND c.family = 'events' " +
      "AND c.complete_from <= w.seen AND c.complete_through >= w.seen " +
      "JOIN blocks b ON b.network_id = 'finney' AND b.block_number = w.seen " +
      "LEFT JOIN LATERAL (SELECT kind, event_index, extrinsic_index, args FROM events " +
      "WHERE network_id = 'finney' AND block_number = w.seen AND kind = ANY(ARRAY(" +
      "SELECT kind FROM event_kinds WHERE pallet = 'SubtensorModule' AND name IN " +
      "('ColdkeySwapped','SubnetOwnerChanged','SubnetOwnerHotkeySet','SymbolUpdated')))) e ON true " +
      "LEFT JOIN event_kinds k ON k.kind = e.kind",
  },
  {
    name: "the events that added a subnet",
    is: (text: string) => text.includes("'MultisigExecuted'"),
    blocks: (values: unknown[]) => values,
    span: 0,
    was:
      "SELECT b.block_number::text AS block, '0x' || encode(b.block_hash, 'hex') AS hash, " +
      "e.event_index, e.extrinsic_index, k.name AS method, e.args " +
      "FROM blocks b JOIN events e ON e.network_id = b.network_id AND e.block_number = b.block_number " +
      "JOIN event_kinds k ON k.kind = e.kind AND (k.pallet, k.name) IN " +
      "(('SubtensorModule', 'NetworkAdded'), ('Multisig', 'MultisigExecuted')) " +
      "WHERE b.network_id = 'finney' AND b.block_number = ANY(?::bigint[]) " +
      "ORDER BY e.block_number, e.event_index",
  },
  {
    name: "a state pass's evidence of a registration",
    is: (text: string) =>
      text.startsWith("SELECT block_number::text AS block, args"),
    blocks: (values: unknown[]) => values,
    span: 0,
    was:
      "SELECT e.block_number::text AS block, e.args FROM unnest(?::bigint[]) AS w(block) " +
      "JOIN event_kinds k ON k.pallet = 'SubtensorModule' AND k.name = 'NetworkAdded' " +
      "JOIN LATERAL (SELECT block_number, args FROM events WHERE network_id = 'finney' " +
      "AND kind = k.kind AND block_number = w.block) e ON true",
  },
];

let db: PGlite;
const reads: Read[] = [];
const run = async <T>(text: string, values: unknown[] = []) =>
  (await db.query(toPositionalPlaceholders(text), values)).rows as T[];
const chain = {
  query: <T>(text: string, values: unknown[] = []) => {
    reads.push({ text, values });
    return run<T>(text, values);
  },
};
/** The same reader over the statements as they were. */
const before = {
  query: <T>(text: string, values: unknown[] = []) => {
    const site = SITES.find(({ is }) => is(text));
    return site
      ? run<T>(site.was, [site.blocks(values).map(String)])
      : run<T>(text, values);
  },
};

const row = (
  from: number,
  to: number | null,
  coldkey: number,
  registration: number,
): SubnetTimelineSubnetRow => ({
  valid_from: from,
  valid_to: to,
  registered_at_block: registration,
  owner_coldkey: ss58(coldkey),
  owner_hotkey: ss58(HOTKEY),
  token_symbol: null,
});
const read = (
  subnets: SubnetTimelineSubnetRow[],
  walk: SubnetTimelineRead["walk"] = null,
): SubnetTimelineRead => ({
  observed_block: recorded(COUNT),
  observed_ms: 1,
  walk,
  subnets,
  identities: [],
  times: {},
});
/** A subnet whose owner changed at each of the blocks. */
const changedAt = (blocks: number[]) =>
  [FIRST, ...blocks].map((from, i) =>
    row(from, blocks[i] ?? null, owner(i), FIRST),
  );
const timelines = () =>
  new Map([
    [
      7,
      read(changedAt(steps.slice(1).map(recorded)), {
        complete_from: 0,
        exact_from: 0,
        subnets_floor: recorded(COUNT),
        identities_floor: recorded(COUNT),
      }),
    ],
    [8, read(changedAt(steps.slice(1).map(observed)))],
    // Its first window lies over the other subnet's first.
    [9, read(changedAt([observed(1) + 10, STRADDLES]))],
  ]);
const registrations = () =>
  steps.map((i) =>
    row(
      registered(i),
      i + 1 < COUNT ? registered(i + 1) : null,
      11,
      registered(i),
    ),
  );

const confirm = async (source: typeof chain) => {
  const all = timelines();
  const held: HeldEvents = new Map();
  await confirmSubnetChanges(source, all, held);
  return {
    entries: [...all].map(([netuid, one]) => [netuid, timelineEntries(one)]),
    held: [...held]
      .sort(([a], [b]) => a - b)
      .map(([block, events]) => [
        block,
        events.toSorted((a, b) => a.event_index - b.event_index),
      ]),
  };
};
const open = (source: typeof chain) =>
  readSubnetOpenings(source, 7, read(registrations()));
const evidence = (source: typeof chain) =>
  registrationEvidence(
    source as never,
    source as never,
    {
      family: "subnet-history",
      subnets: registrations().map((one) => ({ ...one, netuid: 7 })),
    } as never,
  );

type PlanNode = { "Relation Name"?: string; Plans?: PlanNode[] };
/** The partitions of the events a statement's plan holds, by number. */
async function planned(text: string, values: unknown[]) {
  const [plan] = await run<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
    `EXPLAIN (FORMAT JSON) ${text}`,
    values,
  );
  const names = (node: PlanNode): string[] => [
    ...(node["Relation Name"] ? [node["Relation Name"]] : []),
    ...(node.Plans ?? []).flatMap(names),
  ];
  const held = names(plan!["QUERY PLAN"][0].Plan).flatMap((name) => {
    const found = /^events_finney_(\d+)$/.exec(name);
    return found ? [Number(found[1])] : [];
  });
  return [...new Set(held)].sort((a, b) => a - b);
}

beforeAll(async () => {
  db = new PGlite();
  for (const file of ["0057_chain_core.sql", "0058_chain_core_reads.sql"])
    await db.exec(
      readFileSync(
        new URL(`../migrations/postgres/${file}`, import.meta.url),
        "utf8",
      ),
    );
  // Older history too: partitions no block read here is in.
  await db.exec(`
    SET search_path TO chain;
    SELECT chain.ensure_partitions('finney', ${FIRST - 6 * PARTITION}, ${recorded(COUNT)});
    INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
      VALUES ('finney', 'events', ${COVERED_FROM}, ${recorded(COUNT)});`);
  const header = (block: number) =>
    run(
      "INSERT INTO chain.blocks VALUES ('finney', ?, decode(?, 'hex'), 602, to_timestamp(?), 1, 1, 0, 0, now()) ON CONFLICT DO NOTHING",
      [block, block.toString(16).padStart(64, "0"), block],
    );
  const event = async (
    block: number,
    index: number,
    name: string,
    args: unknown,
    extrinsic: number | null = 1,
    pallet = "SubtensorModule",
  ) => {
    await header(block);
    await run(
      "INSERT INTO chain.event_kinds (pallet, name) VALUES (?, ?) ON CONFLICT DO NOTHING",
      [pallet, name],
    );
    await run(
      "INSERT INTO chain.events SELECT 'finney', ?::bigint, ?::int, kind, ?::smallint, ?::int, ?::jsonb " +
        "FROM chain.event_kinds WHERE pallet = ? AND name = ?",
      [
        block,
        index,
        extrinsic === null ? 2 : 1,
        extrinsic,
        JSON.stringify(args),
        pallet,
        name,
      ],
    );
  };
  for (const i of steps.slice(1)) {
    // Another kind's event beside every one that is read.
    await event(observed(i) - 5, 1, "StakeAdded", [[7]]);
    await event(observed(i) - 5, 2, "ColdkeySwapped", swap(i));
    if (i === NO_BLOCK) continue;
    await event(recorded(i), 1, "StakeAdded", [[7]]);
    if (i === NO_EVENT) continue;
    if (i === 2) {
      await event(recorded(i), 4, "SubnetOwnerChanged", {
        netuid: [7],
        ...swap(i),
      });
      await event(recorded(i), 3, "SubnetOwnerHotkeySet", [
        [7],
        [bytes(HOTKEY)],
      ]);
    } else await event(recorded(i), 3, "ColdkeySwapped", swap(i), null);
  }
  await event(STRADDLES - 15, 1, "ColdkeySwapped", swap(2));
  // Neither kind alone fills the window's read; the two together do.
  for (let index = 0; index < 80; index += 1)
    await event(
      observed(FLOODED) - 6,
      index,
      index < 40 ? "SymbolUpdated" : "SubnetIdentitySet",
      [[99]],
    );
  for (const i of steps) {
    await event(registered(i), 2, "StakeAdded", [[7]]);
    if (i !== NO_EVENT)
      await event(
        registered(i),
        9,
        "NetworkAdded",
        [i % 2 ? 7 : [7], 1],
        i % 2 ? 1 : null,
      );
    if (i % 3 === 0)
      await event(
        registered(i),
        10,
        "MultisigExecuted",
        { multisig: [bytes(11)] },
        1,
        "Multisig",
      );
  }
}, 120_000);

afterAll(async () => {
  await db?.close();
});

beforeEach(() => {
  reads.length = 0;
});

test("each change is confirmed as the joined statements confirmed it", async () => {
  const now = await confirm(chain);
  assert.deepEqual(now, await confirm(before));
  const unmatched = now.entries.map(([, entries]) =>
    (entries as ReturnType<typeof timelineEntries>)
      .filter((entry) => entry.cause === "unmatched")
      .map((entry) => entry.block_number),
  );
  assert.deepEqual(unmatched, [
    // Not covered, no such event, no such block.
    [recorded(1), recorded(NO_EVENT), recorded(NO_BLOCK)],
    [observed(FLOODED)],
    [],
  ]);
  // "None" is kept for the covered block alone.
  const held = new Map(now.held as [number, unknown[]][]);
  assert.deepEqual(held.get(recorded(NO_EVENT)), []);
  assert.equal(held.has(recorded(1)), false);
  assert.equal(held.has(recorded(NO_BLOCK)), false);
});

test("each registration opens as the joined statement opened it", async () => {
  const now = await open(chain);
  assert.deepEqual(now, await open(before));
  assert.equal(now.length, COUNT);
  assert.deepEqual(
    now.flatMap((one, i) => (one.status === "not-held" ? [i] : [])),
    [NO_EVENT],
  );
});

test("a state pass finds the registrations the joined statement found", async () => {
  const now = await evidence(chain);
  assert.deepEqual(now, await evidence(before));
  // The first row follows none, so its block is not asked for.
  assert.equal(now.read.size, COUNT - 1);
  assert.equal(now.added.size, COUNT - 2);
});

test("each read plans its own blocks' partitions alone", async () => {
  await confirm(chain);
  await open(chain);
  await evidence(chain);
  for (const { name, is, blocks, span, was } of SITES) {
    const own = reads.filter(({ text }) => is(text));
    assert.equal(own.length, 2, name);
    for (const { text, values } of own) {
      const expected = new Set(
        blocks(values)
          .map(Number)
          .flatMap((block) => [block - span, block])
          .map((block) => Math.floor(block / PARTITION)),
      );
      assert.deepEqual(
        await planned(text, values),
        [...expected].sort((a, b) => a - b),
        name,
      );
    }
    // The joined statement planned the older partitions as well.
    const all = await planned(was, [blocks(own[0]!.values).map(String)]);
    assert.ok(all.includes(FIRST / PARTITION - 6), `${name}: ${all.join()}`);
  }
});

test("a block named twice is read once, and none reads nothing", () => {
  assert.deepEqual(armReads([5, 6, 5]), [[5, 6]]);
  assert.deepEqual(armReads([]), []);
});
