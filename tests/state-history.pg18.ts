// History posts beside live ones on PostgreSQL 18: the real rate limiter, the
// families' real locks and the database's real size (src/state-history.ts).
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { NATIVE_RATE_POLICIES } from "../src/native-rate-policies.ts";
import { createPgRateLimits } from "../src/pg-rate-limits.ts";
import { handleStateSync } from "../src/state-sync-route.ts";
import {
  openStateSyncDatabase,
  type StateSyncDatabaseFixture,
} from "./helpers/pg18-state-sync.ts";

const SECRET = "fixture-state-secret";
const HASH = `0x${"ab".repeat(32)}`;
const T0 = Date.UTC(2026, 11, 1, 23, 0, 0);
/** The hotkey-alpha family's lock (src/db/state-sync.ts FAMILIES). */
const ALPHA_LOCK = 74_660_696;

const pools = (block: number, epoch: number, netuid = 7) => ({
  family: "hotkey-alpha",
  block_number: block,
  block_hash: HASH,
  block_time: T0,
  chunk: { index: 0, count: 1 },
  range: { from: null, to: null },
  subnets: [
    {
      netuid,
      epoch_block: epoch,
      hotkeys: [`0x${"01".repeat(32)}`],
      total_alpha: ["9007199254740993"],
      total_shares: ["123.00000000000000001"],
    },
  ],
});
const history = (block: number, netuid = 7) => ({
  ...pools(block, block, netuid),
  historical: true,
});

describe("history posts beside live ones", { concurrency: false }, () => {
  let database: StateSyncDatabaseFixture;
  let limiters: Record<string, unknown>;
  const errors: unknown[] = [];

  before(async () => {
    database = await openStateSyncDatabase(
      [
        "0009_auth_kv.sql",
        "0010_account_state.sql",
        "0028_auth_rate_limits.sql",
        "0060_subnet_emission_state.sql",
        "0061_subnet_commitments.sql",
        "0070_state_subnets_and_stake.sql",
      ],
      {
        query: async <T>() =>
          [{ block_hash: HASH.slice(2), produced_ms: String(T0) }] as T[],
      },
    );
    limiters = createPgRateLimits(
      database.runtime,
      NATIVE_RATE_POLICIES,
      (error) => errors.push(error),
    ).bindings;
  });
  after(async () => {
    await database?.close();
    assert.deepEqual(errors, []);
  });
  beforeEach(async () => {
    await database.control.query(
      "TRUNCATE hotkey_alpha_epochs, walks, observations, auth.rate_limit_buckets",
    );
    await post(pools(1_000, 990));
  });

  const post = async (body: { family: string }, settings: object = {}) => {
    const response = await handleStateSync(
      new Request("https://api.test/api/v1/internal/state-sync/x", {
        method: "POST",
        headers: { "x-state-snapshot-sync-token": SECRET },
        body: JSON.stringify(body),
      }),
      {
        STATE_SNAPSHOT_SYNC_SECRET: SECRET,
        STATE_SYNC_STORE: database.store,
        ...limiters,
        ...settings,
      },
      body.family,
      {
        onError: async (error) => {
          errors.push(error);
        },
      },
    );
    return {
      status: response.status,
      body: (await response.json()) as Record<string, unknown>,
    };
  };
  const blocks = async () =>
    (
      await database.control.query(
        "SELECT block_number::text AS b FROM hotkey_alpha_epochs ORDER BY block_number, netuid",
      )
    ).rows.map((row) => Number(row.b));

  it("throttles history on its own while live passes land", async () => {
    const slow = { STATE_HISTORY_POSTS_PER_MINUTE: "3" };
    for (const block of [300, 200, 100])
      assert.equal((await post(history(block), slow)).status, 200);
    const refused = await post(history(50), slow);
    assert.deepEqual(
      [refused.status, refused.body.code],
      [429, "state_history_rate_limited"],
    );
    for (const block of [2_000, 3_000, 4_000, 5_000])
      assert.equal((await post(pools(block, block), slow)).status, 200);
    assert.deepEqual(
      await blocks(),
      [100, 200, 300, 1_000, 2_000, 3_000, 4_000, 5_000],
    );
    const { rows } = await database.control.query(
      "SELECT binding, sum(requests)::integer AS spent FROM auth.rate_limit_buckets GROUP BY binding ORDER BY binding",
    );
    assert.deepEqual(rows, [
      { binding: "INTERNAL_SYNC_RATE_LIMITER", spent: 5 },
      { binding: "STATE_HISTORY_RATE_LIMITER", spent: 6_000 },
    ]);
  });

  it("gives way to a live pass that holds the family, and lands after it", async () => {
    await database.control.query("BEGIN");
    await database.control.query("SELECT pg_advisory_xact_lock($1::bigint)", [
      ALPHA_LOCK,
    ]);
    const behind = await post(history(300));
    assert.deepEqual(
      [behind.status, behind.body.code],
      [429, "state_history_busy"],
    );
    await database.control.query("COMMIT");
    assert.deepEqual(await blocks(), [1_000]);
    assert.equal((await post(history(300))).status, 200);
    assert.deepEqual(await blocks(), [300, 1_000]);
  });

  it("lets two history chunks of one family wait for each other", async () => {
    const answers = await Promise.all([
      post(history(300, 7)),
      post(history(300, 7)),
    ]);
    assert.deepEqual(
      answers.map((answer) => answer.status),
      [200, 200],
    );
    assert.deepEqual(answers.map((answer) => answer.body.applied).sort(), [
      false,
      true,
    ]);
    assert.deepEqual(await blocks(), [300, 1_000]);
  });

  it("stops history at the size and never a live pass", async () => {
    const small = { STATE_HISTORY_MAX_DATABASE_BYTES: "1" };
    const full = await post(history(300), small);
    assert.deepEqual(
      [full.status, full.body.code],
      [507, "state_history_storage_full"],
    );
    assert.equal((await post(pools(2_000, 1_990), small)).status, 200);
    assert.deepEqual(await blocks(), [1_000, 2_000]);
    // The default leaves a fixture database far below it.
    assert.equal((await post(history(300))).status, 200);
  });
});
