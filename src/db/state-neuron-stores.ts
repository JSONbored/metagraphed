// The neuron and validator stores, answered from the state schema's
// metagraph (src/db/state-neurons.ts) once the producer has observed it
// whole, and from the D1-era documents they wrap until then: a deployment
// ahead of its first metagraph pass serves what it served before. Mainnet
// only, like the state tables.
//
// Each store keeps its contract's row shapes and orders. Two deliberate
// differences from the documents: an order or maximum by stake or emission
// compares the amounts, where the documents compared their decimal text
// byte by byte, and every row of a current read carries the newest
// observation's block and time.

import { CHAIN_PERFORMANCE_READ_COLUMNS } from "../chain-performance.ts";
import type { ChainConcentrationStore } from "../chain-concentration-store.ts";
import { NEURON_COLUMNS } from "../metagraph-neurons.ts";
import type { ColdNeuronHistoryRow } from "../neuron-daily-cold-tier.ts";
import type { NeuronAggregateStore } from "../neuron-aggregate-store.ts";
import type { NeuronDailyViewStore } from "../neuron-daily-view-store.ts";
import type { NeuronHistoryStore } from "../neuron-history-store.ts";
import {
  NEURON_ECONOMICS_FIELDS,
  type NeuronDirectoryRow,
  type NeuronLiveStore,
} from "../neuron-live-store.ts";
import type { NeuronMetricStore } from "../neuron-metric-store.ts";
import type { NeuronSnapshotStore } from "../neuron-snapshot-store.ts";
import type {
  NeuronDailyRollup,
  NeuronSummaryStore,
} from "../neuron-summary-store.ts";
import type { NeuronViewStore } from "../neuron-view-store.ts";
import {
  invalidDailyViewQuery,
  invalidNeuronViewQuery,
} from "../neuron-view-query.ts";
import { shiftIsoDate } from "../iso-date-window.ts";
import type { ValidatorEnrichmentStore } from "../validator-enrichment-store.ts";
import type { ValidatorHistoryLimits } from "../pg-validator-history.ts";
import type { ValidatorHistoryStore } from "../validator-history-store.ts";
import {
  currentNeurons,
  currentTotals,
  dailyNeurons,
  dailyTotals,
  epochDays,
  epochDaysBefore,
  hotkeyHistory,
  keyHex,
  mechanismVectors,
  metagraphObserved,
  netuidKey,
  raoText,
  slotHistory,
  type StateNeuron,
  type StateQuery,
} from "./state-neurons.ts";

type Field = keyof StateNeuron;

const NEURON_FIELDS = NEURON_COLUMNS.split(", ") as Field[];
const PERFORMANCE_FIELDS = CHAIN_PERFORMANCE_READ_COLUMNS.split(
  ", ",
) as Field[];
const DAILY_FIELDS = new Set<string>(["snapshot_date", ...NEURON_FIELDS]);

/** A rendered neuron's named fields, in the order named. The daily table's
 * `updated_at` was its write, which is the observation here. */
function project(neuron: StateNeuron, names: readonly string[]) {
  return Object.fromEntries(
    names.map((name) => [
      name,
      neuron[(name === "updated_at" ? "captured_at" : name) as Field],
    ]),
  );
}

const amount = (rao: bigint) => Number(raoText(rao));

/** Compare one field of two neurons as the documents' SQLite did (null
 * first, then numbers, then text), stake and emission by their amounts. */
function compareField(name: string, left: StateNeuron, right: StateNeuron) {
  const [a, b] =
    name === "stake_tao"
      ? [left.stake_rao, right.stake_rao]
      : name === "emission_tao"
        ? [left.emission_rao, right.emission_rao]
        : [left[name as Field], right[name as Field]];
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a < b ? -1 : 1;
}

/** An integer the state cannot key (a UID past u16) selects nothing. */
const slot = (value: number) => (value >= 0 && value <= 65535 ? value : null);

export function createStateNeuronSnapshotStore(
  state: StateQuery,
  fallback: NeuronSnapshotStore,
): NeuronSnapshotStore {
  return {
    async subnetRows(netuid, validatorsOnly) {
      if (!(await metagraphObserved(state)))
        return fallback.subnetRows(netuid, validatorsOnly);
      const key = netuidKey(netuid);
      if (key === null) return [];
      return (await currentNeurons(state, { netuid: key, validatorsOnly })).map(
        (neuron) => project(neuron, NEURON_FIELDS),
      );
    },
    // #13162: one mechanism's neurons -- its own Incentive (and rank) over
    // the subnet's other fields, with its Weights and Bonds per UID. The
    // documents hold mechanism 0 alone and no matrices, so before the first
    // metagraph pass there is nothing to answer with: null, the decline.
    async mechanismRows(netuid, mechid, validatorsOnly, uid) {
      if (!(await metagraphObserved(state))) return null;
      const key = netuidKey(netuid);
      if (key === null) return [];
      const [neurons, vectors] = await Promise.all([
        currentNeurons(state, { netuid: key, mechid, uid, validatorsOnly }),
        mechanismVectors(state, key, mechid, uid),
      ]);
      return neurons.map((neuron) => {
        const weights = vectors.weights?.get(neuron.uid);
        const bonds = vectors.bonds?.get(neuron.uid);
        return {
          ...project(neuron, NEURON_FIELDS),
          weight_targets: vectors.weights ? (weights?.targets ?? []) : null,
          weights: vectors.weights ? (weights?.values ?? []) : null,
          bond_targets: vectors.bonds ? (bonds?.targets ?? []) : null,
          bonds: vectors.bonds ? (bonds?.values ?? []) : null,
        };
      });
    },
    // The subnet owner's hotkey is the subnet routes' read, not this one's.
    burnOwner: (netuid) => fallback.burnOwner(netuid),
  };
}

// Chunks replace and delete current rows in place. A previous receipt
// survives while the next walk lands, but its full membership does not.
// Check the walk in the same statement as the rows it certifies.
const NO_NEWER_WALK =
  "NOT EXISTS (SELECT 1 FROM walks w " +
  "WHERE w.family = o.family AND w.block_number > o.block_number)";

export function createStateNeuronLiveStore(
  state: StateQuery,
  fallback: NeuronLiveStore,
): NeuronLiveStore {
  return {
    async newestCapture() {
      if (!(await metagraphObserved(state))) return fallback.newestCapture();
      // Directory publication checks this stamp before and after the fold.
      // A deletion-only chunk never advances max(current.block_time).
      const [row] = await state.query<{ ms: string }>(
        "SELECT (extract(epoch FROM o.observed_at) * 1000)::bigint::text AS ms " +
          `FROM observations o WHERE o.family = 'metagraph' AND ${NO_NEWER_WALK} ` +
          "AND EXISTS (SELECT 1 FROM metagraph_current)",
      );
      return row ? Number(row.ms) : 0;
    },
    async economicsRows(netuid) {
      if (!(await metagraphObserved(state)))
        return fallback.economicsRows(netuid);
      const scoped = netuid !== undefined;
      const key = scoped ? netuidKey(netuid) : undefined;
      if (key === null) return [];
      return (
        await currentNeurons(
          state,
          scoped ? { netuid: key } : { excludeRoot: true },
        )
      ).map((neuron) => ({
        ...(scoped ? {} : { netuid: neuron.netuid }),
        // The block and time the row was read at let the validator economics
        // routes say which metagraph they were computed from.
        ...project(neuron, [
          "uid",
          "hotkey",
          ...NEURON_ECONOMICS_FIELDS,
          "block_number",
          "captured_at",
        ]),
      }));
    },
    async directoryRows(validatorsOnly = false) {
      if (!(await metagraphObserved(state)))
        return fallback.directoryRows(validatorsOnly);
      const fields = validatorsOnly
        ? [
            "validator_trust",
            "emission_tao",
            "stake_tao",
            "block_number",
            "captured_at",
            "take",
          ]
        : [
            "validator_permit",
            "emission_tao",
            "stake_tao",
            "block_number",
            "captured_at",
          ];
      return (await currentNeurons(state, { validatorsOnly }))
        .sort(
          (a, b) =>
            compareField("hotkey", a, b) || compareField("stake_tao", b, a),
        )
        .map(
          (neuron) =>
            project(neuron, [
              "netuid",
              "uid",
              "hotkey",
              "coldkey",
              ...fields,
            ]) as NeuronDirectoryRow,
        );
    },
  };
}

export function createStateNeuronViewStore(
  state: StateQuery,
  fallback: NeuronViewStore,
): NeuronViewStore {
  return {
    async rows(query) {
      if (!(await metagraphObserved(state))) return fallback.rows(query);
      if (invalidNeuronViewQuery(query))
        throw new TypeError("Invalid native neuron view projection");
      for (const value of [query.netuid, query.uid])
        if (value !== undefined && !Number.isInteger(value))
          throw new TypeError("Invalid native neuron view identity");
      const netuid =
        query.netuid === undefined ? undefined : slot(query.netuid);
      const uid = query.uid === undefined ? undefined : slot(query.uid);
      if (netuid === null || uid === null) return [];
      const named =
        query.hotkeys ??
        (query.hotkey === undefined ? undefined : [query.hotkey]);
      if (named?.some((key) => typeof key !== "string"))
        throw new TypeError("Invalid native neuron view hotkey");
      const hotkeys = named && [
        ...new Set(named.flatMap((key) => keyHex(key) ?? [])),
      ];
      if (hotkeys?.length === 0) return [];
      const order = query.order ?? [{ column: "netuid" }, { column: "uid" }];
      // Rows arrive by subnet and UID, which a stable sort keeps for ties.
      const rows = (
        await currentNeurons(state, {
          netuid,
          uid,
          hotkeys,
          validatorsOnly: query.validatorsOnly,
          excludeRoot: query.excludeRoot,
        })
      ).sort((left, right) => {
        for (const { column, descending } of order) {
          const compared = compareField(column, left, right);
          if (compared) return descending ? -compared : compared;
        }
        return 0;
      });
      return rows
        .slice(0, query.limit)
        .map((neuron) => project(neuron, query.columns));
    },
  };
}

export function createStateNeuronMetricStore(
  state: StateQuery,
  fallback: NeuronMetricStore,
): NeuronMetricStore {
  return {
    async performanceRows() {
      if (!(await metagraphObserved(state))) return fallback.performanceRows();
      return (await currentNeurons(state)).map((neuron) =>
        project(neuron, PERFORMANCE_FIELDS),
      );
    },
    async dailyRows<Row>(
      netuid: number,
      cutoff: string | null,
      columns: readonly string[],
      limit: number,
    ) {
      if (!(await metagraphObserved(state)))
        return fallback.dailyRows<Row>(netuid, cutoff, columns, limit);
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        columns.length === 0 ||
        new Set(columns).size !== columns.length ||
        columns.some((name) => !DAILY_FIELDS.has(name))
      )
        throw new TypeError("Invalid bounded native neuron metric projection");
      const key = netuidKey(netuid);
      // A null cutoff bounds nothing in the documents' read: no rows.
      if (key === null || cutoff === null) return [];
      return (
        await dailyNeurons(
          state,
          { netuid: key },
          { fromDay: cutoff },
          "newest",
          limit,
        )
      ).map((neuron) => project(neuron, columns) as Row);
    },
  };
}

export function createStateNeuronAggregateStore(
  state: StateQuery,
  fallback: NeuronAggregateStore,
): NeuronAggregateStore {
  return {
    async aggregateRows() {
      if (!(await metagraphObserved(state))) return fallback.aggregateRows();
      return (await currentTotals(state)).map((row) => ({
        netuid: row.netuid,
        uid_count: row.neuron_count,
        validator_count: row.validator_count,
        total_stake_alpha: amount(row.stake_rao),
        max_stake_alpha: amount(row.max_stake_rao),
      }));
    },
  };
}

const rollup = (row: Awaited<ReturnType<typeof dailyTotals>>[number]) => ({
  snapshot_date: row.snapshot_date,
  neuron_count: row.neuron_count,
  validator_count: row.validator_count,
  total_stake_tao: amount(row.stake_rao),
  total_emission_tao: amount(row.emission_rao),
});

export function createStateNeuronSummaryStore(
  state: StateQuery,
  fallback: Omit<NeuronSummaryStore, "nominatorCounts">,
): Omit<NeuronSummaryStore, "nominatorCounts"> {
  async function observedPass() {
    // LEFT JOIN retains the clock for both an empty complete pass and
    // an in-progress walk. Only the latter has unknown membership.
    const rows = await state.query<{
      block: string;
      ms: string;
      ready: boolean;
      netuid: number | null;
    }>(
      "WITH pass AS (SELECT o.block_number::text AS block, " +
        "(extract(epoch FROM o.observed_at) * 1000)::bigint::text AS ms, " +
        `(${NO_NEWER_WALK}) AS ready FROM observations o WHERE o.family = 'metagraph') ` +
        "SELECT p.*, c.netuid FROM pass p LEFT JOIN metagraph_current c ON p.ready ORDER BY c.netuid",
    );
    const [pass] = rows;
    if (!pass) return null;
    return {
      capturedAt: Number(pass.ms),
      rows: pass.ready
        ? rows
            .filter((row) => row.netuid !== null)
            .map((row) => ({
              netuid: row.netuid,
              block_number: Number(row.block),
            }))
        : null,
    };
  }
  return {
    observedPass,
    async completeRows() {
      const pass = await observedPass();
      if (!pass) return fallback.completeRows();
      return pass.rows ?? [];
    },
    // Nominator counts are the stake routes' read (withStateNominatorCounts).
    async dailyValidators(startDate, endDate) {
      if (!(await metagraphObserved(state)))
        return fallback.dailyValidators(startDate, endDate);
      return (
        await dailyNeurons(
          state,
          { validatorsOnly: true },
          { days: [startDate, endDate] },
          "oldest",
        )
      )
        .sort((a, b) => a.netuid - b.netuid)
        .map((neuron) => ({
          snapshot_date: neuron.snapshot_date,
          netuid: neuron.netuid,
          hotkey: neuron.hotkey,
          validator_permit: 1,
        }));
    },
    async dailyTotals(startDate, endDate) {
      if (!(await metagraphObserved(state)))
        return fallback.dailyTotals(startDate, endDate);
      return (await dailyTotals(state, {}, { days: [startDate, endDate] })).map(
        (row) => ({ netuid: row.netuid, ...rollup(row) }),
      );
    },
    async subnetHistory(netuid, cutoff, limit, before = null) {
      if (!(await metagraphObserved(state)))
        return fallback.subnetHistory(netuid, cutoff, limit, before);
      if (
        !Number.isInteger(netuid) ||
        !Number.isSafeInteger(limit) ||
        limit < 1
      )
        throw new TypeError("Invalid native neuron history bounds");
      const key = netuidKey(netuid);
      if (key === null) return [];
      return (
        await dailyTotals(
          state,
          { netuid: key },
          { fromDay: cutoff || null, beforeDay: before || null },
          limit,
        )
      ).map(rollup) satisfies NeuronDailyRollup[];
    },
  };
}

/** One day of one neuron, in the cold tier's row shape (its flags as
 * booleans and amounts as numbers, which the history formatter reads the
 * same as the documents' 0/1 and decimal text). */
function historyRow(neuron: StateNeuron): ColdNeuronHistoryRow {
  return {
    snapshot_date: neuron.snapshot_date,
    uid: neuron.uid,
    hotkey: neuron.hotkey,
    coldkey: neuron.coldkey,
    active: neuron.active === 1,
    validator_permit: neuron.validator_permit === 1,
    rank: neuron.rank,
    trust: neuron.trust,
    validator_trust: neuron.validator_trust,
    consensus: neuron.consensus,
    incentive: neuron.incentive,
    dividends: neuron.dividends,
    emission_tao: Number(neuron.emission_tao),
    stake_tao: Number(neuron.stake_tao),
    registered_at_block: neuron.registered_at_block,
    is_immunity_period: neuron.is_immunity_period === 1,
    axon: neuron.axon,
    block_number: neuron.block_number,
    captured_at: neuron.captured_at,
    take: neuron.take,
  };
}

export function createStateNeuronHistoryStore(
  state: StateQuery,
  fallback: NeuronHistoryStore,
): NeuronHistoryStore {
  return {
    async neuronRows(netuid, uid, range, limit) {
      if (!(await metagraphObserved(state)))
        return fallback.neuronRows(netuid, uid, range, limit);
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new TypeError("Invalid neuron history limit");
      if (!Number.isInteger(netuid) || !Number.isInteger(uid))
        throw new TypeError("Invalid neuron history identity");
      const [network, held] = [slot(netuid), slot(uid)];
      if (network === null || held === null) return [];
      return (
        await slotHistory(
          state,
          network,
          held,
          { fromDay: range.lo, beforeDay: range.hi },
          limit,
        )
      ).map(historyRow);
    },
    // An account's positions are the stake routes' read, not this one's.
    accountRows: (account, netuid, range, limit) =>
      fallback.accountRows(account, netuid, range, limit),
  };
}

export function createStateNeuronDailyViewStore(
  state: StateQuery,
  fallback: NeuronDailyViewStore,
): NeuronDailyViewStore {
  return {
    async rows(query) {
      if (!(await metagraphObserved(state))) return fallback.rows(query);
      if (
        invalidDailyViewQuery(query) ||
        (query.netuid !== undefined && !Number.isInteger(query.netuid))
      )
        throw new TypeError("Invalid bounded native daily view query");
      const netuid =
        query.netuid === undefined ? undefined : netuidKey(query.netuid);
      if (netuid === null || query.days?.length === 0) return [];
      // A day's UIDs ascend within each shard of 256, so the shard order
      // is the UID order.
      return (
        await dailyNeurons(
          state,
          { netuid },
          {
            fromDay: query.fromDay,
            beforeDay: query.beforeDay,
            days: query.days,
          },
          query.oldestFirst ? "oldest" : "newest",
          query.limit,
        )
      ).map((neuron) => project(neuron, query.columns));
    },
    async window(days, requestedNetuid) {
      if (!(await metagraphObserved(state)))
        return fallback.window(days, requestedNetuid);
      if (
        days !== null &&
        (!Number.isSafeInteger(days) || days < 0 || days > 36500)
      )
        throw new TypeError("Invalid native daily window");
      const netuid =
        requestedNetuid === undefined ? undefined : netuidKey(requestedNetuid);
      if (netuid === null) return { startDate: null, endDate: null };
      const { newest, oldest } = await epochDays(state, netuid, null);
      if (newest === null || days === null)
        return { startDate: oldest, endDate: newest };
      const cutoff = shiftIsoDate(newest, -days) as string;
      return {
        startDate: (await epochDays(state, netuid, cutoff)).oldest,
        endDate: newest,
      };
    },
  };
}

/** A pool-priced amount: alpha at the day's pool price, TAO itself on the
 * root subnet, and null without a price. */
function priced(
  amountText: string,
  netuid: number,
  pool: { tao: number | null; alpha: number | null } | undefined,
) {
  if (netuid === 0) return Number(amountText);
  if (pool?.tao == null || !pool.alpha) return null;
  return Number(amountText) * (pool.tao / pool.alpha);
}

/** A read that must answer inside `millis`, or fail as the documents' did. */
async function withinDeadline<T>(read: Promise<T>, millis: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(new RangeError("Validator history exceeded its work deadline")),
      millis,
    );
  });
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}

export function createStateValidatorHistoryStore(
  state: StateQuery,
  app: StateQuery,
  fallback: ValidatorHistoryStore,
  limits: Pick<
    Required<ValidatorHistoryLimits>,
    "maxSourceRows" | "maxDurationMillis"
  >,
): ValidatorHistoryStore {
  return {
    async rows(hotkey, cutoff, limit, netuid) {
      if (!(await metagraphObserved(state)))
        return fallback.rows(hotkey, cutoff, limit, netuid);
      if (
        typeof hotkey !== "string" ||
        (cutoff !== null && typeof cutoff !== "string") ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 10000
      )
        throw new TypeError("Invalid bounded native validator history query");
      if (netuid !== undefined && !Number.isInteger(netuid))
        throw new TypeError("Invalid native validator history netuid");
      const network = netuid === undefined ? undefined : netuidKey(netuid);
      const key = keyHex(hotkey);
      if (network === null || key === null) return [];
      // A page of `limit` days needs at most that many days of each subnet,
      // and the whole read answers inside the documents' work deadline.
      const rows = await withinDeadline(
        hotkeyHistory(
          state,
          key,
          { fromDay: cutoff, cap: limit },
          network,
          network === undefined ? limits.maxSourceRows + 1 : limit,
        ),
        limits.maxDurationMillis,
      );
      if (rows.length > limits.maxSourceRows)
        throw new RangeError(
          "Validator history exceeds its complete source budget",
        );
      const pools = new Map(
        (rows.length === 0
          ? []
          : await app.query<{
              netuid: string;
              day: string;
              total: number | null;
              tao: number | null;
              alpha: number | null;
            }>(
              "SELECT s.netuid::text AS netuid, s.snapshot_date AS day, s.total_stake_tao AS total, " +
                "s.tao_in_pool_tao AS tao, s.alpha_in_pool AS alpha FROM app.subnet_snapshots s " +
                "JOIN unnest(?::bigint[], ?::text[]) k(netuid, day) " +
                "ON s.netuid = k.netuid AND s.snapshot_date = k.day",
              [
                rows.map((row) => row.netuid),
                rows.map((row) => row.snapshot_date),
              ],
            )
        ).map((pool) => [`${pool.netuid}:${pool.day}`, pool]),
      );
      const value = (row: StateNeuron) => {
        const pool = pools.get(`${row.netuid}:${row.snapshot_date}`);
        return {
          pool,
          stake: priced(row.stake_tao, row.netuid, pool),
          emission: priced(row.emission_tao, row.netuid, pool),
        };
      };
      if (network !== undefined)
        return rows.map((row) => {
          const { pool, stake, emission } = value(row);
          return {
            snapshot_date: row.snapshot_date,
            subnet_count: 1,
            netuid: row.netuid,
            uid: row.uid,
            stake_alpha: row.stake_tao,
            emission_alpha: row.emission_tao,
            validator_trust: row.validator_trust,
            consensus: row.consensus,
            dividends: row.dividends,
            take: row.take,
            validator_permit: row.validator_permit,
            subnet_total_stake: pool?.total ?? null,
            total_stake_tao: stake,
            total_emission_tao: emission,
          };
        });
      // Across subnets: one row a day of the subnets it validated on, the
      // newest `limit` such days.
      const days = new Map<
        string,
        { netuids: Set<number>; stake: number | null; emission: number | null }
      >();
      const add = (sum: number | null, next: number | null) =>
        next === null ? sum : (sum ?? 0) + next;
      for (const row of rows) {
        if (!row.validator_permit) continue;
        let day = days.get(row.snapshot_date);
        if (!day) {
          if (days.size === limit) break;
          day = { netuids: new Set(), stake: null, emission: null };
          days.set(row.snapshot_date, day);
        }
        const { stake, emission } = value(row);
        day.netuids.add(row.netuid);
        day.stake = add(day.stake, stake);
        day.emission = add(day.emission, emission);
      }
      return [...days].map(([day, sum]) => ({
        snapshot_date: day,
        subnet_count: sum.netuids.size,
        total_stake_tao: sum.stake,
        total_emission_tao: sum.emission,
      }));
    },
  };
}

export function createStateValidatorEnrichmentStore(
  state: StateQuery,
  fallback: ValidatorEnrichmentStore,
): ValidatorEnrichmentStore {
  return {
    prices: () => fallback.prices(),
    tempos: () => fallback.tempos(),
    identities: () => fallback.identities(),
    async latestCompletedCapture() {
      const observed = await metagraphObserved(state);
      return observed ? observed.ms : fallback.latestCompletedCapture();
    },
  };
}

export function createStateChainConcentrationStore(
  state: StateQuery,
  app: StateQuery,
  fallback: ChainConcentrationStore,
): ChainConcentrationStore {
  return {
    async pendingDays(beforeDay, limit) {
      if (!(await metagraphObserved(state)))
        return fallback.pendingDays(beforeDay, limit);
      const cards = await app.query<{ day: string }>(
        "SELECT day FROM app.chain_concentration_daily WHERE day < ?",
        [beforeDay],
      );
      return epochDaysBefore(
        state,
        beforeDay,
        cards.map((card) => card.day),
        limit,
      );
    },
    async dailyRows(day) {
      if (!(await metagraphObserved(state))) return fallback.dailyRows(day);
      return (await dailyNeurons(state, {}, { days: [day] }, "oldest")).map(
        (neuron) =>
          project(neuron, [
            "stake_tao",
            "emission_tao",
            "validator_permit",
            "captured_at",
            "coldkey",
            "netuid",
          ]),
      );
    },
    put: (record) => fallback.put(record),
  };
}
