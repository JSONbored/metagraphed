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
  GAMMA_BALANCE_EVENT_CAP,
  GAMMA_LEDGER_ROW_CAP,
} from "../src/pg-gamma-ledger.ts";
import {
  buildAccountGamma,
  buildGammaBalanceHistory,
  buildGammaDepositHistory,
  buildGammaSpends,
  loadAccountGamma,
  loadGammaBalanceHistory,
  loadGammaDepositHistory,
  loadGammaSpends,
} from "../src/gamma-ledger.ts";
import { selectedGammaLedgerStore } from "../src/gamma-ledger-store.ts";
import { StateSyncSchema } from "../schemas-src/state-sync.ts";
import { createPgStateSyncStore } from "../src/db/state-sync.ts";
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
    "0070_state_subnets_and_stake.sql",
    "0073_state_chain_census.sql",
    "0074_market.sql",
    "0089_state_param_scopes.sql",
  ])
    await db.exec(migration(file));
});

describe("the gamma ledger store", () => {
  test("nothing is answered before the capture; then current ranges only, largest first", async () => {
    const ledger = createPgGammaLedgerStore(
      source(db, "state"),
      source(db, "state"),
    );
    assert.equal(await ledger.spends(), null);
    assert.deepEqual(await ledger.account(hex("22")), {
      deposits: null,
      spends: null,
      depositRows: [],
      spendRows: [],
      balances: null,
      balanceRows: [],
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

  test("balances are the census's newest pass of each current subnet", async () => {
    const ledger = createPgGammaLedgerStore(
      source(db, "state"),
      source(db, "state"),
    );
    const census = createPgStateSyncStore(source(db, "state"), {
      query: async <T>() => [] as T[],
    });
    const pass = (block: number, subnets: [number, string[], string[]][]) =>
      census.write(
        StateSyncSchema.parse({
          family: "subnet-accounts",
          block_number: block,
          block_hash: `0x${"ab".repeat(32)}`,
          block_time: T + block * 12_000,
          chunk: { index: 0, count: 1 },
          range: { from: null, to: null },
          subnets: subnets.map(([netuid, accounts, values]) => ({
            netuid,
            epoch_block: block - 1,
            items: [
              {
                name: "gamma_balances",
                kind: "u64",
                accounts: accounts.map((byte) => `0x${hex(byte)}`),
                values,
              },
            ],
          })),
        }),
      );
    // Subnets 3 and 4 are current; 5 was dissolved, and its last pass stays.
    await db.exec(
      "INSERT INTO state.subnets (netuid, valid_from, valid_to, registered_at_block, owner_hotkey, owner_coldkey) " +
        "VALUES (3, 1, NULL, 1, decode(repeat('01', 32), 'hex'), decode(repeat('01', 32), 'hex')), " +
        "(4, 1, NULL, 1, decode(repeat('01', 32), 'hex'), decode(repeat('01', 32), 'hex')), " +
        "(5, 1, 50, 1, decode(repeat('01', 32), 'hex'), decode(repeat('01', 32), 'hex'))",
    );
    await pass(200, [
      [3, ["44", "22"], ["70", "5"]],
      [4, ["44"], ["30"]],
      [5, ["44"], ["999"]],
    ]);
    // A later pass of subnet 3 alone: 22's balance is gone, 44's grew.
    await pass(300, [[3, ["44"], ["80"]]]);
    const account = await ledger.account(hex("44"));
    assert.equal(account.balances?.block, 300);
    assert.deepEqual(account.balanceRows, [
      { netuid: 3, balance: "80", observed_block: "300" },
      { netuid: 4, balance: "30", observed_block: "200" },
    ]);
    assert.deepEqual((await ledger.account(hex("22"))).balanceRows, []);
    assert.deepEqual(buildAccountGamma(account, COLD).balances, [
      { netuid: 3, balance: "80", observed_block: 300 },
      { netuid: 4, balance: "30", observed_block: 200 },
    ]);
    assert.equal(buildAccountGamma(account, COLD).balance, "110");
  });

  test("an observed map with no totals answers a measured zero", async () => {
    await db.exec(
      "INSERT INTO state.observations (family, block_number, observed_at) " +
        "VALUES ('gamma_spent', 7, to_timestamp(1))",
    );
    const ledger = createPgGammaLedgerStore(
      source(db, "state"),
      source(db, "state"),
    );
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
      balances_observed_block: null,
      captured_at: null,
      deposited: null,
      spent: null,
      received: null,
      balance: null,
      deposits: [],
      spends: [],
      balances: [],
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
        balances: null,
        balanceRows: [],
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
      {
        deposits: observation,
        spends: null,
        depositRows: [],
        spendRows: [],
        balances: null,
        balanceRows: [],
      },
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
          balances: null,
          balanceRows: [],
        },
        HOT,
      ).captured_at,
      null,
    );
  });
});

describe("an account's gamma balances", () => {
  test("each balance names its subnet, amount and block, or is dropped", () => {
    const good = { netuid: 3, balance: "7", observed_block: "120" };
    const built = buildAccountGamma(
      {
        deposits: null,
        spends: null,
        depositRows: [],
        spendRows: [],
        balances: { block: 120, observed_at_ms: 1_796_000_000_000 },
        balanceRows: [
          good,
          { ...good, netuid: "x" },
          { ...good, balance: "-1" },
          { ...good, observed_block: "x" },
        ],
      },
      HOT,
    );
    assert.equal(built.balances_observed_block, 120);
    assert.equal(built.balance, "7");
    assert.deepEqual(built.balances, [
      { netuid: 3, balance: "7", observed_block: 120 },
    ]);
  });
});

describe("a subnet's gamma balance history", () => {
  const event = (
    block: number,
    day: string,
    method: string,
    amount: string,
    from_balance: boolean,
    to_balance: boolean,
    account = "aa",
    counterparty: string | null = "bb",
  ) => ({
    block: String(block),
    day,
    method,
    account,
    counterparty,
    amount,
    from_balance,
    to_balance,
  });

  test("each day carries the total and holders after its last movement", () => {
    assert.equal(buildGammaBalanceHistory(null), null);
    assert.deepEqual(
      buildGammaBalanceHistory({ through_block: 9, events: [] }),
      { through_block: 9, days: [] },
    );
    const built = buildGammaBalanceHistory({
      through_block: 400,
      events: [
        event(
          100,
          "2026-12-01",
          "GammaWithdrawn",
          "18446744073709551615",
          false,
          true,
        ),
        event(110, "2026-12-01", "GammaTransferred", "15", true, true),
        event(
          300,
          "2026-12-03",
          "GammaDeposited",
          "18446744073709551600",
          true,
          false,
        ),
        // Deposit to deposit: no balance moves, the day is still a point.
        event(390, "2026-12-04", "GammaTransferred", "5", false, false),
      ],
    });
    assert.deepEqual(built, {
      through_block: 400,
      days: [
        {
          day: "2026-12-01",
          total: "18446744073709551615",
          holders: 2,
          last_block: 110,
        },
        { day: "2026-12-03", total: "15", holders: 1, last_block: 300 },
        { day: "2026-12-04", total: "15", holders: 1, last_block: 390 },
      ],
    });
  });

  test("movements that do not sum to a balance are the decline", () => {
    // A debit from a balance no event filled: part of the history is missing.
    assert.equal(
      buildGammaBalanceHistory({
        through_block: 2,
        events: [event(1, "2026-12-01", "GammaDeposited", "1", true, false)],
      }),
      null,
    );
    assert.equal(
      buildGammaBalanceHistory({
        through_block: 2,
        events: [event(1, "2026-12-01", "GammaWithdrawn", "-1", false, true)],
      }),
      null,
    );
    // A transfer into a balance that names no account.
    assert.equal(
      buildGammaBalanceHistory({
        through_block: 2,
        events: [
          event(
            1,
            "2026-12-01",
            "GammaTransferred",
            "1",
            false,
            true,
            "aa",
            null,
          ),
        ],
      }),
      null,
    );
  });
});

describe("a subnet's gamma deposit history", () => {
  const seed = (hotkey: string, coldkey: string, balance: string) => ({
    netuid: 3,
    hotkey,
    coldkey,
    balance,
  });
  const event = (
    block: number,
    method: string,
    account: string,
    counterparty: string | null,
    amount: string | null,
    hotkeys: { origin?: string; destination?: string } = {},
  ) => ({
    block: String(block),
    day: "2026-12-04",
    method,
    account,
    counterparty,
    amount,
    origin_hotkey: hotkeys.origin ?? null,
    destination_hotkey: hotkeys.destination ?? null,
  });
  const read = (events: Record<string, unknown>[]) => ({
    seed_block: 100,
    seed_day: "2026-12-03",
    through_block: 200,
    seed: [seed("h1", "c1", "50"), seed("h2", "c2", "0")],
    events,
  });

  test("the seed's day, then each day's total and depositors", () => {
    assert.equal(buildGammaDepositHistory(null), null);
    assert.deepEqual(buildGammaDepositHistory(read([])), {
      seed_block: 100,
      through_block: 200,
      // h2's empty deposit is no depositor.
      days: [
        { day: "2026-12-03", total: "50", depositors: 1, last_block: 100 },
      ],
    });
    const built = buildGammaDepositHistory(
      read([
        // An emission mint opens c3's deposit at h3.
        event(150, "GammaEmissionMinted", "c3", "h3", "18446744073709551615"),
        event(151, "GammaDeposited", "c2", "h2", "7"),
        event(152, "GammaWithdrawn", "c1", "h1", "50"),
        event(153, "GammaDepositClosed", "c1", "h1", null),
        // A close of a deposit the seed never held moves nothing.
        event(154, "GammaDepositClosed", "c9", "h9", null),
      ]),
    );
    assert.deepEqual(built?.days, [
      { day: "2026-12-03", total: "50", depositors: 1, last_block: 100 },
      {
        day: "2026-12-04",
        total: "18446744073709551622",
        depositors: 2,
        last_block: 154,
      },
    ]);
  });

  test("events that do not sum onto the seed are the decline", () => {
    for (const events of [
      // A spend from a deposit holding less.
      [event(150, "GammaSpent", "h1", "service", "51")],
      // A deposit closed while it still held gamma.
      [event(150, "GammaDepositClosed", "c1", "h1", null)],
      // A move out of a deposit the seed never held.
      [event(150, "GammaMoved", "c9", "h1", "1", { origin: "h9" })],
      // An amount that is not a u64, and a kind that moves no deposit.
      [event(150, "GammaMinted", "c1", "h1", "-1")],
      [event(150, "GammaSpendSkipped", "h1", "x", "1")],
      // An event with no block, or no day.
      [{ ...event(150, "GammaMinted", "c1", "h1", "1"), block: "x" }],
      [{ ...event(150, "GammaMinted", "c1", "h1", "1"), day: null }],
      // A move that names no origin deposit.
      [event(150, "GammaMoved", "c1", "h2", "1")],
      // Gamma into a deposit whose owner no event or seed row names.
      [event(150, "GammaTransferred", "c1", null, "1", { destination: "h5" })],
    ])
      assert.equal(buildGammaDepositHistory(read(events)), null);
    // A seed row with no balance, hotkey or owner is no seed.
    for (const row of [
      seed("h1", "c1", "x"),
      { ...seed("h1", "c1", "1"), hotkey: null },
      { ...seed("h1", "c1", "1"), coldkey: null },
    ])
      assert.equal(
        buildGammaDepositHistory({ ...read([]), seed: [row] }),
        null,
      );
  });

  // Measured on the archive (MET-7365): GammaDeposits at 9,638,795 (215
  // keys), every deposit-moving event in the blocks after it through
  // 9,645,416, and GammaDeposits at 9,645,416 (321 keys), as the relations feed
  // would hold them. No event falls in the seed block itself.
  test("the archive's seed plus its events is its storage at the head", () => {
    type Fixture = {
      seed_block: number;
      head_block: number;
      seed_day: string;
      accounts: string[];
      seed: [number, number, number, string][];
      head: [number, number, number, string][];
      events: [
        number,
        string,
        string,
        number,
        number,
        number,
        string | null,
        number | null,
        number | null,
      ][];
    };
    const fixture = JSON.parse(
      readFileSync(
        new URL(
          "./fixtures/gamma-deposit-reconciliation.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as Fixture;
    const key = (index: number | null) =>
      index === null ? null : fixture.accounts[index]!;
    const head = new Map<number, { total: bigint; owners: Set<string> }>();
    for (const [netuid, , coldkey, balance] of fixture.head) {
      const subnet = head.get(netuid) ?? { total: 0n, owners: new Set() };
      subnet.total += BigInt(balance);
      if (BigInt(balance) > 0n) subnet.owners.add(key(coldkey)!);
      head.set(netuid, subnet);
    }
    assert.equal(fixture.head.length, 321);
    const netuids = new Set([
      ...fixture.seed.map(([netuid]) => netuid),
      ...head.keys(),
    ]);
    for (const netuid of netuids) {
      const history = buildGammaDepositHistory({
        seed_block: fixture.seed_block,
        seed_day: fixture.seed_day,
        through_block: fixture.head_block,
        seed: fixture.seed
          .filter((row) => row[0] === netuid)
          .map(([, hotkey, coldkey, balance]) => ({
            netuid,
            hotkey: key(hotkey),
            coldkey: key(coldkey),
            balance,
          })),
        events: fixture.events
          .filter((event) => event[3] === netuid)
          .map(
            ([block, day, method, , account, counterparty, amount, o, d]) => ({
              block,
              day,
              method,
              account: key(account),
              counterparty: key(counterparty),
              amount,
              origin_hotkey: key(o),
              destination_hotkey: key(d),
            }),
          ),
      });
      assert.ok(history, `subnet ${netuid} declined`);
      const last = (history.days as Record<string, unknown>[]).at(-1)!;
      const expected = head.get(netuid) ?? { total: 0n, owners: new Set() };
      assert.equal(last.total, expected.total.toString(), `subnet ${netuid}`);
      assert.equal(last.depositors, expected.owners.size, `subnet ${netuid}`);
    }
    // Subnet 24 holds 1,394,170,326 at the seed and gains 59,576,741,804.
    const seed24 = fixture.seed
      .filter(([netuid]) => netuid === 24)
      .reduce((total, row) => total + BigInt(row[3]), 0n);
    assert.equal(seed24, 1_394_170_326n);
    assert.equal(head.get(24)!.total - seed24, 59_576_741_804n);
  });
});

describe("the gamma ledger store's history reads", () => {
  /** A source answering each statement by a fragment of its text. */
  const source = (answers: [string, () => unknown[]][]) => ({
    read: {
      async query<T>(sql: string): Promise<T[]> {
        const answer = answers.find(([fragment]) => sql.includes(fragment));
        return (answer ? answer[1]() : []) as T[];
      },
    },
  });
  const over = () =>
    Array.from({ length: GAMMA_BALANCE_EVENT_CAP + 1 }, () => ({}));
  const covered: [string, () => unknown[]] = [
    "FROM relation_coverage",
    () => [{ through: "200" }],
  ];
  const seeded: [string, () => unknown[]] = [
    "family = 'gamma_deposit_seed'",
    () => [{ block: "100", day: "2026-12-03" }],
  ];

  test("a subnet outside the u16 range is refused before any read", async () => {
    const store = createPgGammaLedgerStore(source([]), source([]));
    for (const netuid of [-1, 1.5, 65536]) {
      await assert.rejects(store.balanceHistory(netuid), TypeError);
      await assert.rejects(store.depositHistory(netuid), TypeError);
    }
  });

  test("no coverage, no seed, or more events than one answer carries is null", async () => {
    const bare = createPgGammaLedgerStore(source([]), source([]));
    assert.equal(await bare.balanceHistory(3), null);
    assert.equal(await bare.depositHistory(3), null);
    // A seed with no coverage after it.
    assert.equal(
      await createPgGammaLedgerStore(
        source([seeded]),
        source([]),
      ).depositHistory(3),
      null,
    );
    const flooded = createPgGammaLedgerStore(
      source([seeded]),
      source([covered, ["FROM relation_event_rows", over]]),
    );
    assert.equal(await flooded.balanceHistory(3), null);
    assert.equal(await flooded.depositHistory(3), null);
  });
});

describe("the gamma ledger seam", () => {
  const read = {
    deposits: null,
    spends: null,
    depositRows: [],
    spendRows: [],
    balances: null,
    balanceRows: [],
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
        balanceHistory: async () => {
          throw new Error("connection reset");
        },
        depositHistory: async () => {
          throw new Error("connection reset");
        },
      },
    };
    assert.equal(await loadGammaSpends(failing), null);
    assert.equal(await loadAccountGamma(failing, HOT), null);
    assert.equal(await loadGammaBalanceHistory(failing, 3), null);
    assert.equal(await loadGammaDepositHistory(failing, 3), null);
    assert.equal(error.mock.calls.length, 4);
    error.mockRestore();
    const asked: string[] = [];
    const env = {
      GAMMA_LEDGER_STORE: {
        spends: async () => null,
        account: async (publicKey: string) => {
          asked.push(publicKey);
          return read;
        },
        balanceHistory: async () => null,
        depositHistory: async () => null,
      },
    };
    assert.equal(await loadAccountGamma(env, "not-an-address"), null);
    assert.equal(await loadGammaSpends(env), null);
    assert.deepEqual(await loadAccountGamma(env, HOT), read);
    assert.deepEqual(asked, [hex("22")]);
  });
});
