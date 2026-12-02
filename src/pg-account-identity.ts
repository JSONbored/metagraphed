// PostgreSQL implementation of the account identity state store (ADR 0029
// phase 5, migration 0095; the contract and its meaning are in
// src/account-identity-state.ts). Two sources, each the schema's
// search_path: the `state` source for state.identities' current rows and the
// `identities` observation, and the read-only `state_views` source for the
// identity events (relation_event_rows) and their coverage
// (relation_coverage).
import type {
  AccountIdentityHistoryStateRow,
  AccountIdentityStateRow,
  AccountIdentityStateStore,
} from "./account-identity-state.ts";
import { ss58FromKeyHex } from "./state-account-keys.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** The only network the state schema's relations are derived for. */
const NETWORK = "finney";
const HEX_KEY = /^[0-9a-f]{64}$/;

/** A current identity row: the coldkey as hex, github_repo as `github`. */
type IdentityRow = Omit<AccountIdentityStateRow, "account"> & {
  coldkey: string | null;
};

const IDENTITY_COLUMNS =
  "encode(i.coldkey, 'hex') AS coldkey, i.name, i.url, i.github_repo AS github, i.image, " +
  "i.discord, i.description, i.additional, " +
  "(extract(epoch FROM o.observed_at) * 1000)::bigint::text AS captured_at";

// One row when the identities have been read (its coldkey NULL when the
// coldkey holds no identity), none when they have not.
const CURRENT_SQL =
  `SELECT ${IDENTITY_COLUMNS} FROM observations o ` +
  "LEFT JOIN identities i ON i.coldkey = decode(?, 'hex') AND i.valid_to IS NULL " +
  "WHERE o.family = 'identities'";

const ALL_SQL =
  `SELECT ${IDENTITY_COLUMNS} FROM identities i ` +
  "JOIN observations o ON o.family = 'identities' WHERE i.valid_to IS NULL";

const COVERAGE_SQL =
  "SELECT 1 AS one FROM relation_coverage WHERE network_id = ?";

// The coldkey's ChainIdentitySet events whose extrinsic carried an identity,
// each kept only where it differs from the one before it: a run of identical
// sets is one entry, its oldest.
//
// Bounded before the fold: `recent` is the newest `window + 1` sets before the
// cursor, one walk of relation_events_account, and lag() runs over those
// alone. When the window is full, its oldest set is a boundary, read only as
// the set before the window's next-oldest, so a run that starts below the
// window is not served from its first set inside it. The page is then cut
// from the window's changes. `held` reports the window's size even when no
// change is served, so the caller can widen a window a long run filled.
const historySql = (cursor: boolean, offset: boolean) =>
  "WITH recent AS (" +
  "SELECT block_number, event_index, produced_at, detail -> 'identity' AS identity " +
  "FROM relation_event_rows " +
  "WHERE account = decode(?, 'hex') AND network_id = ? AND family = 'identity' " +
  "AND jsonb_typeof(detail -> 'identity') = 'object'" +
  (cursor ? " AND (block_number, event_index) < (?, ?)" : "") +
  " ORDER BY block_number DESC, event_index DESC LIMIT ?" +
  "), sets AS (" +
  "SELECT recent.*, lag(identity) OVER w AS previous, row_number() OVER w AS position " +
  "FROM recent WINDOW w AS (ORDER BY block_number, event_index)" +
  "), held AS (SELECT count(*)::int AS window_rows FROM recent) " +
  "SELECT held.window_rows, page.* FROM held LEFT JOIN LATERAL (" +
  "SELECT sets.block_number AS block, sets.block_number::text AS block_number, sets.event_index, " +
  "(extract(epoch FROM produced_at) * 1000)::bigint::text AS observed_at, " +
  "identity ->> 'name' AS name, identity ->> 'url' AS url, " +
  "identity ->> 'github_repo' AS github, identity ->> 'image' AS image, " +
  "identity ->> 'discord' AS discord, identity ->> 'description' AS description, " +
  "identity ->> 'additional' AS additional " +
  "FROM sets WHERE previous IS DISTINCT FROM identity " +
  "AND (sets.position > 1 OR held.window_rows <= ?) " +
  "ORDER BY sets.block_number DESC, sets.event_index DESC LIMIT ?" +
  (offset ? " OFFSET ?" : "") +
  ") page ON true ORDER BY page.block DESC, page.event_index DESC";

/** The sets one history read folds at first, a multiple of the changes the
 * page needs: a run of identical sets is one change, so a window can hold
 * fewer changes than sets. A window a run fills is doubled, up to the cap. */
export const IDENTITY_HISTORY_WINDOW_FACTOR = 4;
/** The most sets one history read folds; a page that needs more is declined
 * rather than served short. */
export const IDENTITY_HISTORY_WINDOW_CAP = 16_384;

type HistoryWindowRow = AccountIdentityHistoryStateRow & {
  window_rows: number;
  block: unknown;
};

function identityRow({ coldkey, ...row }: IdentityRow) {
  return { account: ss58FromKeyHex(coldkey) ?? "", ...row };
}

export function createPgAccountIdentityStateStore(
  database: {
    state: { read: Query };
    views: { read: Query };
  },
  { historyWindow }: { historyWindow?: number } = {},
): AccountIdentityStateStore {
  const { state, views } = database;
  const key = (publicKey: string | null) => {
    if (publicKey !== null && !HEX_KEY.test(publicKey))
      throw new TypeError("Invalid native account identity key");
    return publicKey;
  };
  const store: AccountIdentityStateStore = {
    async current(publicKey) {
      const [row] = await state.read.query<IdentityRow>(CURRENT_SQL, [
        key(publicKey),
      ]);
      if (!row) return null;
      return { row: row.coldkey === null ? null : identityRow(row) };
    },
    async all() {
      return (await state.read.query<IdentityRow>(ALL_SQL)).map(identityRow);
    },
    async history(publicKey, page) {
      const coldkey = key(publicKey);
      const { limit, offset, before } = page;
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new TypeError("Invalid native account identity history page");
      if (!Number.isSafeInteger(offset) || offset < 0)
        throw new TypeError("Invalid native account identity history page");
      if (
        before !== null &&
        !(
          Number.isSafeInteger(before.block) &&
          before.block >= 0 &&
          Number.isSafeInteger(before.index) &&
          before.index >= 0
        )
      )
        throw new TypeError("Invalid native account identity history cursor");
      const covered = await views.read.query(COVERAGE_SQL, [NETWORK]);
      if (covered.length === 0) return null;
      if (coldkey === null) return [];
      let window = Math.min(
        historyWindow ?? (offset + limit) * IDENTITY_HISTORY_WINDOW_FACTOR,
        IDENTITY_HISTORY_WINDOW_CAP,
      );
      for (;;) {
        const rows = await views.read.query<HistoryWindowRow>(
          historySql(before !== null, offset > 0),
          [
            coldkey,
            NETWORK,
            ...(before === null ? [] : [before.block, before.index]),
            window + 1,
            window,
            limit,
            ...(offset > 0 ? [offset] : []),
          ],
        );
        const page = rows
          .filter((row) => row.block_number !== null)
          .map(
            ({ window_rows: _held, block: _block, ...row }) =>
              row as AccountIdentityHistoryStateRow,
          );
        const full = Number(rows[0]?.window_rows ?? 0) > window;
        if (page.length === limit || !full) return page;
        if (window >= IDENTITY_HISTORY_WINDOW_CAP)
          throw new Error(
            "Native account identity history is deeper than its read bound",
          );
        window = Math.min(window * 2, IDENTITY_HISTORY_WINDOW_CAP);
      }
    },
  };
  return Object.freeze(store);
}
