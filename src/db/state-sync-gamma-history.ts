// The gamma-network-history family's writer (migration 0134): a walk of
// GammaEnabled and TaoUsdPriceOracle from complete_from to the walk's block,
// landed in state.gamma_network as closed validity ranges before the floor.
//
// The floor is the first block state.gamma_network holds when the history
// first lands; with no row yet, the gamma_network family's newest
// observation, or the walk's block when that is earlier. It is kept in
// state.gamma_network_history and never moves, so:
//
//   - a history row ends at or before the floor, and a row that still held at
//     the walk's block is closed there, at the floor: the forward writer's
//     rows begin at it;
//   - the forward writer (src/pg-gamma-state.ts) only ever writes at its own
//     observations, after the floor, and only touches the current row, so
//     neither writer reaches the other's rows;
//   - a walk answers for everything before the floor: what an earlier walk
//     wrote there is replaced, so a rerun is idempotent.
//
// The walk takes the forward writer's lock as well, so the floor is read
// while no capture is writing the rows it is read from.

import type { z } from "zod";
import type { GammaNetworkHistorySyncSchema } from "../../schemas-src/state-sync.ts";
import { jsonbParam } from "../jsonb-param.ts";
import {
  STATE_SYNC_INVALID,
  type StateSyncQuery,
} from "../state-sync-store.ts";
import {
  type Applied,
  countOf,
  type Counted,
  fail,
  key,
} from "./state-sync-sql.ts";

type GammaNetworkHistory = z.infer<typeof GammaNetworkHistorySyncSchema>;

/** The gamma capture's advisory lock (src/pg-gamma-state.ts). */
const GAMMA_STATE_LOCK = 69_000_003;

export async function writeGammaNetworkHistory(
  tx: StateSyncQuery,
  body: GammaNetworkHistory,
): Promise<Applied> {
  const times = new Set(body.block_times.map((row) => row.block_number));
  if (times.size !== body.block_times.length)
    fail(STATE_SYNC_INVALID, "block_times names a block twice");
  await tx.query("SELECT pg_advisory_xact_lock(?::bigint)", [GAMMA_STATE_LOCK]);
  const end = body.block_number;

  // Fix the floor where it has none yet.
  await tx.query(
    "INSERT INTO gamma_network_history (floor, complete_from, block_number) " +
      "SELECT COALESCE((SELECT min(valid_from) FROM gamma_network), " +
      "LEAST(?::bigint, COALESCE((SELECT block_number FROM observations " +
      "WHERE family = 'gamma_network'), ?::bigint))), ?, ? " +
      "ON CONFLICT (singleton) DO NOTHING",
    [end, end, body.complete_from, end],
  );
  const [held] = await tx.query<{ floor: string }>(
    "SELECT floor::text AS floor FROM gamma_network_history",
  );
  const floor = Number(held!.floor);
  // A walk that ends before the floor would leave the blocks between unheld.
  if (floor > end)
    fail(
      STATE_SYNC_INVALID,
      `the walk ends at ${end}, before the gamma network's floor ${floor}`,
    );

  // Replace the range before the floor.
  const replaced = countOf(
    await tx.query<Counted>(
      "WITH gone AS (DELETE FROM gamma_network WHERE valid_to IS NOT NULL " +
        "AND valid_to <= ? RETURNING 1) SELECT count(*)::integer AS n FROM gone",
      [floor],
    ),
  );
  const opened = countOf(
    await tx.query<Counted>(
      "WITH opened AS (INSERT INTO gamma_network (valid_from, valid_to, enabled, oracle) " +
        "SELECT r.valid_from, LEAST(COALESCE(r.valid_to, ?), ?), r.enabled, " +
        `${key("oracle")} FROM jsonb_to_recordset(?::jsonb) ` +
        "AS r(valid_from bigint, valid_to bigint, enabled boolean, oracle text) " +
        "WHERE r.valid_from < ? RETURNING 1) SELECT count(*)::integer AS n FROM opened",
      [end, floor, jsonbParam(body.rows), floor],
    ),
  );

  await tx.query(
    "UPDATE gamma_network_history SET complete_from = ?, block_number = ?",
    [body.complete_from, end],
  );
  const timed = await tx.query<Counted>(
    "WITH timed AS (INSERT INTO block_times (block_number, block_time) " +
      "SELECT r.block_number, to_timestamp(r.block_time::double precision / 1000) " +
      "FROM jsonb_to_recordset(?::jsonb) AS r(block_number bigint, block_time bigint) " +
      "ON CONFLICT (block_number) DO UPDATE SET block_time = EXCLUDED.block_time " +
      "RETURNING 1) SELECT count(*)::integer AS n FROM timed",
    [jsonbParam(body.block_times)],
  );
  // opened: history rows written; closed: the earlier walk's rows it
  // replaced; written: block times held.
  return { opened, closed: replaced, written: countOf(timed) };
}
