// The subnet reads from the state schema (ADR 0029 phase 2, migration 0070):
// hyperparameters, identities and owners as the producer's subnet-state pass
// keeps them in state.subnet_hyperparams, state.subnet_identities and
// state.subnets, rendered in the row shapes the app tables they replace
// served (subnet_hyperparams and its history, subnet_identity_history,
// subnet_ownership and its history). Each read answers null until the
// producer has observed its family, so the caller keeps the app table's
// answer until then.
//
// A stored hyperparameter is its runtime variant's raw integer; the API's
// fields are those integers in the units the routes publish: u16 ratios over
// 65535, rao as TAO, U64F64 and I32F32 as their fixed-point values, flags as
// 0/1. Keys are 32-byte public keys, rendered as SS58. A block's time is the
// chain core's own (chain.blocks), so an observation's time is when its
// block was produced.

import type { NeuronSnapshotStore } from "../neuron-snapshot-store.ts";
import { encodeAccountId32 } from "../ss58.ts";
import type { SubnetEnrichmentStore } from "../subnet-enrichment-store.ts";
import { formatSubnetHyperparams } from "../subnet-hyperparams.ts";
import { hyperparamsHash } from "../subnet-hyperparams-history.ts";
import { identityHash } from "../subnet-identity-history.ts";
import { sanitizeIdentityHistoryFields } from "../chain-identity-sanitize.ts";
import { completeFrom } from "./history-served.ts";
import { createSubnetHistoryReads } from "./subnet-history-state.ts";
import type {
  SubnetStatePage,
  SubnetStateStore,
} from "../subnet-state-store.ts";
import type { ValidatorEnrichmentStore } from "../validator-enrichment-store.ts";

type Row = Record<string, unknown>;

interface Query {
  query<T = Row>(text: string, values?: unknown[]): Promise<T[]>;
}

type Convert = (raw: bigint) => number;

const ratio: Convert = (raw) => Number(raw) / 65_535;
const integer: Convert = (raw) => Number(raw);
const flag: Convert = (raw) => (raw === 0n ? 0 : 1);
const tao: Convert = (raw) => Number(raw) / 1e9;
const fixed64: Convert = (raw) => Number(raw) / 2 ** 64;
const fixed32: Convert = (raw) => Number(raw) / 2 ** 32;

/** Each API field, the get_subnet_hyperparams_v3 name it is read from, and
 * its unit: the mapping the poller applied before it wrote the app tables. */
export const HYPERPARAM_FIELDS: readonly (readonly [
  string,
  string,
  Convert,
])[] = [
  ["kappa_ratio", "kappa", ratio],
  ["immunity_period", "immunity_period", integer],
  ["min_allowed_weights", "min_allowed_weights", integer],
  ["max_weight_limit_ratio", "max_weights_limit", ratio],
  ["tempo", "tempo", integer],
  ["weights_version", "weights_version", integer],
  ["weights_rate_limit", "weights_rate_limit", integer],
  ["activity_cutoff", "activity_cutoff", integer],
  ["activity_cutoff_factor", "activity_cutoff_factor", integer],
  ["registration_allowed", "registration_allowed", flag],
  ["target_regs_per_interval", "target_regs_per_interval", integer],
  ["min_burn_tao", "min_burn", tao],
  ["max_burn_tao", "max_burn", tao],
  ["burn_half_life", "burn_half_life", integer],
  ["burn_increase_mult", "burn_increase_mult", fixed64],
  ["bonds_moving_avg_raw", "bonds_moving_avg", integer],
  ["max_regs_per_block", "max_regs_per_block", integer],
  ["serving_rate_limit", "serving_rate_limit", integer],
  ["max_validators", "max_validators", integer],
  ["commit_reveal_period", "commit_reveal_period", integer],
  ["commit_reveal_enabled", "commit_reveal_weights_enabled", flag],
  ["alpha_high_ratio", "alpha_high", ratio],
  ["alpha_low_ratio", "alpha_low", ratio],
  ["liquid_alpha_enabled", "liquid_alpha_enabled", flag],
  ["alpha_sigmoid_steepness", "alpha_sigmoid_steepness", fixed32],
  ["yuma_version", "yuma_version", integer],
  ["subnet_is_active", "subnet_is_active", flag],
  ["transfers_enabled", "transfers_enabled", flag],
  ["bonds_reset_enabled", "bonds_reset_enabled", flag],
  ["user_liquidity_enabled", "user_liquidity_enabled", flag],
  ["owner_cut_enabled", "owner_cut_enabled", flag],
  ["owner_cut_auto_lock_enabled", "owner_cut_auto_lock_enabled", flag],
  ["min_childkey_take_ratio", "min_childkey_take", ratio],
];

/** The runtime names the API serves; a change to any other is no entry. */
const SERVED_NAMES = HYPERPARAM_FIELDS.map(([, name]) => name);

/** Where the hyperparameters' history is whole from. */
const WHOLE_FROM = completeFrom("subnet-hyperparams");

/** The API's fields from the raw values held at one block, by runtime name.
 * A name the runtime does not answer is null, as the poller sent it. */
export function hyperparamsRow(values: ReadonlyMap<string, string>): Row {
  return Object.fromEntries(
    HYPERPARAM_FIELDS.map(([field, name, convert]) => {
      const raw = values.get(name);
      return [field, raw === undefined ? null : convert(BigInt(raw))];
    }),
  );
}

/** The identity fields the identity routes serve, in their hash's order. */
const IDENTITY_FIELDS = [
  "subnet_name",
  "symbol",
  "description",
  "github_repo",
  "subnet_url",
  "discord",
  "logo_url",
] as const;

/** A stored key (32 bytes by the table's CHECK) as SS58. */
const ss58 = (hex: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(hex, "hex"))) as string;

export function createPgSubnetStateStore(
  state: Query,
  chain: Query,
): SubnetStateStore {
  /** The newest block a family was observed whole at, and its time. */
  async function observed(family: string) {
    const [row] = await state.query<{ block: string; ms: string }>(
      "SELECT block_number::text AS block, " +
        "(extract(epoch FROM observed_at) * 1000)::bigint::text AS ms " +
        "FROM observations WHERE family = ?",
      [family],
    );
    return row ? { block: Number(row.block), ms: Number(row.ms) } : null;
  }

  /** Each block's time in epoch ms, for the blocks the chain core holds. */
  async function times(blocks: readonly number[]) {
    if (blocks.length === 0) return new Map<number, number>();
    const rows = await chain.query<{ block: string; ms: string }>(
      "SELECT block_number::text AS block, " +
        "(extract(epoch FROM COALESCE(produced_at, observed_at)) * 1000)::bigint::text AS ms " +
        "FROM blocks WHERE network_id = 'finney' AND block_number = ANY(?::bigint[])",
      [[...new Set(blocks)].map(String)],
    );
    const held = new Map(
      rows.map((row) => [Number(row.block), Number(row.ms)]),
    );
    // A block before the chain core's headers is dated by the history walk
    // that recorded it (migration 0128).
    const missing = [...new Set(blocks)].filter((block) => !held.has(block));
    if (missing.length === 0) return held;
    const walked = await state.query<{ block: string; ms: string }>(
      "SELECT block_number::text AS block, " +
        "(extract(epoch FROM block_time) * 1000)::bigint::text AS ms " +
        "FROM block_times WHERE block_number = ANY(?::bigint[])",
      [missing.map(String)],
    );
    for (const row of walked) held.set(Number(row.block), Number(row.ms));
    return held;
  }

  /** Every served value one subnet held at each of `blocks`. */
  async function hyperparamsAt(netuid: number, blocks: readonly number[]) {
    const rows = await state.query<{
      block: string;
      name: string;
      value: string;
    }>(
      "SELECT c.block::text AS block, h.name, p.value::text AS value " +
        "FROM unnest(?::bigint[]) AS c(block) JOIN subnet_hyperparams p ON p.netuid = ? " +
        "AND p.valid_from <= c.block AND (p.valid_to IS NULL OR p.valid_to > c.block) " +
        "JOIN hyperparams h ON h.id = p.param WHERE h.name = ANY(?::text[])",
      [blocks.map(String), netuid, SERVED_NAMES],
    );
    const byBlock = new Map<number, Map<string, string>>(
      blocks.map((block) => [block, new Map()]),
    );
    for (const row of rows)
      byBlock.get(Number(row.block))!.set(row.name, row.value);
    return byBlock;
  }

  /** The current values, grouped by netuid: one subnet's through the
   * current-row index, or every subnet's. */
  async function currentHyperparams(netuid: number | null) {
    const select =
      "SELECT p.netuid, h.name, p.value::text AS value FROM subnet_hyperparams p " +
      "JOIN hyperparams h ON h.id = p.param WHERE p.valid_to IS NULL AND h.name IN (SELECT jsonb_array_elements_text(?::jsonb))";
    const rows = await state.query<{
      netuid: number;
      name: string;
      value: string;
    }>(
      netuid === null
        ? `${select} ORDER BY p.netuid`
        : `${select} AND p.netuid = ?`,
      netuid === null
        ? [JSON.stringify(SERVED_NAMES)]
        : [JSON.stringify(SERVED_NAMES), netuid],
    );
    const byNetuid = new Map<number, Map<string, string>>();
    for (const row of rows) {
      const held = byNetuid.get(Number(row.netuid)) ?? new Map();
      held.set(row.name, row.value);
      byNetuid.set(Number(row.netuid), held);
    }
    return byNetuid;
  }

  /** The identity revisions: a row whose served fields differ from its
   * subnet's previous row, with the token symbol its subnet held then. One
   * subnet's through its key, or every subnet's newest first. */
  async function identityRevisions(
    netuid: number | null,
    { limit, offset, before }: SubnetStatePage,
  ) {
    const rows = await state.query<Row & { netuid: number; block: string }>(
      "SELECT r.netuid, r.valid_from::text AS block, r.subnet_name, s.token_symbol AS symbol, " +
        "r.description, r.github_repo, r.subnet_url, r.discord, r.logo_url FROM (" +
        "SELECT i.*, lag(ROW(subnet_name, github_repo, subnet_url, discord, description, logo_url)) " +
        "OVER (PARTITION BY netuid ORDER BY valid_from) AS previous FROM subnet_identities i" +
        (netuid === null ? "" : " WHERE netuid = ?") +
        ") r LEFT JOIN subnets s ON s.netuid = r.netuid AND s.valid_from <= r.valid_from " +
        "AND (s.valid_to IS NULL OR s.valid_to > r.valid_from) WHERE r.previous IS DISTINCT FROM " +
        "ROW(r.subnet_name, r.github_repo, r.subnet_url, r.discord, r.description, r.logo_url) " +
        "AND (?::bigint IS NULL OR r.valid_from < ?::bigint) " +
        "ORDER BY r.valid_from DESC, r.netuid LIMIT ? OFFSET ?",
      [...(netuid === null ? [] : [netuid]), before, before, limit, offset],
    );
    const at = await times(rows.map((row) => Number(row.block)));
    return Promise.all(
      rows.map(async (row) => {
        const block = Number(row.block);
        const snapshot = sanitizeIdentityHistoryFields(
          Object.fromEntries(
            IDENTITY_FIELDS.map((field) => [field, row[field] ?? null]),
          ),
        );
        return {
          netuid: Number(row.netuid),
          block_number: block,
          observed_at: at.get(block) ?? null,
          ...Object.fromEntries(
            IDENTITY_FIELDS.map((field) => [field, row[field] ?? null]),
          ),
          identity_hash: await identityHash(snapshot),
        };
      }),
    );
  }

  /** The current owner keys (SubnetOwnerHotkey, SubnetOwner) that decide
   * each subnet's burn UIDs (src/burn-uids.ts), whatever its MinerBurned
   * reads. One subnet's, or every one's. */
  async function burning(netuid: number | null) {
    if (!(await observed("subnets"))) return null;
    // Both keys are NOT NULL, 32 bytes, by the table's own CHECK (0070).
    const rows = await state.query<{
      netuid: number;
      hotkey: string;
      coldkey: string;
    }>(
      "SELECT netuid, encode(owner_hotkey, 'hex') AS hotkey, encode(owner_coldkey, 'hex') AS coldkey " +
        "FROM subnets WHERE valid_to IS NULL" +
        (netuid === null ? " ORDER BY netuid" : " AND netuid = ?"),
      netuid === null ? [] : [netuid],
    );
    return rows.map((row) => ({
      netuid: Number(row.netuid),
      hotkey: ss58(row.hotkey),
      coldkey: ss58(row.coldkey),
    }));
  }

  const history = createSubnetHistoryReads(state, chain, observed);
  return Object.freeze({
    async hyperparams(netuid: number) {
      const mark = await observed("subnet_hyperparams");
      if (!mark) return null;
      const held = (await currentHyperparams(netuid)).get(netuid);
      return {
        row: held
          ? {
              ...hyperparamsRow(held),
              block_number: mark.block,
              captured_at: mark.ms,
            }
          : null,
      };
    },

    async allHyperparams() {
      const mark = await observed("subnet_hyperparams");
      if (!mark) return null;
      return [...(await currentHyperparams(null))].map(([netuid, held]) => ({
        netuid,
        ...hyperparamsRow(held),
        block_number: mark.block,
        captured_at: mark.ms,
      }));
    },

    async hyperparamsHistory(netuid: number, page: SubnetStatePage) {
      if (!(await observed("subnet_hyperparams"))) return null;
      // A served value changes where one of its rows opens or closes, unless
      // the row it touches there holds the same value: a walk's last range and
      // the first live row do. The block is an entry while the subnet still
      // holds a served value there. History is read from the block it is whole
      // from, where the values held are the first entry.
      const blocks = await state.query<{ block: string }>(
        "WITH served AS (SELECT id FROM hyperparams WHERE name = ANY(?::text[])), " +
          `spans AS (SELECT param, value, greatest(valid_from, ${WHOLE_FROM}) AS valid_from, valid_to ` +
          "FROM subnet_hyperparams WHERE netuid = ? AND param IN (SELECT id FROM served) " +
          `AND (valid_to IS NULL OR valid_to > ${WHOLE_FROM})), ` +
          "changes AS (SELECT s.valid_from AS block FROM spans s WHERE NOT EXISTS (SELECT 1 FROM spans p " +
          "WHERE p.param = s.param AND p.valid_to = s.valid_from AND p.value = s.value) " +
          "UNION SELECT s.valid_to FROM spans s WHERE s.valid_to IS NOT NULL AND NOT EXISTS (SELECT 1 FROM spans n " +
          "WHERE n.param = s.param AND n.valid_from = s.valid_to AND n.value = s.value)) " +
          "SELECT c.block::text AS block FROM changes c " +
          "WHERE (?::bigint IS NULL OR c.block < ?::bigint) AND EXISTS (" +
          "SELECT 1 FROM subnet_hyperparams p WHERE p.netuid = ? " +
          "AND p.param IN (SELECT id FROM served) AND p.valid_from <= c.block " +
          "AND (p.valid_to IS NULL OR p.valid_to > c.block)) " +
          "ORDER BY c.block DESC LIMIT ? OFFSET ?",
        [
          SERVED_NAMES,
          netuid,
          page.before,
          page.before,
          netuid,
          page.limit,
          page.offset,
        ],
      );
      const at = blocks.map((row) => Number(row.block));
      const [values, clock] = await Promise.all([
        hyperparamsAt(netuid, at),
        times(at),
      ]);
      return Promise.all(
        at.map(async (block) => {
          const row = hyperparamsRow(values.get(block)!);
          return {
            block_number: block,
            observed_at: clock.get(block) ?? null,
            ...row,
            hyperparams_hash: await hyperparamsHash(
              formatSubnetHyperparams(row),
            ),
          };
        }),
      );
    },

    async hyperparamChanges(netuid: number, field: string) {
      const mapped = HYPERPARAM_FIELDS.find(([name]) => name === field);
      if (!mapped) throw new TypeError(`Unknown hyperparameter field ${field}`);
      if (!(await observed("subnet_hyperparams"))) return null;
      const [, name, convert] = mapped;
      const rows = await state.query<{ block: string; value: string }>(
        `SELECT greatest(p.valid_from, ${WHOLE_FROM})::text AS block, p.value::text AS value ` +
          "FROM subnet_hyperparams p JOIN hyperparams h ON h.id = p.param WHERE p.netuid = ? AND h.name = ? " +
          `AND (p.valid_to IS NULL OR p.valid_to > ${WHOLE_FROM}) ` +
          "AND NOT EXISTS (SELECT 1 FROM subnet_hyperparams q WHERE q.netuid = p.netuid AND q.param = p.param " +
          `AND q.valid_to = p.valid_from AND q.valid_to > ${WHOLE_FROM} AND q.value = p.value) ` +
          "ORDER BY p.valid_from",
        [netuid, name],
      );
      const at = await times(rows.map((row) => Number(row.block)));
      return rows.map((row) => ({
        observed_at: at.get(Number(row.block)) ?? null,
        value: convert(BigInt(row.value)),
      }));
    },

    async identityHistory(netuid: number, page: SubnetStatePage) {
      if (!(await observed("subnet_identities"))) return null;
      return identityRevisions(netuid, page);
    },

    async identityChanges(limit: number) {
      if (!(await observed("subnet_identities"))) return null;
      return identityRevisions(null, { limit, offset: 0, before: null });
    },

    async owner(netuid: number) {
      if (!(await observed("subnets"))) return null;
      const [row] = await state.query<{ hotkey: string; coldkey: string }>(
        "SELECT encode(owner_hotkey, 'hex') AS hotkey, encode(owner_coldkey, 'hex') AS coldkey " +
          "FROM subnets WHERE netuid = ? AND valid_to IS NULL",
        [netuid],
      );
      return {
        owner: row
          ? { hotkey: ss58(row.hotkey), coldkey: ss58(row.coldkey) }
          : null,
      };
    },

    async owners() {
      const mark = await observed("subnets");
      if (!mark) return null;
      const rows = await state.query<{ netuid: number; coldkey: string }>(
        "SELECT netuid, encode(owner_coldkey, 'hex') AS coldkey FROM subnets " +
          "WHERE valid_to IS NULL ORDER BY netuid",
      );
      return {
        rows: rows.map((row) => ({
          netuid: Number(row.netuid),
          owner_coldkey: ss58(row.coldkey),
        })),
        captured_at: new Date(mark.ms).toISOString(),
      };
    },

    async ownerObservations(netuid: number) {
      const read = await history.timeline(netuid);
      if (!read) return null;
      const observations: Row[] = read.subnets.map((row) => {
        const proof = read.confirmations?.get(
          `owner_changed:${row.valid_from}`,
        );
        const walked = row.valid_from < (read.walk?.subnets_floor ?? 0);
        const block = proof?.block_number ?? row.valid_from;
        return {
          owner_coldkey: row.owner_coldkey,
          captured_at: read.times[block] ?? null,
          block_number: proof || walked ? block : null,
          registered_at_block: row.registered_at_block,
          registered_at: read.times[row.registered_at_block] ?? null,
          ...(proof && {
            event_method: proof.event_method,
            event_index: proof.event_index,
            extrinsic_index: proof.extrinsic_index ?? null,
          }),
        };
      });
      const last = read.subnets.at(-1);
      if (last?.valid_to === null)
        observations.push({
          owner_coldkey: last.owner_coldkey,
          captured_at: read.observed_ms,
          block_number: null,
          registered_at_block: last.registered_at_block,
          registered_at: read.times[last.registered_at_block] ?? null,
        });
      return observations;
    },

    async burnOwner(netuid: number) {
      const held = await burning(netuid);
      if (!held) return null;
      const row = held[0];
      return {
        owner: row ? { hotkey: row.hotkey, coldkey: row.coldkey } : null,
      };
    },

    burnOwners: () => burning(null),

    ...history,
  });
}

/** The validator enrichment store with its tempos read from the state
 * schema once the producer has observed the hyperparameters. */
export function withStateTempos(
  store: ValidatorEnrichmentStore,
  subnets: SubnetStateStore,
): ValidatorEnrichmentStore {
  return {
    ...store,
    async tempos() {
      const rows = await subnets.allHyperparams();
      return rows === null
        ? store.tempos()
        : rows.map((row) => ({
            netuid: Number(row.netuid),
            tempo: row.tempo as number | null,
          }));
    },
  };
}

/** The neuron snapshot store with its burn owner read from the state
 * schema once the producer has observed subnets. */
export function withStateBurnOwner(
  store: NeuronSnapshotStore,
  subnets: SubnetStateStore,
): NeuronSnapshotStore {
  return {
    ...store,
    async burnOwner(netuid) {
      const held = await subnets.burnOwner(netuid);
      return held === null ? store.burnOwner(netuid) : held.owner;
    },
  };
}

/** The subnet enrichment store with its owner read from the state schema
 * once the producer has observed subnets. */
export function withStateOwnerColdkey(
  store: SubnetEnrichmentStore,
  subnets: SubnetStateStore,
): SubnetEnrichmentStore {
  return {
    ...store,
    async ownerColdkey(netuid) {
      const held = await subnets.owner(netuid);
      return held === null
        ? store.ownerColdkey(netuid)
        : (held.owner?.coldkey ?? null);
    },
  };
}
