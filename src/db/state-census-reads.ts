// Reads from the state schema's census (ADR 0029 phases 2 and 3, migration
// 0073) behind the stores three routes already read through:
// /api/v1/accounts/{ss58}/locks, /api/v1/subnets/{netuid}/alpha-dividends and
// /api/v1/subnets/{netuid}/mechanisms. Each answers in its store's row shape
// from the typed tables once the producer has observed the family, and from
// the app table it replaces until then, so a deployment ahead of its first
// pass serves what it served before. The locks' app table (migration 0045,
// dropped by 0091) was never written, so before the first pass the locks
// answer no rows, which is what it served.

import type { AccountLocksStore } from "../account-locks-store.ts";
import type { EmissionChangesStateStore } from "../emission-changes-state-store.ts";
import {
  GATE_PARAMS,
  GATE_PARAM_SOURCES,
  type GateParam,
} from "../emission-gate-history.ts";
import { mechanismShares } from "../chain-gamma-capture.ts";
import { accountIdFromSs58, isFinneySs58Address } from "../finney-ss58.ts";
import { encodeAccountId32 } from "../ss58.ts";
import type { SubnetAlphaDividendsStore } from "../subnet-alpha-dividends-store.ts";
import type { SubnetMechanismsStore } from "../subnet-mechanisms-store.ts";
import { SUBNET_ALPHA_DIVIDENDS_ROW_CAP } from "../pg-subnet-alpha-dividends.ts";
import { completeFrom, completeFromTime, liveFrom } from "./history-served.ts";
import { MECHANISM_LIMIT } from "./state-neurons.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** The newest block a family was observed whole at, in epoch ms, or null
 * before its first pass. */
async function observedMs(
  state: Query,
  family: string,
): Promise<string | null> {
  const [row] = await state.query<{ ms: string }>(
    "SELECT (extract(epoch FROM observed_at) * 1000)::bigint::text AS ms " +
      "FROM observations WHERE family = ?",
    [family],
  );
  return row?.ms ?? null;
}

/** A stored key (32 bytes by the table's CHECK) as SS58. */
const ss58 = (hex: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(hex, "hex"))) as string;

const byText = (left: string, right: string) =>
  Number(left > right) - Number(left < right);

export function createStateAccountLocksStore(state: Query): AccountLocksStore {
  async function read(coldkey: string) {
    if (!isFinneySs58Address(coldkey))
      throw new TypeError("Invalid native account locks identity");
    // The left join dates a measured zero in the same snapshot as the rows.
    // The old range remains valid until the next pass completes.
    const result = await state.query<{
      hotkey: string | null;
      netuid: number | null;
      amount: string | null;
      captured_at: string;
    }>(
      "SELECT encode(hotkey, 'hex') AS hotkey, netuid, locked_mass::text AS amount, " +
        "(extract(epoch FROM o.observed_at) * 1000)::bigint::text AS captured_at " +
        "FROM observations o LEFT JOIN stake_locks ON coldkey = decode(?, 'hex') " +
        "AND valid_from <= o.block_number AND (valid_to IS NULL OR valid_to > o.block_number) " +
        "WHERE o.family = 'stake_locks'",
      [Buffer.from(accountIdFromSs58(coldkey)!).toString("hex")],
    );
    const rows = result
      .filter((row) => row.hotkey !== null)
      .map((row) => ({
        hotkey: ss58(row.hotkey!),
        netuid: Number(row.netuid),
        kind: "Lock",
        amount: row.amount,
        maturity_block: null,
        captured_at: row.captured_at,
      }))
      .sort((a, b) => a.netuid - b.netuid || byText(a.hotkey, b.hotkey));
    return { rows, captured_at: result[0]?.captured_at ?? null };
  }
  return {
    read,
    rows: async (coldkey) => (await read(coldkey)).rows,
    capturedAt: () => observedMs(state, "stake_locks"),
  };
}

const DIVIDEND_ITEMS = [
  "alpha_dividends_per_subnet",
  "root_alpha_dividends_per_subnet",
] as const;

export function createStateSubnetAlphaDividendsStore(
  state: Query,
  fallback: SubnetAlphaDividendsStore,
): SubnetAlphaDividendsStore {
  return {
    async rows(netuid: number) {
      if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
        throw new TypeError("Invalid native subnet alpha dividends identity");
      const [observed] = await state.query<{ block: string }>(
        "SELECT block_number::text AS block FROM observations WHERE family = 'subnet_accounts'",
      );
      if (!observed) return fallback.rows(netuid);
      // Each item's newest epoch row through the completed pass, unnested. One
      // from before live capture is an item the subnet no longer holds.
      const rows = await state.query<{
        item: string;
        account: string;
        value: string;
        ms: string;
      }>(
        "SELECT h.name AS item, encode(u.account, 'hex') AS account, u.value::text AS value, " +
          "(max(extract(epoch FROM e.block_time) * 1000) OVER (PARTITION BY u.account))::bigint::text AS ms " +
          "FROM hyperparams h CROSS JOIN LATERAL (SELECT * FROM subnet_account_epochs x " +
          "WHERE x.netuid = ? AND x.item = h.id AND x.block_number <= ? " +
          `AND x.block_number >= ${liveFrom("subnet-accounts")} ` +
          "ORDER BY x.block_number DESC LIMIT 1) e " +
          'CROSS JOIN LATERAL unnest(e.accounts, e."values") AS u(account, value) ' +
          "WHERE h.scope = 'storage' AND h.name = ANY(?::text[])",
        [netuid, observed.block, [...DIVIDEND_ITEMS]],
      );
      const byHotkey = new Map<
        string,
        { alpha: string | null; root: string | null; ms: string }
      >();
      for (const row of rows) {
        const held = byHotkey.get(row.account) ?? {
          alpha: null,
          root: null,
          ms: row.ms,
        };
        if (row.item === DIVIDEND_ITEMS[0]) held.alpha = row.value;
        else held.root = row.value;
        byHotkey.set(row.account, held);
      }
      // The order the table's read gave: largest alpha dividend first
      // (length, then text, as a u64's digits sort), then hotkey.
      return [...byHotkey]
        .map(([account, held]) => ({
          hotkey: ss58(account),
          alpha_divs: held.alpha,
          root_alpha_divs: held.root,
          captured_at: held.ms,
        }))
        .sort(
          (a, b) =>
            (b.alpha_divs?.length ?? -1) - (a.alpha_divs?.length ?? -1) ||
            byText(b.alpha_divs ?? "", a.alpha_divs ?? "") ||
            byText(a.hotkey, b.hotkey),
        )
        .slice(0, SUBNET_ALPHA_DIVIDENDS_ROW_CAP);
    },
  };
}

export function createStateSubnetMechanismsStore(
  state: Query,
  fallback: SubnetMechanismsStore,
): SubnetMechanismsStore {
  return {
    async rows(netuid: number) {
      if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
        throw new TypeError("Invalid native subnet mechanisms identity");
      // The current record is overwritten even within an epoch. Once it
      // advances past the completed pass, only a decline is reliable.
      const [record] = await state.query<{
        values: Record<string, unknown> | null;
        ms: string | null;
      }>(
        'SELECT c."values", (extract(epoch FROM c.block_time) * 1000)::bigint::text AS ms ' +
          "FROM observations o LEFT JOIN subnet_values_current c " +
          "ON c.netuid = ? AND c.block_number <= o.block_number " +
          "WHERE o.family = 'subnet_values'",
        [netuid],
      );
      if (!record) return fallback.rows(netuid);
      if (!record.values) return [];
      const values = record.values;
      // MechanismCountCurrent defaults to 1 and SubnetEpochConsensus to
      // Yuma when the chain holds no key; the split is the runtime's own.
      const count = Number(values.mechanism_count_current ?? 1);
      if (!Number.isInteger(count) || count < 1 || count > MECHANISM_LIMIT)
        return [];
      const parts = values.mechanism_emission_split;
      const split =
        Array.isArray(parts) && parts.length === count
          ? parts.map(Number)
          : null;
      const consensus = String(
        values.subnet_epoch_consensus ?? "Yuma",
      ).toLowerCase();
      return mechanismShares(count, split).map((share, mechid) => ({
        mechid,
        emission_split: share,
        consensus_mode: consensus,
        captured_at: record.ms,
      }));
    },
  };
}

/** How far back the subnet leg reads each subnet's epoch records. */
const SUBNET_CHANGE_WINDOW = "30 days";

/** A chain parameter's change, as the SELECT below names it. */
type ParamChangeRow = {
  kind: "param";
  block_number: string;
  key: GateParam;
  predates_capture: boolean;
  value: number | null;
  previous_value: number | null;
};

/** A subnet's emission flag moving, as the SELECT below names it. */
type SubnetChangeRow = {
  kind: "subnet";
  block_number: string;
  netuid: number;
  observed_at: string;
  enabled: boolean;
  previous_enabled: boolean;
};

export function createStateEmissionChangesStore(
  state: Query,
  chain: Query,
): EmissionChangesStateStore {
  const readMarks = () =>
    state.query<{ family: string; block: string; ms: string }>(
      "SELECT family, block_number::text AS block, " +
        "(extract(epoch FROM observed_at) * 1000)::bigint::text AS ms " +
        "FROM observations WHERE family IN ('chain_params', 'subnet_values')",
    );
  return Object.freeze({
    async observed() {
      const marks = await readMarks();
      if (marks.length !== 2) return null;
      const at = new Map(
        marks.map((row) => [
          row.family,
          { block: Number(row.block), ms: Number(row.ms) },
        ]),
      );
      return {
        params: at.get("chain_params")!,
        subnets: at.get("subnet_values")!,
      };
    },
    async rows(limit: number, kind: string | undefined, param?: string) {
      const marks = await readMarks();
      if (marks.length !== 2) return null;
      const observed = new Map(marks.map((row) => [row.family, row.block]));
      // A replacement closes one range and opens its successor at the same
      // block. An unpaired close means the runtime default took effect, and
      // an unpaired open after the first pass sets a previously unset item.
      // Only U64F64 items need scaling. Rank, switches and halvings are
      // already stored as integers. A range present at the first census
      // provides a baseline. Its eventual close is a separate observation.
      // Keep the latest row of every observed key alongside the global
      // page (at most one extra per key). Otherwise a page full of bar
      // recomputations makes an older setting look absent to the loader.
      const params =
        kind === undefined || kind === "param"
          ? await state.query<ParamChangeRow>(
              // History is read from the block it is whole from; the value
              // held there is a baseline, whatever it changed from before.
              `WITH whole AS (SELECT ${completeFrom("chain-params")} AS block), ` +
                "readings AS (SELECT h.name, greatest(p.valid_from, w.block) AS valid_from, p.valid_to, " +
                "CASE WHEN p.valid_from >= w.block THEN p.changed_after END AS changed_after, " +
                "(CASE WHEN h.kind = 'u64f64' THEN p.value / 18446744073709551616 " +
                "ELSE p.value END)::float8 AS value " +
                "FROM chain_params p JOIN hyperparams h ON h.id = p.param CROSS JOIN whole w " +
                "WHERE h.scope = 'storage' AND h.name = ANY(?::text[]) " +
                "AND (p.valid_to IS NULL OR p.valid_to > w.block)), boundaries AS (" +
                "SELECT d.block, r.name AS key, " +
                "bool_or(r.changed_after IS NULL AND d.current_value IS NOT NULL) " +
                "AND max(d.previous_value) IS NULL AS predates_capture, " +
                "max(d.current_value) AS value, max(d.previous_value) AS previous_value " +
                "FROM readings r CROSS JOIN LATERAL (VALUES (r.valid_from, r.value, NULL::float8), " +
                "(r.valid_to, NULL::float8, r.value)) d(block, current_value, previous_value) " +
                "WHERE d.block <= ? " +
                "GROUP BY d.block, r.name), " +
                // Two ranges that touch under one value are no change.
                "ranked AS (SELECT *, row_number() OVER (ORDER BY block DESC, key) AS position, " +
                "row_number() OVER (PARTITION BY key ORDER BY block DESC) AS per_key " +
                "FROM boundaries WHERE value IS DISTINCT FROM previous_value) " +
                "SELECT 'param' AS kind, block::text AS block_number, key, value, previous_value, predates_capture " +
                "FROM ranked WHERE position <= ? OR per_key = 1 ORDER BY position",
              [
                param === undefined ? GATE_PARAMS : [param],
                observed.get("chain_params"),
                limit,
              ],
            )
          : [];
      const subnets =
        kind === undefined || kind === "subnet"
          ? await state.query<SubnetChangeRow>(
              // Bounded per request: each subnet's epoch records of the last
              // SUBNET_CHANGE_WINDOW, through its (netuid, block_time) index.
              "SELECT 'subnet' AS kind, w.block_number::text AS block_number, w.netuid, " +
                "(extract(epoch FROM w.block_time) * 1000)::bigint::text AS observed_at, " +
                "w.enabled, w.previous_enabled FROM subnet_values_current c CROSS JOIN LATERAL (" +
                "SELECT netuid, block_number, block_time, enabled, " +
                "lag(enabled) OVER (ORDER BY block_number) AS previous_enabled FROM (" +
                "SELECT netuid, block_number, block_time, " +
                "coalesce((\"values\"->>'subnet_emission_enabled')::boolean, true) AS enabled " +
                "FROM subnet_value_epochs e WHERE e.netuid = c.netuid AND e.block_number <= ? " +
                `AND e.block_time >= greatest(now() - ?::interval, ${completeFromTime("subnet-values")})) x) w ` +
                "WHERE w.previous_enabled IS NOT NULL AND w.enabled IS DISTINCT FROM w.previous_enabled " +
                "ORDER BY w.block_number DESC, w.netuid LIMIT ?",
              [observed.get("subnet_values"), SUBNET_CHANGE_WINDOW, limit],
            )
          : [];
      // A parameter change's time is its block's, from the chain core.
      const blocks = [...new Set(params.map((row) => row.block_number))];
      const times =
        blocks.length === 0
          ? []
          : await chain.query<{ block: string; ms: string }>(
              "SELECT block_number::text AS block, " +
                "(extract(epoch FROM produced_at) * 1000)::bigint::text AS ms " +
                "FROM blocks WHERE network_id = 'finney' AND block_number = ANY(?::bigint[])",
              [blocks],
            );
      const at = new Map(times.map((row) => [row.block, row.ms]));
      return [
        ...params.map((row) => ({
          ...row,
          observed_at: at.get(String(row.block_number)) ?? null,
          source: GATE_PARAM_SOURCES[row.key],
        })),
        ...subnets.map((row) => ({ ...row, predates_capture: false })),
      ];
    },
  });
}
