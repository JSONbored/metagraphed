// PostgreSQL implementation of the account-proxies store (#13166): one
// bounded read of the current rows of state.proxies (ADR 0029 phase 5,
// migration 0094), the validity ranges the producer's complete reads of
// Proxy.Proxies keep. Handed the `state` source, whose search_path is the
// schema, so the tables are named unqualified.
//
// The delegate crosses as the hex of its key and is rendered as its address
// here; ordering by the key is ordering by the address (src/state-account-
// keys.ts). captured_at is the `proxies` observation's time: every current
// row is what the newest read saw, and with no observation there is no read
// to serve, so the join yields nothing -- the builder's "no capture" decline.
import type { AccountProxiesStore } from "./account-proxies-store.ts";
import { finneyKeyHex, ss58FromKeyHex } from "./state-account-keys.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** The row the SELECT below produces, named so the read is drift-covered. */
type ProxyRow = {
  delegate: string;
  proxy_type: string;
  /** bigint announcement delay in blocks, crossed as text. */
  delay: string;
  deposit: string | null;
  /** The observation's epoch-ms, crossed as text. */
  captured_at: string;
};

/** The hard row bound: the chain holds at most MaxProxies (32) proxies a
 * delegator, so one read is capped well above any it can hold. */
export const ACCOUNT_PROXIES_ROW_CAP = 256;

const PROXIES_SQL =
  "SELECT encode(p.delegate, 'hex') AS delegate, p.proxy_type, p.delay::text AS delay, " +
  "p.deposit::text AS deposit, " +
  "(extract(epoch FROM o.observed_at) * 1000)::bigint::text AS captured_at " +
  "FROM proxies p JOIN observations o ON o.family = 'proxies' " +
  "WHERE p.delegator = decode(?, 'hex') AND p.valid_to IS NULL " +
  `ORDER BY p.delegate, p.proxy_type, p.delay LIMIT ${ACCOUNT_PROXIES_ROW_CAP}`;

export function createPgAccountProxiesStore(database: {
  read: Query;
}): AccountProxiesStore {
  return {
    async rows(delegator: string) {
      // Same identity bound the routes enforce; a store must not widen a
      // malformed address into a scan nothing can have asked for.
      const key = finneyKeyHex(delegator);
      if (key === null)
        throw new TypeError("Invalid native account proxies identity");
      const rows = await database.read.query<ProxyRow>(PROXIES_SQL, [key]);
      return rows.map((row) => ({
        ...row,
        delegate: ss58FromKeyHex(row.delegate) ?? "",
      }));
    },
  };
}
