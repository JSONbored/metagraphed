// The subnet-history family's writer (migration 0128): a walk of every
// netuid's registrations, owners, token names and identities from
// complete_from to the walk's block, landed in state.subnets and
// state.subnet_identities as closed validity ranges before each netuid's
// floor.
//
// A netuid's floor, per table, is the first block the forward lane holds for
// it (the subnets and subnet-identities families) when its history first
// lands; a netuid the forward lane holds nothing for takes the forward lane's
// newest observation, or the walk's block when that is earlier. The floor is
// kept in state.subnet_history and never moves, so:
//
//   - a history row ends at or before its floor, and a row that still held at
//     the walk's block is closed there, at the floor: the forward lane's rows
//     begin at it;
//   - the forward lanes only ever write at their own observations, after the
//     floor, and only touch current rows, so neither writer reaches the
//     other's rows (but for the registration a live row belongs to, where the
//     walk saw the chain rewrite its block: src/db/state-registrations.ts);
//   - a chunk answers for its whole netuid range before the floor: what an
//     earlier walk wrote there is replaced, so a rerun is idempotent.
//
// The chunk takes the forward families' locks as well as its own, so a floor
// is read while no forward pass is writing the rows it is read from.

import type { z } from "zod";
import type { SubnetHistorySyncSchema } from "../../schemas-src/state-sync.ts";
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
  netuidIn,
  netuidScope,
  SUBNET_IDENTITY_FIELDS,
} from "./state-sync-sql.ts";
import {
  joinRewritten,
  type RegistrationEvidence,
  settleRegistrations,
} from "./state-registrations.ts";

type SubnetHistory = z.infer<typeof SubnetHistorySyncSchema>;

/** The forward families' advisory locks (src/db/state-sync.ts FAMILIES),
 * taken in ascending order, as every chunk takes its own first. */
const FORWARD_LOCKS = [74_660_691, 74_660_692] as const;

interface Span {
  netuid: number;
  valid_from: number;
  valid_to: number | null;
}

/** Each netuid's rows must lie in the chunk's range, follow one another
 * without overlapping, and only the last may still hold at the walk's
 * block. */
function ordered(
  what: string,
  rows: readonly Span[],
  range: SubnetHistory["range"],
): void {
  const last = new Map<number, Span>();
  rows.forEach((row, index) => {
    if (!netuidIn(range)(row.netuid))
      fail(STATE_SYNC_INVALID, `${what} row ${index} is outside its range`);
    const previous = last.get(row.netuid);
    if (
      previous &&
      (previous.valid_to === null || previous.valid_to > row.valid_from)
    )
      fail(
        STATE_SYNC_INVALID,
        `${what} rows of subnet ${row.netuid} overlap at ${row.valid_from}`,
      );
    last.set(row.netuid, row);
  });
}

const SUBNET_RECORD =
  "netuid integer, valid_from bigint, valid_to bigint, registered_at_block bigint, chain_registered_at bigint, " +
  "owner_hotkey text, owner_coldkey text, token_name text, token_symbol text";
const IDENTITY_RECORD =
  "netuid integer, valid_from bigint, valid_to bigint, " +
  SUBNET_IDENTITY_FIELDS.map((field) => `${field} text`).join(", ");

export async function writeSubnetHistory(
  tx: StateSyncQuery,
  body: SubnetHistory,
  evidence: RegistrationEvidence,
): Promise<Applied> {
  ordered("subnets", body.subnets, body.range);
  ordered("identities", body.identities, body.range);
  const times = new Set(body.block_times.map((row) => row.block_number));
  if (times.size !== body.block_times.length)
    fail(STATE_SYNC_INVALID, "block_times names a block twice");
  const settled = settleRegistrations(
    body.subnets,
    new Map(),
    body.complete_from,
    evidence,
  );
  for (const lock of FORWARD_LOCKS)
    await tx.query("SELECT pg_advisory_xact_lock(?::bigint)", [lock]);
  const { scopeValues } = netuidScope(body.range);
  const end = body.block_number;
  const carried = [
    ...new Set([...body.subnets, ...body.identities].map((row) => row.netuid)),
  ];

  // Fix the floor of every netuid the walk or the forward lanes hold in the
  // range, where it has none yet.
  const floor = (table: string, family: string) =>
    `COALESCE((SELECT min(valid_from) FROM ${table} t WHERE t.netuid = n.netuid), ` +
    `LEAST(?::bigint, COALESCE((SELECT block_number FROM observations WHERE family = '${family}'), ?::bigint)))`;
  await tx.query(
    "INSERT INTO subnet_history (netuid, subnets_floor, identities_floor, complete_from, exact_from, block_number) " +
      `SELECT n.netuid, ${floor("subnets", "subnets")}, ${floor("subnet_identities", "subnet_identities")}, ?, ?, ? ` +
      "FROM (SELECT unnest(?::integer[]) AS netuid UNION SELECT netuid FROM subnets WHERE netuid BETWEEN ? AND ? " +
      "UNION SELECT netuid FROM subnet_identities WHERE netuid BETWEEN ? AND ?) n " +
      "ON CONFLICT (netuid) DO NOTHING",
    [
      end,
      end,
      end,
      end,
      body.complete_from,
      body.exact_from,
      end,
      carried,
      ...scopeValues,
      ...scopeValues,
    ],
  );
  // A walk that ends before a floor would leave the blocks between unheld.
  const [late] = await tx.query<{ netuid: number; floor: string }>(
    "SELECT netuid, GREATEST(subnets_floor, identities_floor)::text AS floor FROM subnet_history " +
      "WHERE netuid BETWEEN ? AND ? AND GREATEST(subnets_floor, identities_floor) > ? " +
      "ORDER BY netuid LIMIT 1",
    [...scopeValues, end],
  );
  if (late)
    fail(
      STATE_SYNC_INVALID,
      `the walk ends at ${end}, before subnet ${late.netuid}'s floor ${late.floor}`,
    );

  // Replace the range before each floor.
  const replace = async (table: string, column: string) =>
    countOf(
      await tx.query<Counted>(
        `WITH gone AS (DELETE FROM ${table} t USING subnet_history h WHERE h.netuid = t.netuid ` +
          `AND t.netuid BETWEEN ? AND ? AND t.valid_to IS NOT NULL AND t.valid_to <= h.${column} ` +
          "RETURNING 1) SELECT count(*)::integer AS n FROM gone",
        scopeValues,
      ),
    );
  const replaced =
    (await replace("subnets", "subnets_floor")) +
    (await replace("subnet_identities", "identities_floor"));

  const insert = async (
    table: string,
    column: string,
    record: string,
    columns: readonly (readonly [string, string])[],
    rows: readonly object[],
  ) =>
    countOf(
      await tx.query<Counted>(
        `WITH opened AS (INSERT INTO ${table} (netuid, valid_from, valid_to, ` +
          `${columns.map(([name]) => name).join(", ")}) SELECT r.netuid, r.valid_from, ` +
          `LEAST(COALESCE(r.valid_to, ?), h.${column}), ` +
          `${columns.map(([, expression]) => expression).join(", ")} ` +
          `FROM jsonb_to_recordset(?::jsonb) AS r(${record}) ` +
          `JOIN subnet_history h ON h.netuid = r.netuid WHERE r.valid_from < h.${column} ` +
          "RETURNING 1) SELECT count(*)::integer AS n FROM opened",
        [end, jsonbParam(rows)],
      ),
    );
  const opened =
    (await insert(
      "subnets",
      "subnets_floor",
      SUBNET_RECORD,
      [
        ["registered_at_block", "r.registered_at_block"],
        ["chain_registered_at", "r.chain_registered_at"],
        ["owner_hotkey", key("owner_hotkey")],
        ["owner_coldkey", key("owner_coldkey")],
        ["token_name", "r.token_name"],
        ["token_symbol", "r.token_symbol"],
      ],
      body.subnets.map((row, index) => ({ ...row, ...settled[index] })),
    )) +
    (await insert(
      "subnet_identities",
      "identities_floor",
      IDENTITY_RECORD,
      SUBNET_IDENTITY_FIELDS.map((field) => [field, `r.${field}`] as const),
      // An identity that declares nothing is no identity.
      body.identities.filter((row) =>
        SUBNET_IDENTITY_FIELDS.some((field) => row[field] !== null),
      ),
    ));

  // The live rows go on holding a value the walk saw rewritten.
  await joinRewritten(tx, scopeValues);

  await tx.query(
    "UPDATE subnet_history SET complete_from = ?, exact_from = ?, block_number = ? " +
      "WHERE netuid BETWEEN ? AND ?",
    [body.complete_from, body.exact_from, end, ...scopeValues],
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
