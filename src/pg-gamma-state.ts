// PostgreSQL implementation of the gamma state store (migration 0074, ADR
// 0029 phase 4): gamma's chain-wide switch and oracle account, its deposits
// and spends, and each subnet's service registry, written as validity ranges
// on the gamma capture's observation blocks (src/validity-ranges.ts). The
// routes read the current rows through src/typed-economics-stores.ts.
//
// It is handed the `state` source, whose search_path is the schema. One
// capture is one transaction under one advisory lock; each family keeps its
// own watermark in state.observations, so a family that did not read whole is
// skipped without holding back the others, and a block a family has already
// passed changes nothing.

import { decodeSs58 } from "./ss58.ts";
import {
  type RangeFamily,
  type RangeTransaction,
  writeValidityRanges,
} from "./validity-ranges.ts";

export interface GammaStateDatabase {
  transaction<T>(callback: (tx: RangeTransaction) => Promise<T>): Promise<T>;
}

/** One capture's gamma state at one finalized block; accounts are SS58, u64
 * values decimal text, and a family is null when it did not read whole. */
export interface GammaStateObservation {
  block: number;
  observedAtMs: number;
  network: { enabled: boolean; oracle: string | null } | null;
  deposits:
    | {
        netuid: number;
        hotkey: string;
        coldkey: string;
        balance: string;
        dailyCap: string | null;
      }[]
    | null;
  spent:
    | { netuid: number; service: string; hotkey: string; amount: string }[]
    | null;
  services: { netuid: number; hotkey: string; url: string }[] | null;
  /** Every validator basket's holdings (migration 0078); null when the
   * baskets did not read whole. */
  basketHoldings?: { hotkey: string; netuid: number; alpha: string }[] | null;
  /** MechWeightDelegate whole (migration 0078); null when not listed whole. */
  weightDelegates?:
    { mechanismIndex: number; hotkey: string; delegate: string }[] | null;
}

export interface GammaStateWriteOutcome {
  /** Families written at this block. */
  written: number;
  opened: number;
  closed: number;
}

/** Any constant the deployment does not already lock with. */
const GAMMA_STATE_LOCK = 69_000_003;

const NETUID = { name: "netuid", type: "integer" } as const;
const FAMILIES = Object.freeze({
  network: {
    family: "gamma_network",
    table: "gamma_network",
    keys: [],
    values: [
      { name: "enabled", type: "boolean" },
      { name: "oracle", type: "bytea" },
    ],
  },
  deposits: {
    family: "gamma_deposits",
    table: "gamma_deposits",
    keys: [NETUID, { name: "hotkey", type: "bytea" }],
    values: [
      { name: "coldkey", type: "bytea" },
      { name: "balance", type: "numeric" },
      { name: "daily_cap", type: "numeric" },
    ],
  },
  spent: {
    family: "gamma_spent",
    table: "gamma_spent",
    keys: [
      NETUID,
      { name: "service", type: "bytea" },
      { name: "hotkey", type: "bytea" },
    ],
    values: [{ name: "amount", type: "numeric" }],
  },
  services: {
    family: "subnet_services",
    table: "subnet_services",
    keys: [NETUID, { name: "hotkey", type: "bytea" }],
    values: [{ name: "url", type: "text" }],
  },
  basketHoldings: {
    family: "basket_holdings",
    table: "basket_holdings",
    keys: [{ name: "hotkey", type: "bytea" }, NETUID],
    values: [{ name: "alpha", type: "bigint" }],
  },
  weightDelegates: {
    family: "mech_weight_delegates",
    table: "mech_weight_delegates",
    keys: [
      { name: "mechanism_index", type: "integer" },
      { name: "hotkey", type: "bytea" },
    ],
    values: [{ name: "delegate", type: "bytea" }],
  },
} satisfies Record<string, RangeFamily>);

/** An SS58 address as its public key's hex, without 0x; refused when it does
 * not decode, since a row keyed on a wrong account is worse than none. */
export function accountHex(address: string): string {
  const decoded = decodeSs58(address);
  if (!decoded) throw new TypeError("gamma state account is not SS58");
  return Array.from(decoded.publicKey, (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

/** The rows each family's writer takes, keyed as its table is. */
export function gammaStateRows(observation: GammaStateObservation) {
  return {
    network: observation.network && [
      {
        enabled: observation.network.enabled,
        oracle:
          observation.network.oracle && accountHex(observation.network.oracle),
      },
    ],
    deposits:
      observation.deposits?.map((d) => ({
        netuid: d.netuid,
        hotkey: accountHex(d.hotkey),
        coldkey: accountHex(d.coldkey),
        balance: d.balance,
        daily_cap: d.dailyCap,
      })) ?? null,
    spent:
      observation.spent?.map((s) => ({
        netuid: s.netuid,
        service: accountHex(s.service),
        hotkey: accountHex(s.hotkey),
        amount: s.amount,
      })) ?? null,
    services:
      observation.services?.map((s) => ({
        netuid: s.netuid,
        hotkey: accountHex(s.hotkey),
        url: s.url,
      })) ?? null,
    basketHoldings:
      observation.basketHoldings?.map((h) => ({
        hotkey: accountHex(h.hotkey),
        netuid: h.netuid,
        alpha: h.alpha,
      })) ?? null,
    weightDelegates:
      observation.weightDelegates?.map((d) => ({
        mechanism_index: d.mechanismIndex,
        hotkey: accountHex(d.hotkey),
        delegate: accountHex(d.delegate),
      })) ?? null,
  };
}

export interface GammaStateStore {
  write(observation: GammaStateObservation): Promise<GammaStateWriteOutcome>;
}

export function createPgGammaStateStore(
  database: GammaStateDatabase,
): GammaStateStore {
  return Object.freeze({
    async write(observation: GammaStateObservation) {
      const rows = gammaStateRows(observation);
      return database.transaction(async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock(?::bigint)", [
          GAMMA_STATE_LOCK,
        ]);
        const marks = new Map(
          (
            await tx.query<{ family: string; block_number: string }>(
              "SELECT family, block_number::text AS block_number FROM observations " +
                `WHERE family IN (${Object.values(FAMILIES)
                  .map(() => "?")
                  .join(", ")})`,
              Object.values(FAMILIES).map((f) => f.family),
            )
          ).map((mark) => [mark.family, Number(mark.block_number)]),
        );
        const outcome: GammaStateWriteOutcome = {
          written: 0,
          opened: 0,
          closed: 0,
        };
        for (const [name, family] of Object.entries(FAMILIES) as [
          keyof typeof FAMILIES,
          RangeFamily,
        ][]) {
          const familyRows = rows[name];
          if (familyRows === null) continue;
          if ((marks.get(family.family) ?? -1) >= observation.block) continue;
          const result = await writeValidityRanges(
            tx,
            family,
            observation.block,
            familyRows,
          );
          await tx.query(
            "INSERT INTO observations (family, block_number, observed_at) " +
              "VALUES (?, ?, to_timestamp(?::double precision / 1000)) " +
              "ON CONFLICT (family) DO UPDATE SET block_number = EXCLUDED.block_number, " +
              "observed_at = EXCLUDED.observed_at",
            [family.family, observation.block, observation.observedAtMs],
          );
          outcome.written += 1;
          outcome.opened += result.opened;
          outcome.closed += result.closed;
        }
        return outcome;
      });
    },
  });
}
