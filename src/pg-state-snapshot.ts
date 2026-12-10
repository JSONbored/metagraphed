// PostgreSQL implementation of the state-snapshot store: each family's
// complete read replaces its app tables in one transaction, so a route never
// reads half of one pass beside half of another. Families serialize on an
// advisory lock, and a read older than the one already stored is refused
// rather than written over a newer one.
import type { StateSnapshot } from "../schemas-src/state-snapshot.ts";
import type { PgTransaction } from "./pg-pool.ts";
import type { PgStoreRuntime } from "./pg-store-runtime.ts";
import {
  STATE_SNAPSHOT_STALE,
  type StateSnapshotReceipt,
  type StateSnapshotStore,
} from "./state-snapshot-store.ts";

type Column = readonly [name: string, type: "text" | "bigint" | "boolean"];

const BATCH = 1000;

/** All identifiers and types here are fixed local declarations, never input. */
async function replaceTable(
  tx: PgTransaction,
  table: string,
  columns: readonly Column[],
  rows: readonly Record<string, unknown>[],
  capturedAt: number,
): Promise<number> {
  await tx.run(`DELETE FROM app.${table}`, []);
  const names = columns.map(([name]) => name);
  for (let start = 0; start < rows.length; start += BATCH)
    await tx.run(
      `INSERT INTO app.${table} (${names.join(",")},captured_at) ` +
        `SELECT ${names.map((name) => `r.${name}`).join(",")},? ` +
        `FROM jsonb_to_recordset(?::jsonb) AS ` +
        `r(${columns.map(([name, type]) => `${name} ${type}`).join(",")})`,
      [capturedAt, JSON.stringify(rows.slice(start, start + BATCH))],
    );
  return rows.length;
}

/** The newest capture a table holds, or null when it is empty. */
async function newest(tx: PgTransaction, table: string) {
  const row = await tx.first<{ newest: string | null }>(
    `SELECT max(captured_at)::text AS newest FROM app.${table}`,
    [],
  );
  return row?.newest == null ? null : Number(row.newest);
}

const PROXIES: readonly Column[] = [
  ["delegator", "text"],
  ["delegate", "text"],
  ["proxy_type", "text"],
  ["delay", "bigint"],
  ["deposit", "text"],
];
const DIVIDENDS: readonly Column[] = [
  ["netuid", "bigint"],
  ["hotkey", "text"],
  ["alpha_divs", "text"],
  ["root_alpha_divs", "text"],
];
const ANNOUNCEMENTS: readonly Column[] = [
  ["coldkey", "text"],
  ["new_coldkey", "text"],
  ["announcement_hash", "text"],
  ["execute_at", "bigint"],
  ["disputed", "boolean"],
  ["disputed_at", "bigint"],
  ["policy_snapshot", "boolean"],
];
const SUCCESSORS: readonly Column[] = [
  ["key", "text"],
  ["kind", "text"],
  ["netuid", "bigint"],
  ["successor", "text"],
  ["root", "text"],
];

/** The families kept in app tables. identities, evm-associations and
 * storage are state validity ranges only (src/pg-relation-ranges.ts); swap
 * and alpha-assets are read from the market schema's pool samples, so their
 * passes are acknowledged and keep nothing. */
type UnkeptFamily =
  | "identities"
  | "evm-associations"
  | "storage"
  | "swap"
  | "alpha-assets";
type AppSnapshot = Exclude<StateSnapshot, { family: UnkeptFamily }>;
const isAppSnapshot = (snapshot: StateSnapshot): snapshot is AppSnapshot =>
  snapshot.family !== "identities" &&
  snapshot.family !== "evm-associations" &&
  snapshot.family !== "storage" &&
  snapshot.family !== "swap" &&
  snapshot.family !== "alpha-assets";

/** Each family's anchor table: the one whose newest capture orders reads. */
const ANCHOR: Readonly<Record<AppSnapshot["family"], string>> = {
  proxies: "proxies",
  "alpha-dividends": "subnet_alpha_dividends",
  "coldkey-swaps": "coldkey_swap_policy",
};

async function write(
  tx: PgTransaction,
  snapshot: AppSnapshot,
): Promise<Record<string, number>> {
  const at = snapshot.captured_at;
  switch (snapshot.family) {
    case "proxies":
      return {
        proxies: await replaceTable(tx, "proxies", PROXIES, snapshot.rows, at),
      };
    case "alpha-dividends":
      return {
        subnet_alpha_dividends: await replaceTable(
          tx,
          "subnet_alpha_dividends",
          DIVIDENDS,
          snapshot.rows,
          at,
        ),
      };
    case "coldkey-swaps":
      // A capture series, newest row wins (migration 0053): one row a pass.
      await tx.run(
        "INSERT INTO app.coldkey_swap_policy " +
          "(captured_at,announcement_delay,reannouncement_delay) " +
          "VALUES (?,?,?) ON CONFLICT (captured_at) DO NOTHING",
        [
          at,
          snapshot.policy.announcement_delay,
          snapshot.policy.reannouncement_delay,
        ],
      );
      return {
        coldkey_swap_announcements: await replaceTable(
          tx,
          "coldkey_swap_announcements",
          ANNOUNCEMENTS,
          snapshot.announcements,
          at,
        ),
        key_successors: await replaceTable(
          tx,
          "key_successors",
          SUCCESSORS,
          snapshot.successors,
          at,
        ),
        coldkey_swap_policy: 1,
      };
  }
}

export function createPgStateSnapshotStore(
  runtime: Pick<PgStoreRuntime, "transaction">,
): StateSnapshotStore {
  return {
    async replace(snapshot): Promise<StateSnapshotReceipt> {
      if (!isAppSnapshot(snapshot))
        return {
          family: snapshot.family,
          block_number: snapshot.block_number,
          rows: {},
        };
      const rows = await runtime.transaction(
        async (tx) => {
          await tx.run("SELECT pg_advisory_xact_lock(hashtext(?))", [
            `state-snapshot:${snapshot.family}`,
          ]);
          const held = await newest(tx, ANCHOR[snapshot.family]);
          if (held !== null && held > snapshot.captured_at)
            throw new Error(
              `${STATE_SNAPSHOT_STALE}: ${snapshot.family} holds a newer read`,
            );
          return write(tx, snapshot);
        },
        { isolation: "read committed" },
      );
      return {
        family: snapshot.family,
        block_number: snapshot.block_number,
        rows,
      };
    },
  };
}
