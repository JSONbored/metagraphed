// One subnet's weight commits from the state schema (migration 0073's
// weight_commits and epoch_weight_commits), behind
// src/subnet-weight-commits-store.ts.
//
// Both tables are keyed by the chain's storage index, netuid + mechanism x
// 4096, and hold each list as the chain's tuples:
//   weight_commits             [hash, commit epoch, commit block, 0]
//   timelocked and crv3_v2     [hotkey, commit block, ciphertext, round]
//   crv3, the oldest           [hotkey, ciphertext, round]
// The producer stores a list of one as its only tuple, which opens with the
// hash or hotkey where a longer list opens with a tuple.
// The timelocked maps carry their epoch in the key. The ciphertext never
// leaves the database.

import type { SubnetWeightCommitsStore } from "../subnet-weight-commits-store.ts";
import { ss58FromKeyHex } from "../state-account-keys.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** The most commits one read returns: ten a validator over a full subnet's
 * hundred or so. */
export const SUBNET_WEIGHT_COMMITS_ROW_CAP = 1024;

const MECHANISM_STRIDE = 4096;
/** Every index one subnet can hold in the chain's u16. */
const MECHANISMS = Array.from({ length: 16 }, (_, mechanism) => mechanism);

const commitsOf = (column: string): string =>
  `jsonb_array_elements(CASE WHEN jsonb_typeof(${column}->0) = 'string' ` +
  `THEN jsonb_build_array(${column}) ELSE ${column} END) t(c) `;

const READ_SQL =
  "SELECT o.block_number::text AS block, c.* " +
  "FROM observations o LEFT JOIN LATERAL (" +
  "SELECT x.*, count(*) OVER ()::text AS commit_count FROM (" +
  `SELECT w.netuid_index / ${MECHANISM_STRIDE} AS mechanism, encode(w.hotkey, 'hex') AS hotkey, ` +
  "t.c->>0 AS commit_hash, t.c->>1 AS commit_epoch, t.c->>2 AS commit_block, " +
  "NULL::text AS reveal_round " +
  `FROM weight_commits w CROSS JOIN LATERAL ${commitsOf("w.commits")}` +
  "WHERE w.valid_to IS NULL AND w.netuid_index = ANY(?::integer[]) " +
  "UNION ALL " +
  `SELECT e.netuid_index / ${MECHANISM_STRIDE}, substr(t.c->>0, 3), NULL, e.epoch::text, ` +
  "CASE WHEN e.item <> 'crv3' THEN t.c->>1 END, " +
  "COALESCE(t.c->>(CASE WHEN e.item = 'crv3' THEN 2 ELSE 3 END), '') " +
  `FROM epoch_weight_commits e CROSS JOIN LATERAL ${commitsOf("e.commits")}` +
  "WHERE e.valid_to IS NULL AND e.netuid_index = ANY(?::integer[])" +
  ") x ORDER BY x.commit_block::numeric DESC NULLS LAST, x.commit_epoch::numeric DESC, " +
  "x.hotkey, x.mechanism " +
  `LIMIT ${SUBNET_WEIGHT_COMMITS_ROW_CAP}) c ON true ` +
  "WHERE o.family = 'weight_commits'";

interface CommitRow {
  block: string;
  commit_count: string | null;
  mechanism: number;
  hotkey: string | null;
  commit_hash: string | null;
  commit_epoch: string | null;
  commit_block: string | null;
  reveal_round: string | null;
}

const whole = (value: string | null): number => {
  const number = Number(value);
  if (!value || !Number.isSafeInteger(number) || number < 0)
    throw new TypeError("Invalid native subnet weight commit value");
  return number;
};

/** The round a timelocked commit names. The committer picks it and the chain
 * takes any u64, so one past the safe integers is null rather than a refusal:
 * no such round will come, and one commit must not hide the others. */
const round = (value: string): number | null =>
  /^\d+$/.test(value) && !Number.isSafeInteger(Number(value))
    ? null
    : whole(value);

function commitOf(row: CommitRow) {
  const hotkey = ss58FromKeyHex(row.hotkey);
  // A row with neither a hash nor a round is not a commit of either kind.
  if (
    hotkey === null ||
    (row.reveal_round === null &&
      !/^0x[0-9a-f]{64}$/.test(row.commit_hash ?? ""))
  )
    throw new TypeError("Invalid native subnet weight commit");
  return {
    mechanism: row.mechanism,
    hotkey,
    commit_hash: row.commit_hash,
    commit_block: row.commit_block === null ? null : whole(row.commit_block),
    commit_epoch: whole(row.commit_epoch),
    reveal_round: row.reveal_round === null ? null : round(row.reveal_round),
  };
}

export function createStateSubnetWeightCommitsStore(
  state: Query,
): SubnetWeightCommitsStore {
  return Object.freeze({
    async read(netuid: number) {
      if (!Number.isInteger(netuid) || netuid < 0 || netuid >= MECHANISM_STRIDE)
        throw new TypeError("Invalid native subnet weight commits identity");
      const indexes = MECHANISMS.map((m) => netuid + m * MECHANISM_STRIDE);
      const rows = await state.query<CommitRow>(READ_SQL, [indexes, indexes]);
      const first = rows[0];
      if (!first) return null;
      // A lateral join with nothing to join is one row of nulls.
      const held = first.commit_count === null ? [] : rows;
      return {
        block_number: Number(first.block),
        commit_count: Number(first.commit_count ?? 0),
        commits: held.map(commitOf),
      };
    },
  });
}
