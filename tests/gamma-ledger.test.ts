// The gamma ledger: the chain's spend totals and one account's gamma, read
// from the current ranges of state.gamma_spent and state.gamma_deposits
// (src/pg-gamma-ledger.ts) and served through one set of builders
// (src/gamma-ledger.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test, vi } from "vitest";

import { createPgGammaStateStore } from "../src/pg-gamma-state.ts";
import {
  createPgGammaLedgerStore,
  GAMMA_LEDGER_ROW_CAP,
} from "../src/pg-gamma-ledger.ts";
import {
  buildAccountGamma,
  buildGammaSpends,
  loadAccountGamma,
  loadGammaSpends,
} from "../src/gamma-ledger.ts";
import { selectedGammaLedgerStore } from "../src/gamma-ledger-store.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";

const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

/** A read source over PGlite, its search_path pinned to one schema. */
function source(db: PGlite, schema: string) {
  const run = <T>(text: string, values: unknown[] = []): Promise<T[]> =>
    db.transaction(async (tx) => {
      await tx.query(`SET LOCAL search_path TO pg_catalog, ${schema}, pg_temp`);
      return (await tx.query<T>(toPositionalPlaceholders(text), values)).rows;
    });
  return {
    transaction: <R>(
      callback: (tx: {
        query<T = Record<string, unknown>>(
          text: string,
          values?: unknown[],
        ): Promise<T[]>;
      }) => Promise<R>,
    ) =>
      db.transaction(async (tx) => {
        await tx.query(
          `SET LOCAL search_path TO pg_catalog, ${schema}, pg_temp`,
        );
        return callback({
          query: async <T>(text: string, values: unknown[] = []) =>
            (await tx.query<T>(toPositionalPlaceholders(text), values)).rows,
        });
      }),
    read: { query: run },
  };
}

const hex = (byte: string) => byte.repeat(32);
const key = (byte: string) =>
  encodeAccountId32(new Uint8Array(32).fill(parseInt(byte, 16)))!;
const HOT = key("22");
const OTHER_HOT = key("33");
const COLD = key("44");
const SERVICE = key("55");
const T = 1_796_000_000_000;

let db: PGlite;

beforeEach(async () => {
  db = new PGlite();
  for (const file of [
    "0060_subnet_emission_state.sql",
    "0061_subnet_commitments.sql",
    "0074_market.sql",
  ])
    await db.exec(migration(file));
});

describe("the gamma ledger store", () => {
  test("nothing is answered before the capture; then current ranges only, largest first", async () => {
    const ledger = createPgGammaLedgerStore(source(db, "state"));
    assert.equal(await ledger.spends(), null);
    assert.deepEqual(await ledger.account(hex("22")), {
      deposits: null,
      spends: null,
      depositRows: [],
      spendRows: [],
    });

    const gamma = createPgGammaStateStore(source(db, "state"));
    const first = {
      block: 100,
      observedAtMs: T,
      network: { enabled: true, oracle: SERVICE },
      deposits: [
        {
          netuid: 3,
          hotkey: HOT,
          coldkey: COLD,
          balance: "10",
          dailyCap: null,
        },
        {
          netuid: 4,
          hotkey: OTHER_HOT,
          coldkey: HOT,
          balance: "40",
          dailyCap: "9",
        },
      ],
      spent: [
        { netuid: 3, service: SERVICE, hotkey: HOT, amount: "5" },
        {
          netuid: 4,
          service: HOT,
          hotkey: OTHER_HOT,
          amount: "18446744073709551615",
        },
      ],
      services: [],
    };
    await gamma.write(first);
    // Block 102 moves one total and one balance, so a closed range exists.
    await gamma.write({
      ...first,
      block: 102,
      observedAtMs: T + 24_000,
      deposits: [{ ...first.deposits[0], balance: "7" }, first.deposits[1]],
      spent: [{ ...first.spent[0], amount: "6" }, first.spent[1]],
    });

    const spends = await ledger.spends();
    assert.deepEqual(spends, {
      observation: { block: 102, observed_at_ms: T + 24_000 },
      rows: [
        {
          netuid: 4,
          service: HOT,
          hotkey: OTHER_HOT,
          amount: "18446744073709551615",
          since_block: "100",
        },
        {
          netuid: 3,
          service: SERVICE,
          hotkey: HOT,
          amount: "6",
          since_block: "102",
        },
      ],
      count: 2,
      // The sum passes u64 and stays exact.
      total: "18446744073709551621",
    });

    const account = await ledger.account(hex("22"));
    assert.deepEqual(account.deposits, {
      block: 102,
      observed_at_ms: T + 24_000,
    });
    assert.deepEqual(account.depositRows, [
      {
        netuid: 4,
        hotkey: OTHER_HOT,
        coldkey: HOT,
        balance: "40",
        daily_cap: "9",
        since_block: "100",
        owned: true,
        held: false,
      },
      {
        netuid: 3,
        hotkey: HOT,
        coldkey: COLD,
        balance: "7",
        daily_cap: null,
        since_block: "102",
        owned: false,
        held: true,
      },
    ]);
    assert.deepEqual(
      account.spendRows.map((row) => [row.amount, row.made, row.received]),
      [
        ["18446744073709551615", false, true],
        ["6", true, false],
      ],
    );
    // A key no row names: observed, and empty.
    assert.deepEqual((await ledger.account(hex("99"))).spendRows, []);
    await assert.rejects(ledger.account("not-a-key"), TypeError);
    assert.equal(GAMMA_LEDGER_ROW_CAP, 1024);
  });

  test("an observed map with no totals answers a measured zero", async () => {
    await db.exec(
      "INSERT INTO state.observations (family, block_number, observed_at) " +
        "VALUES ('gamma_spent', 7, to_timestamp(1))",
    );
    const ledger = createPgGammaLedgerStore(source(db, "state"));
    assert.deepEqual(await ledger.spends(), {
      observation: { block: 7, observed_at_ms: 1000 },
      rows: [],
      count: 0,
      total: "0",
    });
  });
});

describe("the gamma ledger builders", () => {
  const observation = { block: 102, observed_at_ms: T };
  const spend = {
    netuid: 3,
    service: SERVICE,
    hotkey: HOT,
    amount: "6",
    since_block: "102",
  };

  test("the spends decline before a capture, and drop a row that names nothing", () => {
    assert.deepEqual(buildGammaSpends(null), {
      schema_version: 1,
      observed_block: null,
      captured_at: null,
      spend_count: null,
      total_amount: null,
      spends: [],
    });
    const built = buildGammaSpends({
      observation,
      rows: [
        spend,
        { ...spend, netuid: 70_000 },
        { ...spend, amount: "-1" },
        { ...spend, since_block: null },
        { ...spend, since_block: "-5" },
        { ...spend, service: null },
        { ...spend, hotkey: 5 },
      ],
      count: 6,
      total: "not a number",
    });
    assert.equal(built.observed_block, 102);
    assert.equal(built.captured_at, new Date(T).toISOString());
    assert.equal(built.spend_count, 6);
    assert.equal(built.total_amount, null);
    assert.deepEqual(built.spends, [{ ...spend, since_block: 102 }]);
    assert.equal(
      buildGammaSpends({ observation, rows: [], count: 0, total: "0" })
        .total_amount,
      "0",
    );
  });

  test("an account sums what it owns, spent and received; an unobserved map stays null", () => {
    assert.deepEqual(buildAccountGamma(null, HOT), {
      schema_version: 1,
      ss58: HOT,
      deposits_observed_block: null,
      spends_observed_block: null,
      captured_at: null,
      deposited: null,
      spent: null,
      received: null,
      deposits: [],
      spends: [],
    });
    const deposit = {
      netuid: 4,
      hotkey: OTHER_HOT,
      coldkey: HOT,
      balance: "18446744073709551615",
      daily_cap: "9",
      since_block: "100",
      owned: true,
      held: false,
    };
    const built = buildAccountGamma(
      {
        deposits: observation,
        spends: { block: 103, observed_at_ms: T + 12_000 },
        depositRows: [
          deposit,
          { ...deposit, owned: false, held: true, balance: "1" },
          { ...deposit, balance: "x" },
          { ...deposit, coldkey: null },
        ],
        spendRows: [
          { ...spend, made: true, received: false },
          { ...spend, amount: "4", made: false, received: true },
          { ...spend, amount: "nope", made: true },
        ],
      },
      HOT,
    );
    assert.equal(built.deposits_observed_block, 102);
    assert.equal(built.spends_observed_block, 103);
    assert.equal(built.captured_at, new Date(T + 12_000).toISOString());
    assert.equal(built.deposited, "18446744073709551615");
    assert.equal(built.spent, "6");
    assert.equal(built.received, "4");
    assert.deepEqual((built.deposits as Record<string, unknown>[])[1], {
      netuid: 4,
      hotkey: OTHER_HOT,
      coldkey: HOT,
      balance: "1",
      daily_cap: "9",
      since_block: 100,
      is_owner: false,
      is_hotkey: true,
    });
    assert.equal((built.spends as unknown[]).length, 2);

    // Deposits observed, spends not: the spend side is the decline.
    const half = buildAccountGamma(
      { deposits: observation, spends: null, depositRows: [], spendRows: [] },
      HOT,
    );
    assert.equal(half.deposited, "0");
    assert.equal(half.spent, null);
    assert.equal(half.received, null);
    assert.equal(half.captured_at, new Date(T).toISOString());
    // A stamp that is not a time is no stamp.
    assert.equal(
      buildAccountGamma(
        {
          deposits: { block: 1, observed_at_ms: 0 },
          spends: null,
          depositRows: [],
          spendRows: [],
        },
        HOT,
      ).captured_at,
      null,
    );
  });
});

describe("the gamma ledger seam", () => {
  const read = {
    deposits: null,
    spends: null,
    depositRows: [],
    spendRows: [],
  };

  test("no store, a failed read or an unreadable address is the decline", async () => {
    assert.equal(selectedGammaLedgerStore({}), null);
    assert.equal(selectedGammaLedgerStore(null), null);
    assert.throws(
      () => selectedGammaLedgerStore({ GAMMA_LEDGER_STORE: { spends() {} } }),
      TypeError,
    );
    assert.equal(await loadGammaSpends({}), null);
    assert.equal(await loadAccountGamma({}, HOT), null);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = {
      GAMMA_LEDGER_STORE: {
        spends: async () => {
          throw new Error("connection reset");
        },
        account: async () => {
          throw new Error("connection reset");
        },
      },
    };
    assert.equal(await loadGammaSpends(failing), null);
    assert.equal(await loadAccountGamma(failing, HOT), null);
    assert.equal(error.mock.calls.length, 2);
    error.mockRestore();
    const asked: string[] = [];
    const env = {
      GAMMA_LEDGER_STORE: {
        spends: async () => null,
        account: async (publicKey: string) => {
          asked.push(publicKey);
          return read;
        },
      },
    };
    assert.equal(await loadAccountGamma(env, "not-an-address"), null);
    assert.equal(await loadGammaSpends(env), null);
    assert.deepEqual(await loadAccountGamma(env, HOT), read);
    assert.deepEqual(asked, [hex("22")]);
  });
});
