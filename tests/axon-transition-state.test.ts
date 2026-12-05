// The native axon consumers over the state schema's readings: once the
// producer has observed the metagraph (ADR 0029 phase 2), the announcement
// watchdog and the removals loader read each subnet's last epoch of a UTC
// day, the hotkey at each UID there and the axon it served, instead of the
// daily neuron documents. Proven on a real engine (PGlite) holding both
// schemas, the state filled through the state-sync writer.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test } from "vitest";
import { StateSyncSchema } from "../schemas-src/state-sync.ts";
import {
  loadAxonLossMechanisms,
  runAxonAnnouncementWatchdog,
} from "../src/axon-announcement-watchdog.ts";
import {
  loadAxonRemovalRows,
  loadAxonRemovals,
} from "../src/axon-removals-loader.ts";
import {
  axonSequencePgSql,
  boundedStateSequencePgSql,
  createPgAxonTransition,
} from "../src/axon-transition-pg.ts";
import { createPgStateSyncStore } from "../src/db/state-sync.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";

const key = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const ss58 = (n: number) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(key(n).slice(2), "hex")))!;
const DAY = 86_400_000;
const D0 = Date.UTC(2026, 11, 1);
const NOW = D0 + 3 * DAY + 20 * 3_600_000;
const day = (i: number) => new Date(D0 + i * DAY).toISOString().slice(0, 10);
const [A, B, C, E] = [11, 12, 13, 15];

let db: PGlite;
const run =
  (runner: PGlite | { query: PGlite["query"] }) =>
  async <T>(text: string, values: unknown[] = []) =>
    (await runner.query(toPositionalPlaceholders(text), values)).rows as T[];
const store = () =>
  createPgAxonTransition({
    read: {
      query: <Row>(text: string, values: unknown[] = []) =>
        db.query<Row>(text, values).then((result) => result.rows),
      first: async () => null,
    },
  } as never);
const env = () => ({ AXON_TRANSITION_STORE: store() });

/** One pass over netuid 7: a hotkey and an optional axon per UID. */
async function pass(
  block: number,
  time: number,
  uids: [number, string | null][],
  chunk = { index: 0, count: 1 },
) {
  const each = <T>(value: T) => uids.map(() => value);
  await createPgStateSyncStore(
    {
      read: { query: run(db) },
      transaction: (callback) =>
        db.transaction((tx) =>
          callback({ query: run(tx as unknown as PGlite) }),
        ),
    },
    { query: async <T>() => [] as T[] },
  ).write(
    StateSyncSchema.parse({
      family: "metagraph",
      block_number: block,
      block_hash: `0x${block.toString(16).padStart(64, "0")}`,
      block_time: time,
      chunk,
      range: chunk.count === 1 ? { from: null, to: null } : { from: 7, to: 7 },
      subnets: [
        {
          netuid: 7,
          epoch_block: block - 10,
          burn: "1",
          moving_price: "1",
          hotkeys: uids.map(([hotkey]) => key(hotkey)),
          coldkeys: each(key(99)),
          registered_at_block: each(1),
          active: each(true),
          validator_permit: each(false),
          consensus: each(0),
          incentive: each(0),
          dividends: each(0),
          validator_trust: each(0),
          emission: each("0"),
          alpha_stake: each("0"),
          tao_stake: each("0"),
          total_stake: each("0"),
          last_update: each(1),
          axons: uids.flatMap(([, ip], uid) =>
            ip === null
              ? []
              : [
                  {
                    uid,
                    ip,
                    ip_type: 4,
                    port: 8091,
                    protocol: 4,
                    version: 1,
                    block: 1,
                  },
                ],
          ),
        },
      ],
    }),
  );
}

beforeEach(async () => {
  db = new PGlite();
  for (const name of [
    "0024_neuron_documents.sql",
    "0044_mechanisms.sql",
    "0060_subnet_emission_state.sql",
    "0061_subnet_commitments.sql",
    "0070_state_subnets_and_stake.sql",
    "0073_state_chain_census.sql",
    "0089_state_param_scopes.sql",
    "0117_mechanism_neurons.sql",
    "0122_metagraph_day_passes.sql",
  ])
    await db.exec(
      readFileSync(
        new URL(`../migrations/postgres/${name}`, import.meta.url),
        "utf8",
      ),
    );
  await db.exec("SET search_path TO state");
  // Three days in which every UID serves; an earlier pass on day 0 that the
  // day's last epoch replaces. On day 3, UID 1's hotkey stops serving and
  // UID 2 changes hands to a hotkey that serves nothing.
  await pass(100, D0 + 3_600_000, [
    [A, "198.18.0.1"],
    [B, "10.0.0.2"],
    [C, "198.18.0.3"],
  ]);
  for (let i = 0; i < 3; i += 1)
    await pass(200 + i * 100, D0 + i * DAY + 12 * 3_600_000, [
      [A, "198.18.0.1"],
      [B, "198.18.0.2"],
      [C, "198.18.0.3"],
    ]);
  await pass(600, D0 + 3 * DAY + 12 * 3_600_000, [
    [A, "198.18.0.1"],
    [B, null],
    [E, null],
  ]);
});

test("the store reads the state once the producer has observed the metagraph", async () => {
  assert.equal(await store().readings(), "state");
  // Typed columns hold nothing to coerce.
  await store().assertReadable("state");
  // Each day's last epoch, every UID with the axon it served there.
  const readings = await db.query<{ snapshot_date: string; axon: string }>(
    toPositionalPlaceholders(
      `SELECT snapshot_date, uid, axon FROM (${axonSequencePgSql("netuid = ?", "state")}) s ` +
        "ORDER BY snapshot_date, uid",
    ),
    [day(0), 7],
  );
  assert.deepEqual(
    readings.rows.map((row) => Object.values(row)),
    [
      [day(0), 0, "198.18.0.1:8091"],
      [day(0), 1, "198.18.0.2:8091"],
      [day(0), 2, "198.18.0.3:8091"],
      [day(1), 0, "198.18.0.1:8091"],
      [day(1), 1, "198.18.0.2:8091"],
      [day(1), 2, "198.18.0.3:8091"],
      [day(2), 0, "198.18.0.1:8091"],
      [day(2), 1, "198.18.0.2:8091"],
      [day(2), 2, "198.18.0.3:8091"],
      [day(3), 0, "198.18.0.1:8091"],
      [day(3), 1, null],
      [day(3), 2, null],
    ],
  );
});

test("a partial metagraph pass leaves the reads on the documents", async () => {
  db = new PGlite();
  for (const name of [
    "0024_neuron_documents.sql",
    "0044_mechanisms.sql",
    "0060_subnet_emission_state.sql",
    "0061_subnet_commitments.sql",
    "0070_state_subnets_and_stake.sql",
    "0073_state_chain_census.sql",
    "0089_state_param_scopes.sql",
    "0117_mechanism_neurons.sql",
    "0122_metagraph_day_passes.sql",
  ])
    await db.exec(
      readFileSync(
        new URL(`../migrations/postgres/${name}`, import.meta.url),
        "utf8",
      ),
    );
  await db.exec("SET search_path TO state");
  await pass(100, D0, [[A, "198.18.0.1"]], { index: 0, count: 2 });
  assert.equal(await store().readings(), true);
});

test("the removals loader returns whole slot histories with SS58 hotkeys", async () => {
  const rows = await loadAxonRemovalRows(env(), {}, day(0));
  assert.ok(rows);
  // UIDs 1 and 2 lost a reachable axon; UID 0 did not.
  assert.deepEqual(
    [...new Set(rows.map((row) => Number(row.uid)))].sort(),
    [1, 2],
  );
  assert.deepEqual(
    rows
      .filter((row) => Number(row.uid) === 2)
      .map((row) => [row.snapshot_date, row.hotkey, row.axon]),
    [
      [day(0), ss58(C), "198.18.0.3:8091"],
      [day(1), ss58(C), "198.18.0.3:8091"],
      [day(2), ss58(C), "198.18.0.3:8091"],
      [day(3), ss58(E), null],
    ],
  );
  // An account read keeps the replacement's reading on the slot it selects.
  const account = await loadAxonRemovalRows(env(), { hotkey: ss58(C) }, day(0));
  assert.deepEqual(
    [...new Set(account!.map((row) => row.hotkey))].sort(),
    [ss58(C), ss58(E)].sort(),
  );
  // An address that is no finney key selects nothing.
  assert.deepEqual(
    await loadAxonRemovalRows(env(), { hotkey: "not-a-key" }, day(0)),
    [],
  );
  const subnet = await loadAxonRemovalRows(env(), { netuid: 8 }, day(0));
  assert.deepEqual(subnet, []);
});

test("the watchdog counts and attributes over the state readings", async () => {
  const tick = await runAxonAnnouncementWatchdog(env() as never, {
    now: () => NOW,
    recordException: async () => true,
  });
  assert.equal(tick.ok, true);
  assert.equal(tick.subnets_measured, 1);
  const mechanisms = await loadAxonLossMechanisms(store(), [7], day(0), (ids) =>
    axonSequencePgSql(`netuid IN (${ids.map(() => "?").join(",")})`, "state"),
  );
  // UID 1's hotkey withdrew; UID 2 changed hands.
  assert.deepEqual(mechanisms[7], {
    viaReuse: 1,
    sameHotkey: 1,
    movedUnroutable: 0,
    distinctIps: 1,
  });
});

/** The sequence's rows, ordered, from the given SQL and values. */
async function sequence(sql: string, values: unknown[]) {
  return (
    await db.query<Record<string, unknown>>(
      toPositionalPlaceholders(
        `SELECT * FROM (${sql}) s ORDER BY netuid, uid, snapshot_date`,
      ),
      values,
    )
  ).rows;
}

test("from the window's first day on, the bounded state sequence is the unbounded one's, LAG included", async () => {
  // Days 4 and 5 have no epoch: a window opening on day 5 or 6 must reach
  // back to day 3 for its slots' previous readings.
  await pass(800, D0 + 6 * DAY + 12 * 3_600_000, [
    [A, "198.18.0.1"],
    [B, "198.18.0.2"],
    [E, null],
  ]);
  const inWindow = (rows: Record<string, unknown>[], since: string) =>
    rows.filter((row) => String(row.snapshot_date) >= since);
  // [cap, window's first day]: six windows under a cap before every epoch,
  // and two caps that end the search inside the gap or before the first epoch.
  const cases: [string, string][] = [
    ...[day(-5), day(0), day(1), day(3), day(5), day(7)].map(
      (since): [string, string] => [day(-30), since],
    ),
    [day(4), day(6)],
    [day(-3), day(-1)],
  ];
  for (const [cap, since] of cases) {
    const network = await sequence(axonSequencePgSql("", "state"), [cap]);
    const bounded = await sequence(boundedStateSequencePgSql("", false), [
      cap,
      cap,
      since,
      cap,
    ]);
    assert.deepEqual(
      inWindow(bounded, since),
      inWindow(network, since),
      `network-wide, cap ${cap}, window from ${since}`,
    );
    // Before the window, only the last epoch day before it (or nothing).
    const before = network
      .map((row) => String(row.snapshot_date))
      .filter((date) => date < since);
    assert.deepEqual(
      [
        ...new Set(
          bounded
            .map((row) => String(row.snapshot_date))
            .filter((date) => date < since),
        ),
      ],
      before.length ? [before.sort().at(-1)] : [],
      `before the window, cap ${cap}, window from ${since}`,
    );
    for (const netuid of [7, 8])
      assert.deepEqual(
        inWindow(
          await sequence(boundedStateSequencePgSql("netuid = ?", true), [
            netuid,
            netuid,
            cap,
            cap,
            since,
            cap,
            netuid,
          ]),
          since,
        ),
        inWindow(
          await sequence(axonSequencePgSql("netuid = ?", "state"), [
            cap,
            netuid,
          ]),
          since,
        ),
        `netuid ${netuid}, cap ${cap}, window from ${since}`,
      );
  }
  // Not vacuous: a window opening on day 5 reads day 3 and day 6, and day
  // 6's LAG reaches across the two days with no epoch.
  const fromDay5 = await sequence(boundedStateSequencePgSql("", false), [
    day(-30),
    day(-30),
    day(5),
    day(-30),
  ]);
  assert.deepEqual(
    fromDay5.map((row) => [row.uid, row.snapshot_date, row.prev_hotkey]),
    [
      [0, day(3), null],
      [0, day(6), key(A).slice(2)],
      [1, day(3), null],
      [1, day(6), key(B).slice(2)],
      [2, day(3), null],
      [2, day(6), key(E).slice(2)],
    ],
  );
});

/** A 7d read whose window opens on `first`. */
const sevenDays = (first: number, netuid?: number) =>
  loadAxonRemovals(env(), {
    windowDays: 7,
    netuid,
    now: () => D0 + (first + 7) * DAY + 20 * 3_600_000,
  });

test("a removal on a window's first day is counted when the day before it has no epoch", async () => {
  // Day 4 has no epoch. UID 0's hotkey stops serving on day 5, and day 6
  // confirms it.
  for (const [block, i] of [
    [800, 5],
    [900, 6],
  ])
    await pass(block, D0 + i * DAY + 12 * 3_600_000, [
      [A, null],
      [B, null],
      [E, null],
    ]);
  // The day before the window holds no reading of the subnet: a read that
  // started there would see day 5 as UID 0's first reading.
  assert.deepEqual(
    (await sequence(axonSequencePgSql("netuid = ?", "state"), [day(4), 7])).map(
      (row) => [row.uid, row.snapshot_date, row.prev_routable],
    ),
    [
      [0, day(5), null],
      [0, day(6), false],
      [1, day(5), null],
      [1, day(6), false],
      [2, day(5), null],
      [2, day(6), false],
    ],
  );
  for (const netuid of [undefined, 7]) {
    const out = (await sevenDays(5, netuid))!;
    assert.deepEqual(
      out.removals.map((removal) => [
        removal.uid,
        removal.hotkey,
        removal.removed_on,
        removal.previous_axon,
      ]),
      [[0, ss58(A), day(5), "198.18.0.1:8091"]],
      `netuid ${netuid}`,
    );
    assert.equal(out.derivation.excluded_uid_reuse, 0);
    assert.equal(out.derivation.pending_confirmation, 0);
  }
});

describe("a window measures its first day against the day before it", () => {
  // Day 4 confirms UID 1's day-3 drop: the same hotkey, still unserved.
  beforeEach(async () => {
    await pass(700, D0 + 4 * DAY + 12 * 3_600_000, [
      [A, "198.18.0.1"],
      [B, null],
      [E, null],
    ]);
  });

  test("a removal on the window's first day is counted", async () => {
    for (const netuid of [undefined, 7]) {
      const out = (await sevenDays(3, netuid))!;
      assert.deepEqual(
        out.removals.map((removal) => [
          removal.uid,
          removal.hotkey,
          removal.removed_on,
          removal.previous_axon,
        ]),
        [[1, ss58(B), day(3), "198.18.0.2:8091"]],
        `netuid ${netuid}`,
      );
      // UID 2 changed hands on day 3, inside the window.
      assert.equal(out.derivation.excluded_uid_reuse, 1);
      assert.equal(out.derivation.pending_confirmation, 0);
      // The cap the read may reach, as before.
      assert.equal(out.derivation.lookback_days, 30);
    }
  });

  test("a drop on the day before the window is not the window's", async () => {
    for (const netuid of [undefined, 7]) {
      const out = (await sevenDays(4, netuid))!;
      assert.deepEqual(out.removals, [], `netuid ${netuid}`);
      assert.equal(out.derivation.excluded_uid_reuse, 0);
      assert.equal(out.derivation.pending_confirmation, 0);
    }
  });

  test("a 30d read keeps its 31 days", async () => {
    const out = (await loadAxonRemovals(env(), {
      windowDays: 30,
      now: () => D0 + 30 * DAY + 20 * 3_600_000,
    }))!;
    assert.equal(out.derivation.lookback_days, 31);
    assert.deepEqual(
      out.removals.map((removal) => [removal.uid, removal.removed_on]),
      [[1, day(3)]],
    );
  });
});
