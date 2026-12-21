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
import { mechanismShares } from "../chain-gamma-capture.ts";
import { accountIdFromSs58, isFinneySs58Address } from "../finney-ss58.ts";
import { encodeAccountId32 } from "../ss58.ts";
import type { SubnetAlphaDividendsStore } from "../subnet-alpha-dividends-store.ts";
import type { SubnetMechanismsStore } from "../subnet-mechanisms-store.ts";
import { SUBNET_ALPHA_DIVIDENDS_ROW_CAP } from "../pg-subnet-alpha-dividends.ts";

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
      if ((await observedMs(state, "subnet_accounts")) === null)
        return fallback.rows(netuid);
      // Each item's newest epoch row for the subnet, unnested.
      const rows = await state.query<{
        item: string;
        account: string;
        value: string;
        ms: string;
      }>(
        "SELECT h.name AS item, encode(u.account, 'hex') AS account, u.value::text AS value, " +
          "(max(extract(epoch FROM e.block_time) * 1000) OVER (PARTITION BY u.account))::bigint::text AS ms " +
          "FROM hyperparams h CROSS JOIN LATERAL (SELECT * FROM subnet_account_epochs x " +
          "WHERE x.netuid = ? AND x.item = h.id ORDER BY x.block_number DESC LIMIT 1) e " +
          'CROSS JOIN LATERAL unnest(e.accounts, e."values") AS u(account, value) ' +
          "WHERE h.scope = 'storage' AND h.name = ANY(?::text[])",
        [netuid, [...DIVIDEND_ITEMS]],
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
      if ((await observedMs(state, "subnet_values")) === null)
        return fallback.rows(netuid);
      const [record] = await state.query<{
        values: Record<string, unknown>;
        ms: string;
      }>(
        'SELECT "values", (extract(epoch FROM block_time) * 1000)::bigint::text AS ms ' +
          "FROM subnet_values_current WHERE netuid = ?",
        [netuid],
      );
      if (!record) return [];
      const values = record.values;
      // MechanismCountCurrent defaults to 1 and SubnetEpochConsensus to
      // Yuma when the chain holds no key; the split is the runtime's own.
      const count = Number(values.mechanism_count_current ?? 1);
      const split = Array.isArray(values.mechanism_emission_split)
        ? values.mechanism_emission_split.map(Number)
        : null;
      const consensus = String(
        values.subnet_epoch_consensus ?? "Yuma",
      ).toLowerCase();
      if (!Number.isInteger(count) || count < 1) return [];
      return mechanismShares(count, split).map((share, mechid) => ({
        mechid,
        emission_split: share,
        consensus_mode: consensus,
        captured_at: record.ms,
      }));
    },
  };
}

/** The emission gate's chain parameters, by the census's names. Each is a
 * U64F64 whose served value is its bits over 2^64, as the sampler before it
 * read them. */
/** How far back the subnet leg reads each subnet's epoch records. */
const SUBNET_CHANGE_WINDOW = "30 days";

const EMISSION_PARAMS = [
  "emission_gate_bar",
  "emission_bar_quantile",
  "emission_gate_exponent",
] as const;

/** A chain parameter's change, as the SELECT below names it. */
type ParamChangeRow = {
  kind: "param";
  block_number: string;
  key: string;
  value: number;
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
  return Object.freeze({
    async rows(limit: number, kind: string | undefined) {
      if (
        (await observedMs(state, "chain_params")) === null ||
        (await observedMs(state, "subnet_values")) === null
      )
        return null;
      const params =
        kind === undefined || kind === "param"
          ? await state.query<ParamChangeRow>(
              "SELECT 'param' AS kind, p.valid_from::text AS block_number, h.name AS key, " +
                "(p.value / 18446744073709551616)::float8 AS value, " +
                "(lag(p.value) OVER (PARTITION BY p.param ORDER BY p.valid_from) / 18446744073709551616)::float8 AS previous_value " +
                "FROM chain_params p JOIN hyperparams h ON h.id = p.param WHERE h.name = ANY(?::text[]) " +
                "ORDER BY p.valid_from DESC LIMIT ?",
              [[...EMISSION_PARAMS], limit],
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
                "(\"values\"->>'subnet_emission_enabled')::boolean AS enabled " +
                "FROM subnet_value_epochs e WHERE e.netuid = c.netuid " +
                "AND e.block_time >= now() - ?::interval) x) w " +
                "WHERE w.previous_enabled IS NOT NULL AND w.enabled IS DISTINCT FROM w.previous_enabled " +
                "ORDER BY w.block_number DESC LIMIT ?",
              [SUBNET_CHANGE_WINDOW, limit],
            )
          : [];
      // A parameter change's time is its block's, from the chain core.
      const blocks = params.map((row) => String(row.block_number));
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
        // A parameter's first row is a value, not a change.
        ...params
          .filter((row) => row.previous_value !== null)
          .map((row) => ({
            ...row,
            observed_at: at.get(String(row.block_number)) ?? null,
            predates_capture: false,
            source: "governance",
          })),
        ...subnets.map((row) => ({ ...row, predates_capture: false })),
      ];
    },
  });
}
