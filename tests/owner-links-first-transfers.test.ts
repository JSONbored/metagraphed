// An owner's funding paths cited to their first transfers, on real SQL: the
// read by constant block (src/db/state-owner-links.ts) against the one
// statement it replaced, over one fixture, and what each one plans.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, test } from "vitest";
import {
  OWNER_LINK_CITED_BLOCKS_PER_READ,
  readFirstTransfers,
} from "../src/db/state-owner-links.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";

/** One partition of the account index. */
const PARTITION = 50_400;
const FIRST = 190 * PARTITION;
/** The owner and another sender, then the recipients. */
const OWNER = 1;
const OTHER = 2;
const RECIPIENTS = Array.from({ length: 40 }, (_, i) => 3 + i);
/** Two recipients a block, over more blocks than one read takes. */
const BLOCKS = RECIPIENTS.length / 2;
const blockOf = (recipient: number) =>
  FIRST + ((recipient - 3) % BLOCKS) * 10_000;
/** A path whose transfer is not in its block. */
const UNFOUND = 7;
const PATHS = RECIPIENTS.map((recipient) => ({
  recipient_id: String(recipient),
  first_block: String(blockOf(recipient)),
}));

/** The read as it was one statement: the block is a joined column. */
const ONE_STATEMENT_SQL =
  "SELECT k.recipient::text AS recipient_id, e.event_index, " +
  "(extract(epoch FROM b.produced_at) * 1000)::bigint::text AS produced " +
  "FROM unnest(?::bigint[], ?::bigint[]) AS k(recipient, block) " +
  "LEFT JOIN LATERAL (SELECT e.event_index FROM chain.account_events e " +
  "WHERE e.network_id = ? AND e.block_number = k.block AND e.hotkey = ?::bigint " +
  "AND e.coldkey = k.recipient AND e.kind = ANY(chain.transfer_kinds()) " +
  "ORDER BY e.event_index LIMIT 1) e ON true " +
  "LEFT JOIN chain.blocks b ON b.network_id = ? AND b.block_number = k.block";
const ONE_STATEMENT_VALUES = [
  PATHS.map((path) => path.recipient_id),
  PATHS.map((path) => path.first_block),
  "finney",
  String(OWNER),
  "finney",
];

let db: PGlite;
const reads: { text: string; values: unknown[] }[] = [];
const chain = {
  query: async <T>(text: string, values: unknown[] = []) => {
    reads.push({ text, values });
    return (await db.query(toPositionalPlaceholders(text), values)).rows as T[];
  },
};

type PlanNode = { "Relation Name"?: string; Plans?: PlanNode[] };
/** The partitions of the account index a statement's plan holds, by number. */
async function planned(text: string, values: unknown[]) {
  const { rows } = await db.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
    `EXPLAIN (FORMAT JSON) ${toPositionalPlaceholders(text)}`,
    values,
  );
  const names = (node: PlanNode): string[] => [
    ...(node["Relation Name"] ? [node["Relation Name"]] : []),
    ...(node.Plans ?? []).flatMap(names),
  ];
  const held = names(rows[0]!["QUERY PLAN"][0].Plan).flatMap((name) => {
    const found = /^account_events_finney_(\d+)$/.exec(name);
    return found ? [Number(found[1])] : [];
  });
  return [...new Set(held)].sort((a, b) => a - b);
}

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
  // Older history too: partitions no path's block is in.
  await db.exec(`
    SELECT chain.ensure_partitions('finney', ${FIRST - 6 * PARTITION}, ${FIRST + BLOCKS * 10_000});
    INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
    SELECT decode(lpad(to_hex(g), 64, '0'), 'hex'), '5' || translate(lpad(g::text, 47, 'A'), '0', 'z'), 'finney', 0
    FROM generate_series(1, ${RECIPIENTS.at(-1)}) g ORDER BY g;
    INSERT INTO chain.event_kinds (pallet, name) VALUES ('Balances', 'Transfer'), ('SubtensorModule', 'StakeAdded');
    INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
      produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
    SELECT 'finney', ${FIRST} + g * 10000, decode(lpad(to_hex(g + 1), 64, '0'), 'hex'), 497,
      CASE WHEN g = 3 THEN NULL ELSE to_timestamp(1796000000 + g * 120000) END, 0, 100, 0, 0, now()
    FROM generate_series(0, ${BLOCKS - 1}) g;`);
  const event = (recipient: number, at: number, name: string, from: number) =>
    db.query(
      "INSERT INTO chain.account_events (network_id, block_number, event_index, kind, hotkey, coldkey, amount_rao) " +
        "SELECT 'finney', $1, $2, kind, $3, $4, 1 FROM chain.event_kinds WHERE name = $5",
      [blockOf(recipient), at, from, recipient, name],
    );
  for (const recipient of RECIPIENTS) {
    const at = recipient * 5;
    // Another sender's transfer and the owner's own stake event come first.
    await event(recipient, at, "Transfer", OTHER);
    await event(recipient, at + 1, "StakeAdded", OWNER);
    if (recipient === UNFOUND) continue;
    await event(recipient, at + 3, "Transfer", OWNER);
    await event(recipient, at + 2, "Transfer", OWNER);
  }
}, 120_000);

afterAll(async () => {
  await db?.close();
});

test("each path is cited as the one statement cited it", async () => {
  reads.length = 0;
  const found = await readFirstTransfers(chain, String(OWNER), PATHS);
  const { rows } = await db.query<(typeof found)[number]>(
    toPositionalPlaceholders(ONE_STATEMENT_SQL),
    ONE_STATEMENT_VALUES,
  );
  const byRecipient = (cited: typeof found) =>
    cited.toSorted((a, b) => Number(a.recipient_id) - Number(b.recipient_id));
  assert.equal(found.length, PATHS.length);
  assert.deepEqual(byRecipient(found), byRecipient(rows));
  const cited = new Map(found.map((row) => [row.recipient_id, row]));
  assert.equal(cited.get("3")!.event_index, 17);
  assert.equal(cited.get(String(UNFOUND))!.event_index, null);
  // A block with no time of its own still cites its event.
  assert.equal(cited.get("6")!.produced, null);
  assert.equal(cited.get("6")!.event_index, 32);
  assert.equal(
    reads.length,
    Math.ceil(BLOCKS / OWNER_LINK_CITED_BLOCKS_PER_READ),
  );
});

test("each read plans its own blocks' partitions alone", async () => {
  reads.length = 0;
  await readFirstTransfers(chain, String(OWNER), PATHS);
  for (const { text, values } of reads) {
    const blocks = values[1] as string[];
    const own = new Set(blocks.map((b) => Math.floor(Number(b) / PARTITION)));
    assert.deepEqual(
      await planned(text, values),
      [...own].sort((a, b) => a - b),
    );
  }
  // The one statement planned the older partitions as well.
  const all = await planned(ONE_STATEMENT_SQL, ONE_STATEMENT_VALUES);
  assert.ok(all.includes(FIRST / PARTITION - 6), all.join(", "));
});

test("no path reads nothing", async () => {
  reads.length = 0;
  assert.deepEqual(await readFirstTransfers(chain, String(OWNER), []), []);
  assert.equal(reads.length, 0);
});
