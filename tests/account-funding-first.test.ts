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
  readAccountFunding,
  readFirstFunders,
} from "../src/chain-core-account-funding.ts";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";

const FIRST = 9_701_000;
const key = (fill: number) => encodeAccountId32(new Uint8Array(32).fill(fill))!;
const hex = (fill: number) => fill.toString(16).padStart(2, "0").repeat(32);
const SENDERS = [1, 2, 3, 4, 5, 6, 7];
/** Funded by every sender in one block, in one order and in the other. */
const UP = 21;
const DOWN = 22;
/** Funded by one sender a block before the others. */
const EARLY = 23;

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
];

let db: PGlite;
const store = {
  query: async <T>(text: string, values: unknown[] = []) =>
    (await db.query(toPositionalPlaceholders(text), values)).rows as T[],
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
});
