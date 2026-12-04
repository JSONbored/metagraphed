// PostgreSQL implementation of the gamma ledger store: the current ranges of
// state.gamma_spent and state.gamma_deposits (migration 0074) and when the
// gamma capture last observed each. It is handed the `state` source, whose
// search_path is the schema, so its statements name the tables unqualified.
// Amounts are numeric(20,0) and cross as text; keys cross as hex and are
// rendered as SS58 here, as every account route renders them.
//
// Spec 498's coldkey balances (SubtensorModule.GammaBalances) come from the
// census lane (state.subnet_account_epochs, item gamma_balances): the newest
// pass of each current subnet. Their history comes from the three events
// that move them, in the relations feed (`views`, the state_views source):
// every change of GammaBalances is one of them (checked against archive
// storage from block 9,638,795, MET-7365), and the map did not exist before
// spec 498, so the sum of a subnet's events is its balances at any block.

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

/** The network the relations are read for. */
const NETWORK = "finney";

/** The block spec 498 went live at: GammaBalances is empty before it. */
export const GAMMA_BALANCES_FIRST_BLOCK = 9_638_795;

/** The most movements one subnet's balance history is summed from. Past it
 * the history declines rather than serve a sum of part of the events. */
export const GAMMA_BALANCE_EVENT_CAP = 65_536;

const BALANCE_ROWS =
  "SELECT s.netuid, u.value::text AS balance, e.block_number::text AS observed_block " +
  "FROM hyperparams h CROSS JOIN subnets s " +
  'CROSS JOIN LATERAL (SELECT x.block_number, x.accounts, x."values" FROM subnet_account_epochs x ' +
  "WHERE x.netuid = s.netuid AND x.item = h.id ORDER BY x.block_number DESC LIMIT 1) e " +
  'CROSS JOIN LATERAL unnest(e.accounts, e."values") AS u(account, value) ' +
  "WHERE h.scope = 'storage' AND h.name = 'gamma_balances' AND s.valid_to IS NULL " +
  "AND u.account = decode(?, 'hex') AND u.value > 0 " +
  "ORDER BY u.value DESC, s.netuid LIMIT ?";

const CENSUS_OBSERVED =
  "SELECT block_number::text AS block, " +
  "(extract(epoch FROM observed_at) * 1000)::bigint::text AS at " +
  "FROM observations WHERE family = 'subnet_accounts'";

/** Through which block the relations hold every event since spec 498. */
const HISTORY_COVERAGE =
  "SELECT complete_through::text AS through FROM relation_coverage " +
  "WHERE network_id = ? AND derived AND complete_from <= ?";

/** A movement's sides: whether it debits the account's balance and whether
 * it credits the counterparty's (a deposit's hotkey for the first two). A
 * transfer's side is a balance when its hotkey is None. */
const BALANCE_EVENTS =
  "SELECT block_number::text AS block, " +
  "to_char(produced_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, method, " +
  "encode(account, 'hex') AS account, encode(counterparty, 'hex') AS counterparty, " +
  "amount::text AS amount, " +
  "CASE method WHEN 'GammaDeposited' THEN true WHEN 'GammaWithdrawn' THEN false " +
  "ELSE args -> 'origin_hotkey' ->> 'name' = 'None' END AS from_balance, " +
  "CASE method WHEN 'GammaDeposited' THEN false WHEN 'GammaWithdrawn' THEN true " +
  "ELSE args -> 'destination_hotkey' ->> 'name' = 'None' END AS to_balance " +
  "FROM relation_event_rows WHERE network_id = ? AND family = 'gamma' AND netuid = ? " +
  "AND block_number <= ? AND pallet = 'SubtensorModule' " +
  "AND method IN ('GammaDeposited', 'GammaWithdrawn', 'GammaTransferred') " +
  "ORDER BY block_number, event_index LIMIT ?";

/** The deposit seed's pass: recorded only once every chunk landed. */
const SEED_OBSERVED =
  "SELECT block_number::text AS block, " +
  "to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day " +
  "FROM observations WHERE family = 'gamma_deposit_seed'";

const SEED_ROWS =
  "SELECT netuid, encode(hotkey, 'hex') AS hotkey, encode(coldkey, 'hex') AS coldkey, " +
  "balance::text AS balance FROM gamma_deposit_seed WHERE netuid = ? ORDER BY hotkey";

/** Every Gamma event that moves a deposit, in the relations feed's columns
 * (0095): who and what each names is the event's own mapping there, and a
 * GammaMoved's origin and a GammaTransferred's hotkeys come from its args. */
const DEPOSIT_EVENTS =
  "SELECT block_number::text AS block, " +
  "to_char(produced_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, method, " +
  "encode(account, 'hex') AS account, encode(counterparty, 'hex') AS counterparty, " +
  "amount::text AS amount, args -> 'origin_hotkey' AS origin_hotkey, " +
  "args -> 'destination_hotkey' AS destination_hotkey " +
  "FROM relation_event_rows WHERE network_id = ? AND family = 'gamma' AND netuid = ? " +
  "AND block_number > ? AND block_number <= ? AND pallet = 'SubtensorModule' " +
  "AND method IN ('GammaMinted', 'GammaEmissionMinted', 'GammaSpent', 'GammaMoved', " +
  "'GammaDeposited', 'GammaWithdrawn', 'GammaTransferred', 'GammaDepositClosed') " +
  "ORDER BY block_number, event_index LIMIT ?";

/** An AccountId32 as the chain core holds an event's field -- [[32 bytes]],
 * or an Option's {"name": "Some", "values": [...]} around it -- as hex; null
 * for None and for anything that is not 32 bytes. */
export function eventAccountHex(value: unknown): string | null {
  let v = value;
  for (let depth = 0; depth < 8; depth++) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const option = v as { name?: unknown; values?: unknown };
      if (option.name !== "Some") return null;
      v = option.values;
    } else if (Array.isArray(v) && v.length === 1 && Array.isArray(v[0])) {
      v = v[0];
    } else break;
  }
  if (
    !Array.isArray(v) ||
    v.length !== 32 ||
    !v.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)
  )
    return null;
  return v.map((b: number) => b.toString(16).padStart(2, "0")).join("");
}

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

export function createPgGammaLedgerStore(
  state: ReadSource,
  views: ReadSource,
): GammaLedgerStore {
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
      const [depositRows, spendRows, census, balanceRows] = await Promise.all([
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
        state.read.query<{ block: string; at: string }>(CENSUS_OBSERVED),
        state.read.query<Row>(BALANCE_ROWS, [key, GAMMA_LEDGER_ROW_CAP]),
      ]);
      const [pass] = census;
      return {
        deposits: marks.get("gamma_deposits") ?? null,
        spends: marks.get("gamma_spent") ?? null,
        depositRows: depositRows.map((row) =>
          rendered(row, ["hotkey", "coldkey"]),
        ),
        spendRows: spendRows.map((row) => rendered(row, ["service", "hotkey"])),
        balances: pass
          ? { block: Number(pass.block), observed_at_ms: Number(pass.at) }
          : null,
        balanceRows,
      };
    },

    async balanceHistory(netuid: number) {
      if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
        throw new TypeError("Invalid gamma balance history identity");
      const [coverage] = await views.read.query<{ through: string }>(
        HISTORY_COVERAGE,
        [NETWORK, GAMMA_BALANCES_FIRST_BLOCK],
      );
      if (!coverage) return null;
      const events = await views.read.query<Row>(BALANCE_EVENTS, [
        NETWORK,
        netuid,
        coverage.through,
        GAMMA_BALANCE_EVENT_CAP + 1,
      ]);
      if (events.length > GAMMA_BALANCE_EVENT_CAP) return null;
      return { through_block: Number(coverage.through), events };
    },

    async depositHistory(netuid: number) {
      if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
        throw new TypeError("Invalid gamma deposit history identity");
      const [seed] = await state.read.query<{ block: string; day: string }>(
        SEED_OBSERVED,
      );
      if (!seed) return null;
      const [coverage] = await views.read.query<{ through: string }>(
        HISTORY_COVERAGE,
        [NETWORK, Number(seed.block) + 1],
      );
      if (!coverage) return null;
      const [rows, events] = await Promise.all([
        state.read.query<Row>(SEED_ROWS, [netuid]),
        views.read.query<Row>(DEPOSIT_EVENTS, [
          NETWORK,
          netuid,
          seed.block,
          coverage.through,
          GAMMA_BALANCE_EVENT_CAP + 1,
        ]),
      ]);
      if (events.length > GAMMA_BALANCE_EVENT_CAP) return null;
      return {
        seed_block: Number(seed.block),
        seed_day: seed.day,
        through_block: Number(coverage.through),
        seed: rows,
        events: events.map((event) => ({
          ...event,
          origin_hotkey: eventAccountHex(event.origin_hotkey),
          destination_hotkey: eventAccountHex(event.destination_hotkey),
        })),
      };
    },
  });
}
