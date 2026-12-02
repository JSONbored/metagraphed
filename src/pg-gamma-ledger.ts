// PostgreSQL implementation of the gamma ledger store: the current ranges of
// state.gamma_spent and state.gamma_deposits (migration 0074) and when the
// gamma capture last observed each. It is handed the `state` source, whose
// search_path is the schema, so its statements name the tables unqualified.
// Amounts are numeric(20,0) and cross as text; keys cross as hex and are
// rendered as SS58 here, as every account route renders them.

import type {
  GammaLedgerObservation,
  GammaLedgerStore,
} from "./gamma-ledger-store.ts";
import { encodeAccountId32 } from "./ss58.ts";

type Row = Record<string, unknown>;

interface ReadSource {
  read: {
    query<T = Row>(text: string, values?: unknown[]): Promise<T[]>;
  };
}

/** The most rows one answer carries. Mainnet held 163 spend totals and 185
 * deposits on 2026-12-01, so the cap bounds a read, not today's answer. */
export const GAMMA_LEDGER_ROW_CAP = 1024;

const OBSERVED =
  "SELECT family, block_number::text AS block, " +
  "(extract(epoch FROM observed_at) * 1000)::bigint::text AS at " +
  "FROM observations WHERE family IN ('gamma_spent', 'gamma_deposits')";

const SPEND_COLUMNS =
  "netuid, encode(service, 'hex') AS service, encode(hotkey, 'hex') AS hotkey, " +
  "amount::text AS amount, valid_from::text AS since_block";

/** A key the table holds as 32 bytes (its CHECK), read back as hex. */
function ss58(hex: unknown): string | null {
  return encodeAccountId32(
    Uint8Array.from(String(hex).match(/../g)!, (b) => parseInt(b, 16)),
  );
}

function rendered(row: Row, keys: readonly string[]): Row {
  const out: Row = { ...row };
  for (const key of keys) out[key] = ss58(row[key]);
  return out;
}

export function createPgGammaLedgerStore(state: ReadSource): GammaLedgerStore {
  async function observed(): Promise<Map<string, GammaLedgerObservation>> {
    const rows = await state.read.query<{
      family: string;
      block: string;
      at: string;
    }>(OBSERVED);
    return new Map(
      rows.map((row) => [
        row.family,
        { block: Number(row.block), observed_at_ms: Number(row.at) },
      ]),
    );
  }

  return Object.freeze({
    async spends() {
      const observation = (await observed()).get("gamma_spent");
      if (!observation) return null;
      // The window totals run before LIMIT, so they cover every row.
      const rows = await state.read.query<Row>(
        `SELECT ${SPEND_COLUMNS}, count(*) OVER () AS total_count, ` +
          "sum(amount) OVER ()::text AS total_amount " +
          "FROM gamma_spent WHERE valid_to IS NULL " +
          "ORDER BY gamma_spent.amount DESC, netuid, service, hotkey LIMIT ?",
        [GAMMA_LEDGER_ROW_CAP],
      );
      const [first] = rows;
      return {
        observation,
        rows: rows.map(({ total_count: _c, total_amount: _t, ...row }) =>
          rendered(row, ["service", "hotkey"]),
        ),
        count: Number(first?.total_count ?? 0),
        total: String(first?.total_amount ?? "0"),
      };
    },

    async account(publicKeyHex: string) {
      if (!/^[0-9a-f]{64}$/.test(publicKeyHex))
        throw new TypeError("Invalid gamma ledger account key");
      const marks = await observed();
      const key = publicKeyHex;
      const [depositRows, spendRows] = await Promise.all([
        state.read.query<Row>(
          "SELECT netuid, encode(hotkey, 'hex') AS hotkey, " +
            "encode(coldkey, 'hex') AS coldkey, balance::text AS balance, " +
            "daily_cap::text AS daily_cap, valid_from::text AS since_block, " +
            "coldkey = decode(?, 'hex') AS owned, hotkey = decode(?, 'hex') AS held " +
            "FROM gamma_deposits WHERE valid_to IS NULL " +
            "AND (coldkey = decode(?, 'hex') OR hotkey = decode(?, 'hex')) " +
            "ORDER BY gamma_deposits.balance DESC, netuid, gamma_deposits.hotkey LIMIT ?",
          [key, key, key, key, GAMMA_LEDGER_ROW_CAP],
        ),
        state.read.query<Row>(
          `SELECT ${SPEND_COLUMNS}, hotkey = decode(?, 'hex') AS made, ` +
            "service = decode(?, 'hex') AS received " +
            "FROM gamma_spent WHERE valid_to IS NULL " +
            "AND (hotkey = decode(?, 'hex') OR service = decode(?, 'hex')) " +
            "ORDER BY gamma_spent.amount DESC, netuid, service, hotkey LIMIT ?",
          [key, key, key, key, GAMMA_LEDGER_ROW_CAP],
        ),
      ]);
      return {
        deposits: marks.get("gamma_deposits") ?? null,
        spends: marks.get("gamma_spent") ?? null,
        depositRows: depositRows.map((row) =>
          rendered(row, ["hotkey", "coldkey"]),
        ),
        spendRows: spendRows.map((row) => rendered(row, ["service", "hotkey"])),
      };
    },
  });
}
