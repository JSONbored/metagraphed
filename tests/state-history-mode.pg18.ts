// The walk of older blocks (src/db/state-history.ts, migrations 0145 to 0147)
// on PostgreSQL 18: the cases the Vitest suite runs on PGlite
// (tests/helpers/state-history-cases.ts), over the pool, the transactions and
// the source scoping the native process uses.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { STATE_HISTORY_MAX_SUBNETS } from "../schemas-src/state-history.ts";
import { STATE_SYNC_MAX_BYTES } from "../src/state-sync-route.ts";
import {
  openStateSyncDatabase,
  type StateSyncDatabaseFixture,
} from "./helpers/pg18-state-sync.ts";
import {
  chain,
  epochs,
  HISTORY_CASES,
  historyHarness,
  type Harness,
  livePasses,
  NEXT,
  perUid,
  seedLive,
  STATE_HISTORY_MIGRATIONS,
} from "./helpers/state-history-cases.ts";

describe(
  "the walk of older blocks on PostgreSQL 18",
  {
    concurrency: false,
  },
  () => {
    let database: StateSyncDatabaseFixture;
    let h: Harness;
    let tables: string;

    before(async () => {
      database = await openStateSyncDatabase(STATE_HISTORY_MIGRATIONS, chain);
      h = historyHarness(
        database.state,
        async <T>(text: string, values: unknown[] = []) =>
          (await database.control.query(text, values)).rows as T[],
      );
      tables = (
        await database.control.query(
          "SELECT string_agg(format('state.%I', tablename), ', ') AS names FROM pg_tables " +
            "WHERE schemaname = 'state' AND tablename NOT IN ('relation_event_kinds', 'history_floors')",
        )
      ).rows[0].names;
    });
    after(async () => {
      await database?.close();
    });
    beforeEach(async () => {
      await database.control.query(`TRUNCATE ${tables} CASCADE`);
      await database.control.query(
        "DELETE FROM history_floors WHERE family <> 'legacy-stake'",
      );
      await database.control.query(
        "UPDATE history_floors SET complete_from = floor, complete_from_time = NULL",
      );
      await seedLive(h);
    });

    for (const [name, run] of HISTORY_CASES) it(name, () => run(h));

    it("an index's bonds land as one row up to the byte limit", async (t) => {
      const count = 990_000;
      const post = epochs("bonds", 99_000, {
        netuid_index: 1,
        epoch_block: 98_990,
        uids: new Array(count).fill(4_095),
        targets: new Array(count).fill(4_095),
        bonds: new Array(count).fill(65_535),
      });
      const bytes = JSON.stringify(post).length;
      assert.ok(bytes < STATE_SYNC_MAX_BYTES);
      const started = performance.now();
      const { status, body } = await h.post(post);
      const took = performance.now() - started;
      assert.deepEqual([status, body.applied, body.written], [200, true, 1]);
      assert.deepEqual(
        await h.sql(
          "SELECT cardinality(uids) AS held FROM bond_epochs WHERE block_number = 99000",
        ),
        [{ held: count }],
      );
      assert.equal((await h.post(post)).body.applied, false);
      t.diagnostic(`${bytes} bytes of bonds written in ${Math.round(took)} ms`);
    });

    it("a block's every subnet lands at once, and no live pass waits for it", async (t) => {
      const UIDS = 256;
      const FIRST = 10;
      await h.sql(
        "INSERT INTO subnets (netuid, valid_from, registered_at_block, owner_hotkey, owner_coldkey) " +
          `SELECT n, 10, 10, decode(repeat('01', 32), 'hex'), decode(repeat('02', 32), 'hex') ` +
          `FROM generate_series(${FIRST}, ${FIRST + STATE_HISTORY_MAX_SUBNETS}) n`,
      );
      const each = <T>(value: T, count = UIDS) =>
        Array.from({ length: count }, () => value);
      const large = "1234567890123456789";
      const key = `0x${"ab".repeat(32)}`;
      const keys = Array.from(
        { length: UIDS },
        (_, uid) => key.slice(0, -4) + uid.toString(16).padStart(4, "0"),
      );
      /** Each family's subnet at its largest, every UID with a value. */
      const full: Record<string, (netuid: number) => object> = {
        metagraph: (netuid) => ({
          netuid,
          uids: UIDS,
          burn: large,
          moving_price: "0.5",
          ...perUid(UIDS),
          consensus: each(65_535),
          incentive: each(65_535),
          dividends: each(65_535),
          validator_trust: each(65_535),
          emission: each(large),
          alpha_stake: each(large),
          tao_stake: each(large),
          total_stake: each(large),
        }),
        mechanisms: (netuid) => ({
          netuid,
          mechanisms: [
            { mechid: 1, incentive: each(65_535), last_update: each(98_000) },
          ],
        }),
        "subnet-values": (netuid) => ({ netuid, values: { tempo: 360 } }),
        // Sixteen validators bonded to every UID.
        bonds: (netuid) => ({
          netuid_index: netuid,
          uids: each(255, 16 * UIDS),
          targets: each(255, 16 * UIDS),
          bonds: each(65_535, 16 * UIDS),
        }),
        "subnet-accounts": (netuid) => ({
          netuid,
          items: [
            {
              name: "alpha_dividends_per_subnet",
              kind: "u64",
              accounts: keys,
              values: each(large),
            },
          ],
        }),
      };
      const body = (family: string, count: number) =>
        epochs(
          family,
          99_000,
          ...Array.from({ length: count }, (_, i) => ({
            ...full[family]!(FIRST + i),
            epoch_block: 98_990,
          })),
        );
      for (const family of Object.keys(full)) {
        assert.equal(
          (await h.post(body(family, STATE_HISTORY_MAX_SUBNETS + 1))).status,
          400,
        );
        // Its transaction has written every row and stays open, so whatever
        // waits for it would wait until the statement timeout.
        const written = Promise.withResolvers<void>();
        const commit = Promise.withResolvers<void>();
        const held = historyHarness(
          {
            read: database.state.read,
            transaction: (run) =>
              database.state.transaction(async (tx) => {
                const result = await run(tx);
                if ((result as { written?: number } | null)?.written) {
                  written.resolve();
                  await commit.promise;
                }
                return result;
              }),
          },
          h.sql,
        );
        const post = body(family, STATE_HISTORY_MAX_SUBNETS);
        const bytes = JSON.stringify(post).length;
        assert.ok(bytes < STATE_SYNC_MAX_BYTES);
        const started = performance.now();
        const answer = held.post(post);
        await Promise.race([written.promise, answer]);
        const took = performance.now() - started;
        const waited = performance.now();
        try {
          const turn = Object.keys(full).indexOf(family) + 2;
          for (const pass of livePasses(NEXT + 100 * turn, turn))
            // The other live passes name the netuids of their own fixture.
            if (pass.family !== "subnets")
              assert.equal((await h.post(pass)).status, 200, pass.family);
        } finally {
          commit.resolve();
        }
        const passes = performance.now() - waited;
        const { status, body: receipt } = await answer;
        assert.deepEqual(
          [status, receipt.applied, receipt.written],
          [200, true, STATE_HISTORY_MAX_SUBNETS],
        );
        assert.equal((await h.post(post)).body.applied, false);
        t.diagnostic(
          `${family}: ${bytes} bytes written in ${Math.round(took)} ms; ` +
            `every live pass in ${Math.round(passes)} ms meanwhile`,
        );
      }
    });
  },
);
