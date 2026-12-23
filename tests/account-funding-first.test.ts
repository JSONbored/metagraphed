// Who funded an account first, on real SQL: PGlite with the chain core's
// migrations and its transfer spans. A span knows the block it starts in and
// not the event, so senders that share an account's first block are ordered by
// the events themselves (#14375).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, test } from "vitest";
import {
  FUNDING_FIRST_FUNDER_CAP,
  FUNDING_FIRST_SPAN_SCAN,
  FUNDING_RECIPIENT_SPAN_CAP,
  FUNDING_WINDOW_BLOCKS,
  readAccountFunding,
  readFirstFunders,
} from "../src/chain-core-account-funding.ts";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";

const FIRST = 9_701_000;
const hex = (id: number) => id.toString(16).padStart(64, "0");
const key = (id: number) =>
  encodeAccountId32(new Uint8Array(Buffer.from(hex(id), "hex")))!;
const SENDERS = [1, 2, 3, 4, 5, 6, 7];
/** Funded by every sender in one block, in one order and in the other. */
const UP = 21;
const DOWN = 22;
/** Funded by one sender a block before the others. */
const EARLY = 23;
/** Funded in one block by more senders than one read takes. */
const CROWDED = 24;
const CROWD = Array.from(
  { length: FUNDING_FIRST_SPAN_SCAN + 5 },
  (_, i) => 1000 + i,
);

/** Each block's transfers as [sender, recipient], in event order. */
const BLOCKS: [number, number][][] = [
  [[4, EARLY]],
  [
    // An account's transfer to itself is not funding.
    [UP, UP],
    [DOWN, DOWN],
    ...SENDERS.map((sender): [number, number] => [sender, UP]),
    ...SENDERS.toReversed().map((sender): [number, number] => [sender, DOWN]),
    ...SENDERS.map((sender): [number, number] => [sender, EARLY]),
  ],
  CROWD.toReversed().map((sender): [number, number] => [sender, CROWDED]),
];

/** readFirstFunders as it was one statement: the tie's block is a column of
 * another row, so the planner cannot bound the account index by it. */
const ONE_STATEMENT_SQL =
  "WITH k AS (SELECT decode(value, 'hex') AS pk " +
  "FROM jsonb_array_elements_text(?::jsonb)), " +
  "f AS MATERIALIZED (SELECT k.pk, coalesce(e.sender, s.sender) AS sender, s.first_block FROM k " +
  "LEFT JOIN chain.accounts a ON a.public_key = k.pk " +
  "LEFT JOIN LATERAL (SELECT (array_agg(t.sender ORDER BY t.first_block))[1] AS sender, " +
  "min(t.first_block) AS first_block, " +
  "count(*) > 1 AND min(t.first_block) = max(t.first_block) AS tied FROM (SELECT s.sender, s.first_block FROM chain.transfer_pair_spans s " +
  "WHERE s.network_id = ? AND s.recipient = a.account AND s.sender IS NOT NULL " +
  "AND s.sender <> a.account ORDER BY s.span, s.first_block LIMIT 2) t) s ON true " +
  "LEFT JOIN LATERAL (SELECT e.hotkey AS sender FROM chain.account_events e " +
  "WHERE s.tied AND e.network_id = ? AND e.block_number = s.first_block AND e.coldkey = a.account " +
  "AND e.hotkey IS NOT NULL AND e.hotkey <> a.account AND e.kind = ANY(chain.transfer_kinds()) " +
  "ORDER BY e.event_index LIMIT 1) e ON true), " +
  "h AS (SELECT d.sender, c.recipients FROM (SELECT DISTINCT f.sender FROM f " +
  "WHERE f.sender IS NOT NULL) d " +
  "CROSS JOIN LATERAL (SELECT count(DISTINCT x.recipient) AS recipients FROM (" +
  "SELECT y.recipient FROM chain.transfer_pair_spans y WHERE y.network_id = ? " +
  "AND y.sender = d.sender AND y.recipient IS NOT NULL AND y.recipient <> y.sender AND y.span >= ? " +
  `ORDER BY y.span DESC LIMIT ${FUNDING_RECIPIENT_SPAN_CAP}) x) c) ` +
  "SELECT encode(f.pk, 'hex') AS key, encode(fa.public_key, 'hex') AS funder, " +
  "f.first_block::text AS first_block, h.recipients::text AS recipients FROM f " +
  "LEFT JOIN chain.accounts fa ON fa.account = f.sender " +
  "LEFT JOIN h ON h.sender = f.sender";

type PlanNode = { "Relation Name"?: string; Plans?: PlanNode[] };
/** The partitions of the account index a statement's plan holds. */
async function plannedPartitions(text: string, values: unknown[]) {
  const { rows } = await db.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
    `EXPLAIN (FORMAT JSON) ${toPositionalPlaceholders(text)}`,
    values,
  );
  const names = (node: PlanNode): string[] => [
    ...(node["Relation Name"] ? [node["Relation Name"]] : []),
    ...(node.Plans ?? []).flatMap(names),
  ];
  return new Set(
    names(rows[0]!["QUERY PLAN"][0].Plan).filter((name) =>
      name.startsWith("account_events"),
    ),
  );
}

let db: PGlite;
/** The rows each statement returned, in the order they finished. */
const returned: { text: string; values: unknown[]; rows: number }[] = [];
const store = {
  query: async <T>(text: string, values: unknown[] = []) => {
    const { rows } = await db.query(toPositionalPlaceholders(text), values);
    returned.push({ text, values, rows: rows.length });
    return rows as T[];
  },
};

beforeAll(async () => {
  db = new PGlite();
  for (const file of [
    "0057_chain_core.sql",
    "0058_chain_core_reads.sql",
    "0059_chain_core_block_time.sql",
    "0064_chain_core_extrinsic_keys.sql",
    "0067_chain_core_block_headers.sql",
    "0068_chain_core_account_keys.sql",
    "0105_chain_core_transfer_pairs.sql",
  ])
    await db.exec(
      readFileSync(
        new URL(`../migrations/postgres/${file}`, import.meta.url),
        "utf8",
      ),
    );
  // The history below the fixture's blocks: partitions a plan bounded by one
  // block leaves out.
  await db.query("SELECT chain.ensure_partitions('finney', $1, $2)", [
    FIRST - 3 * 50_400,
    FIRST + BLOCKS.length,
  ]);
  const core = createPgChainCore({
    transaction: (callback) =>
      db.transaction((tx) =>
        callback({
          query: async (text, values = []) =>
            (await tx.query(toPositionalPlaceholders(text), values))
              .rows as never,
        }),
      ),
  });
  for (const [at, transfers] of BLOCKS.entries()) {
    const block_number = FIRST + at;
    const observed_at = Date.UTC(2026, 9, 2) + at * 12_000;
    await core.write("finney", {
      blockRows: [
        {
          block_number,
          block_hash: `0x${block_number.toString(16).padStart(64, "0")}`,
          spec_version: 497,
          observed_at,
        },
      ],
      extrinsicRows: [],
      chainEventRows: transfers.map((_, event_index) => ({
        block_number,
        event_index,
        pallet: "Balances",
        method: "Transfer",
        args: "[]",
        phase: "Finalization",
        extrinsic_index: null,
        observed_at,
      })),
      accountEventRows: transfers.map(([sender, recipient], event_index) => ({
        block_number,
        event_index,
        extrinsic_index: null,
        event_kind: "Transfer",
        hotkey: key(sender),
        coldkey: key(recipient),
        netuid: null,
        uid: null,
        amount_tao: "1",
        alpha_amount: null,
        observed_at,
      })),
    });
  }
  await db.exec(`
    DELETE FROM chain.coverage;
    INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
    SELECT 'finney', f, ${FIRST}, ${FIRST + BLOCKS.length - 1}
    FROM unnest(ARRAY['blocks', 'extrinsics', 'events', 'account_events']) f;`);
}, 120_000);

afterAll(async () => {
  await db?.close();
});

const EXPECTED: [number, number[]][] = [
  [UP, SENDERS],
  [DOWN, SENDERS.toReversed()],
  [EARLY, [4, 1, 2, 3, 5]],
];

describe("an account's first funders", () => {
  test("follow the order of the transfers themselves", async () => {
    for (const [account, senders] of EXPECTED) {
      const read = await readAccountFunding(store, key(account));
      assert.deepEqual(
        read?.first_funders.map((row) => row.address),
        senders.slice(0, FUNDING_FIRST_FUNDER_CAP).map(key),
      );
    }
  });

  test("a block with more senders than the scan never widens the read", async () => {
    returned.length = 0;
    const read = await readAccountFunding(store, key(CROWDED));
    const rows = (text: RegExp) =>
      returned.filter((q) => text.test(q.text)).map((q) => q.rows);
    assert.deepEqual(rows(/t\.recipient = \?::bigint/), [
      FUNDING_FIRST_SPAN_SCAN,
    ]);
    assert.deepEqual(rows(/unnest\(/), [FUNDING_FIRST_SPAN_SCAN]);
    assert.equal(read?.first_funders.length, FUNDING_FIRST_FUNDER_CAP);
    const events = read!.first_funders.map((row) => row.event_index!);
    const ordered = events.toSorted((a, b) => a - b);
    assert.deepEqual(events, ordered);

    // The read for many accounts takes the block's first event itself.
    const [first] = await readFirstFunders(
      store,
      [hex(CROWDED)],
      FIRST + BLOCKS.length - 1,
    );
    assert.equal(first!.funder, key(CROWD.at(-1)!));
  });

  test("the read for many accounts names the same first one", async () => {
    const found = await readFirstFunders(
      store,
      [...EXPECTED.map(([account]) => hex(account)), hex(99)],
      FIRST + BLOCKS.length - 1,
    );
    assert.deepEqual(
      new Map(found.map((row) => [row.address, row.funder])),
      new Map<string, string | null>([
        ...EXPECTED.map(([account, senders]): [string, string] => [
          key(account),
          key(senders[0]!),
        ]),
        [key(99), null],
      ]),
    );
  });

  test("the read for many accounts answers as its one statement did, without planning the whole account index", async () => {
    const head = FIRST + BLOCKS.length - 1;
    // Tied, untied, crowded, funded by nobody, and never seen.
    const keys = [UP, DOWN, EARLY, CROWDED, ...SENDERS, 99].map(hex);
    const before = [
      JSON.stringify(keys),
      "finney",
      "finney",
      "finney",
      Math.floor((head - FUNDING_WINDOW_BLOCKS) / 1000),
    ];
    const old = await db.query<{
      key: string;
      funder: string | null;
      first_block: string | null;
      recipients: string | null;
    }>(toPositionalPlaceholders(ONE_STATEMENT_SQL), before);
    const address = (value: string) =>
      encodeAccountId32(new Uint8Array(Buffer.from(value, "hex")))!;
    returned.length = 0;
    const found = await readFirstFunders(store, keys, head);
    const byAddress = (rows: typeof found) =>
      rows.toSorted((a, b) => (a.address < b.address ? -1 : 1));
    assert.equal(found.length, keys.length);
    assert.deepEqual(
      byAddress(found),
      byAddress(
        old.rows.map((row) => ({
          address: address(row.key),
          funder: row.funder === null ? null : address(row.funder),
          first_block:
            row.first_block === null ? null : Number(row.first_block),
          funder_recipients:
            row.recipients === null ? null : Number(row.recipients),
        })),
      ),
    );

    // The ties lie in one partition, and that is all any of its plans holds,
    // where the one statement's held every partition there is.
    const planned = new Set<string>();
    for (const { text, values } of returned)
      for (const name of await plannedPartitions(text, values))
        planned.add(name);
    assert.equal(planned.size, 1, [...planned].join(", "));
    assert.ok((await plannedPartitions(ONE_STATEMENT_SQL, before)).size >= 4);
  });

  test("the citations of one account plan its first blocks' partition alone", async () => {
    returned.length = 0;
    await readAccountFunding(store, key(UP));
    const cite = returned.find((q) => /unnest\(/.test(q.text))!;
    assert.equal((await plannedPartitions(cite.text, cite.values)).size, 1);
  });
});
