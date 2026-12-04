// Migration 0118 on Postgres itself: the hash index of Ethereum.Executed
// events, kept by a statement trigger on chain.events and filled for the rows
// held before it by the writer, a slice per insert; the receipts the
// chain-core lane posts beside its events (src/chain-core-pg.ts
// writeEvmReceipts); and /evm/transactions/{hash} answered from both
// (src/evm-transactions.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { describe, test } from "vitest";
import {
  createPgChainCore,
  writeEvmReceipts,
  type ChainCoreDatabase,
  type ChainCoreRows,
} from "../src/chain-core-pg.ts";
import { loadEvmTransaction } from "../src/evm-transactions.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";

const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const BEFORE = [
  "0057_chain_core.sql",
  "0058_chain_core_reads.sql",
  "0059_chain_core_block_time.sql",
  "0064_chain_core_extrinsic_keys.sql",
  "0067_chain_core_block_headers.sql",
];
const EVM = "0118_chain_core_evm_transactions.sql";

const BASE = 9_646_240;
const T0 = Date.parse("2026-12-03T00:00:00Z");
const blockHash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
/** Transaction i's hash: 0x then 0x9f, i, and 30 bytes of i. */
const txHash = (i: number) =>
  `0x9f${i.toString(16).padStart(2, "0")}${i.toString(16).padStart(2, "0").repeat(30)}`;
const bytes = (hex: string) => Array.from(Buffer.from(hex.slice(2), "hex"));
const FROM = `0x${"e3".repeat(20)}`;
const TO = `0x${"51".repeat(20)}`;
const TOPIC = `0x${"19".repeat(32)}`;
const BLOOM = `0x${"00".repeat(255)}80`;

type HashShape = "string" | "newtype" | "bare" | "none";

/** Block BASE + i: its timestamp, one Ethereum.transact, and the events it
 * deposits (a fee Withdraw, one EVM.Log, Ethereum.Executed), the hash in the
 * shape named. */
function block(
  i: number,
  shape: HashShape,
  receipt?: { gas_used: number; logs_bloom: string },
): ChainCoreRows {
  const n = BASE + i;
  const at = T0 + i * 12_000;
  const hash = txHash(i);
  const transactionHash =
    shape === "string"
      ? hash
      : shape === "newtype"
        ? [bytes(hash)]
        : shape === "bare"
          ? bytes(hash)
          : "0x12";
  const event = (
    index: number,
    pallet: string,
    method: string,
    args: unknown,
  ) => ({
    block_number: n,
    event_index: index,
    pallet,
    method,
    args: JSON.stringify(args),
    phase: "ApplyExtrinsic",
    extrinsic_index: 1,
    observed_at: at,
  });
  return {
    blockRows: [
      {
        block_number: n,
        block_hash: blockHash(n),
        spec_version: 401,
        observed_at: at + 900,
      },
    ],
    extrinsicRows: [
      {
        block_number: n,
        extrinsic_index: 0,
        extrinsic_hash: blockHash(n * 10),
        signer: null,
        call_module: "Timestamp",
        call_function: "set",
        success: true,
        fee_tao: "0",
        tip_tao: "0",
        call_args: JSON.stringify([{ name: "now", value: at }]),
        observed_at: at,
      },
      {
        block_number: n,
        extrinsic_index: 1,
        extrinsic_hash: blockHash(n * 10 + 1),
        signer: null,
        call_module: "Ethereum",
        call_function: "transact",
        success: true,
        fee_tao: "0",
        tip_tao: "0",
        call_args: JSON.stringify([
          {
            name: "transaction",
            type: "TransactionV3",
            value: {
              name: "Legacy",
              values: [
                {
                  input: [172, 30, 93, 191],
                  nonce: [[1555 + i, 0, 0, 0]],
                  value: [[0, 0, 0, 0]],
                  action: { name: "Call", values: [[bytes(TO)]] },
                  gas_limit: [[150000, 0, 0, 0]],
                  gas_price: [[10000000000, 0, 0, 0]],
                  signature: {
                    r: [bytes(`0x${"0a".repeat(32)}`)],
                    s: [bytes(`0x${"0b".repeat(32)}`)],
                    v: 1963,
                  },
                },
              ],
            },
          },
        ]),
        observed_at: at,
      },
    ],
    chainEventRows: [
      event(0, "Balances", "Withdraw", { amount: 1 }),
      event(1, "EVM", "Log", {
        log: { address: [bytes(TO)], topics: [TOPIC], data: "0x0102" },
      }),
      event(2, "Ethereum", "Executed", {
        from: [bytes(FROM)],
        to: [bytes(TO)],
        transaction_hash: transactionHash,
        exit_reason: { name: "Succeed", values: ["Stopped"] },
        extra_data: [],
      }),
    ],
    accountEventRows: [],
    ...(receipt
      ? {
          evmReceiptRows: [
            {
              block_number: n,
              event_index: 2,
              transaction_hash: hash,
              ...receipt,
            },
          ],
        }
      : {}),
  };
}

async function fresh() {
  const db = new PGlite();
  for (const file of BEFORE) await db.exec(sql(file));
  const database: ChainCoreDatabase = {
    transaction: (callback) =>
      db.transaction((tx) =>
        callback({
          query: async (text, values = []) =>
            (await tx.query(toPositionalPlaceholders(text), values))
              .rows as never,
        }),
      ),
  };
  const core = createPgChainCore(database);
  const env = {
    NATIVE_CHAIN_READ_STORE: {
      tables: [],
      store: {
        query: async (text: string, values: unknown[] = []) =>
          (await db.query(toPositionalPlaceholders(text), values)).rows,
      },
    },
  };
  return { db, core, database, env };
}

async function indexed(db: PGlite) {
  const { rows } = await db.query<{
    hash: string;
    block_number: string;
    event_index: number;
    gas_used: string | null;
    bloom: string | null;
  }>(
    `SELECT '0x' || encode(tx_hash, 'hex') AS hash, block_number::text, event_index,
       gas_used::text, '0x' || encode(logs_bloom, 'hex') AS bloom
     FROM chain.evm_transactions ORDER BY block_number`,
  );
  return rows.map((row) => [
    row.hash,
    Number(row.block_number),
    row.event_index,
    row.gas_used === null ? null : Number(row.gas_used),
    row.bloom,
  ]);
}

const fill = async (db: PGlite) =>
  (
    await db.query<{
      first_block: string;
      last_block: string;
      pending_through: string;
    }>(
      "SELECT first_block::text, last_block::text, pending_through::text FROM chain.evm_transaction_fill",
    )
  ).rows.map((row) => [
    Number(row.first_block),
    Number(row.last_block),
    Number(row.pending_through),
  ]);

describe("migration 0118 and the receipts", () => {
  test("indexes the Executed events held before it, a slice per insert, and each later insert's own", async () => {
    const { db, core, env } = await fresh();
    // A receipt posted before the core has 0118 is no failure, and no row.
    await core.write(
      "finney",
      block(0, "string", { gas_used: 1, logs_bloom: BLOOM }),
    );
    await core.write("finney", block(1, "newtype"));
    await core.write("finney", block(2, "bare"));
    await core.write("finney", block(3, "none"));
    await db.exec(sql(EVM));

    assert.deepEqual(await fill(db), [[BASE, BASE + 3, BASE + 3]]);
    assert.deepEqual(await indexed(db), []);
    // Unindexed, a hash is pending, never a miss.
    assert.deepEqual(await loadEvmTransaction(env, txHash(1)), {
      kind: "pending",
    });

    // The next insert indexes its own hash and its receipt, then the fill's
    // one slice reaches every block held before it.
    await core.write(
      "finney",
      block(4, "string", { gas_used: 21_000, logs_bloom: BLOOM }),
    );
    assert.deepEqual(await fill(db), [[BASE, BASE + 3, BASE - 1]]);
    assert.deepEqual(await indexed(db), [
      [txHash(0), BASE, 2, null, null],
      [txHash(1), BASE + 1, 2, null, null],
      [txHash(2), BASE + 2, 2, null, null],
      [txHash(4), BASE + 4, 2, 21_000, BLOOM],
    ]);

    const answer = await loadEvmTransaction(env, txHash(4));
    assert.equal(answer.kind, "answer", JSON.stringify(answer));
    if (answer.kind !== "answer") return;
    assert.equal(answer.data.hash, txHash(4));
    assert.equal(answer.data.block_number, BASE + 4);
    assert.equal(answer.data.from, FROM);
    assert.equal(answer.data.to, TO);
    assert.equal(answer.data.status, "success");
    assert.equal(answer.data.type, "legacy");
    assert.equal(answer.data.nonce, "1559");
    assert.equal(answer.data.gas_used, 21_000);
    assert.equal(answer.data.logs_bloom, BLOOM);
    assert.deepEqual(answer.data.logs, [
      {
        index: 0,
        event_index: 1,
        address: TO,
        topics: [TOPIC],
        data: "0x0102",
      },
    ]);

    // A hash no block holds is a miss once the fill is done.
    const miss = await loadEvmTransaction(env, `0x${"77".repeat(32)}`);
    assert.equal(miss.kind, "miss");
  });

  test("a re-posted block takes its receipts, and a receipt that moves nothing writes nothing", async () => {
    const { db, core } = await fresh();
    await db.exec(sql(EVM));
    await core.write("finney", block(0, "string"));
    await core.write("finney", block(1, "string"));
    assert.deepEqual(
      (await indexed(db)).map((row) => row[3]),
      [null, null],
    );

    // The chain-repost lane's copy of a held block, now with its receipt.
    await core.write(
      "finney",
      block(0, "string", { gas_used: 50_000, logs_bloom: BLOOM }),
    );
    assert.deepEqual(await indexed(db), [
      [txHash(0), BASE, 2, 50_000, BLOOM],
      [txHash(1), BASE + 1, 2, null, null],
    ]);
    const xmin = async () =>
      (
        await db.query<{ xmin: string }>(
          "SELECT xmin::text FROM chain.evm_transactions WHERE block_number = $1",
          [BASE],
        )
      ).rows[0]!.xmin;
    const before = await xmin();
    await core.write(
      "finney",
      block(0, "string", { gas_used: 50_000, logs_bloom: BLOOM }),
    );
    assert.equal(await xmin(), before);
  });

  test("a receipt the fill has not reached inserts its row at its position, which the fill keeps", async () => {
    const { db, core, database } = await fresh();
    await core.write("finney", block(0, "string"));
    await core.write("finney", block(1, "string"));
    await db.exec(sql(EVM));
    const [receipt] = block(0, "string", {
      gas_used: 7,
      logs_bloom: BLOOM,
    }).evmReceiptRows!;
    const written = await database.transaction((tx) =>
      writeEvmReceipts(tx, "finney", [receipt!]),
    );
    assert.equal(written, 1);
    assert.deepEqual(await indexed(db), [[txHash(0), BASE, 2, 7, BLOOM]]);
    await db.query("SELECT chain.fill_evm_transactions()");
    assert.deepEqual(await fill(db), [[BASE, BASE + 1, BASE - 1]]);
    assert.deepEqual(await indexed(db), [
      [txHash(0), BASE, 2, 7, BLOOM],
      [txHash(1), BASE + 1, 2, null, null],
    ]);
  });

  test("no receipt is written that the table would refuse", async () => {
    const { db, database } = await fresh();
    await db.exec(sql(EVM));
    const receipt = {
      block_number: BASE,
      event_index: 2,
      transaction_hash: txHash(0),
      gas_used: 1,
      logs_bloom: "0x00",
    };
    await assert.rejects(
      database.transaction((tx) => writeEvmReceipts(tx, "finney", [receipt])),
      /logs_bloom must be 0x \+ 512 hex/,
    );
    await assert.rejects(
      database.transaction((tx) =>
        writeEvmReceipts(tx, "finney", [
          { ...receipt, logs_bloom: BLOOM, gas_used: -1 },
        ]),
      ),
    );
    assert.deepEqual(await indexed(db), []);
  });
});
