// PostgreSQL implementation of the account identity state store (ADR 0029
// phase 5, migration 0094; the contract and its meaning are in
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
const historySql = (cursor: boolean, offset: boolean) =>
  "WITH sets AS (" +
  "SELECT block_number, event_index, produced_at, detail -> 'identity' AS identity, " +
  "lag(detail -> 'identity') OVER (ORDER BY block_number, event_index) AS previous " +
  "FROM relation_event_rows " +
  "WHERE account = decode(?, 'hex') AND network_id = ? AND family = 'identity' " +
  "AND jsonb_typeof(detail -> 'identity') = 'object'" +
  ") " +
  "SELECT block_number::text AS block_number, event_index, " +
  "(extract(epoch FROM produced_at) * 1000)::bigint::text AS observed_at, " +
  "identity ->> 'name' AS name, identity ->> 'url' AS url, " +
  "identity ->> 'github_repo' AS github, identity ->> 'image' AS image, " +
  "identity ->> 'discord' AS discord, identity ->> 'description' AS description, " +
  "identity ->> 'additional' AS additional " +
  "FROM sets WHERE previous IS DISTINCT FROM identity" +
  (cursor ? " AND (block_number, event_index) < (?, ?)" : "") +
  " ORDER BY block_number DESC, event_index DESC LIMIT ?" +
  (offset ? " OFFSET ?" : "");

function identityRow({ coldkey, ...row }: IdentityRow) {
  return { account: ss58FromKeyHex(coldkey) ?? "", ...row };
}

export function createPgAccountIdentityStateStore(database: {
  state: { read: Query };
  views: { read: Query };
}): AccountIdentityStateStore {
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
      return await views.read.query<AccountIdentityHistoryStateRow>(
        historySql(before !== null, offset > 0),
        [
          coldkey,
          NETWORK,
          ...(before === null ? [] : [before.block, before.index]),
          limit,
          ...(offset > 0 ? [offset] : []),
        ],
      );
    },
  };
  return Object.freeze(store);
}
