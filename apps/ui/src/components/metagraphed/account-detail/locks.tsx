import { useQuery } from "@tanstack/react-query";
import { DataTable, type DataTableColumn } from "@jsonbored/ui-kit";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { isValidSs58 } from "@/lib/metagraphed/accounts";
import { shortHash } from "@/lib/metagraphed/blocks";
import { formatAbsoluteTime, formatNumber, joinAmountUnit } from "@/lib/metagraphed/format";
import { accountLendingQuery } from "@/lib/metagraphed/lending-queries";
import { accountLocksQuery } from "@/lib/metagraphed/queries";
import type { ApiSchema } from "@/lib/metagraphed/types";
import { asRao, parseUnsignedDecimal, raoToTao, u64f64ToNumber } from "@/lib/metagraphed/units";

import { LendingPositions } from "./lending-positions";

type Card = ApiSchema<"AccountLocksArtifact">;
type Lending = ApiSchema<"AccountLending">;
type Clock = Lending["flow_clocks"][number];
type Collateral = Lending["root_stake_locked_totals"][number] & {
  allocations: Lending["short_root_collateral"];
};

const validSubnet = (n: number) => Number.isInteger(n) && n >= 0 && n <= 65535;
const validKey = (key: string) => typeof key === "string" && isValidSs58(key);
const validBlock = (n: number) => Number.isSafeInteger(n) && n >= 0;
const validClock = (bits: string | null) =>
  bits === null || parseUnsignedDecimal(bits, 128) !== null;

function exactTao(rao: string) {
  const value = parseUnsignedDecimal(rao);
  return value === null ? "—" : joinAmountUnit(raoToTao(asRao(value)), "τ");
}

// DataTable exports the value, independent of how the cell is formatted.
// 1 / 2^64 = 5^64 / 10^64, so even one clock tick exports exactly.
function exactClock(bits: string | null) {
  const raw = parseUnsignedDecimal(bits, 128);
  if (raw === null) return null;
  const scaled = (raw * 5n ** 64n).toString().padStart(65, "0");
  const fraction = scaled.slice(-64).replace(/0+$/, "");
  return scaled.slice(0, -64) + (fraction ? `.${fraction}` : "");
}

// Keep the chain's total beside its breakdown. Adding the two would double
// count the same principal. An absent total is only valid for a zero lock.
function collateralRows(lending: Lending): Collateral[] | null {
  const rows = new Map<string, Collateral>();
  for (const total of lending.root_stake_locked_totals) {
    if (!validKey(total?.hotkey) || rows.has(total.hotkey)) return null;
    rows.set(total.hotkey, { ...total, allocations: [] });
  }
  for (const lock of lending.short_root_collateral) {
    if (!validKey(lock?.hotkey) || !validSubnet(lock.netuid)) return null;
    const row: Collateral = rows.get(lock.hotkey) ?? {
      hotkey: lock.hotkey,
      locked_rao: "0",
      allocations: [],
    };
    row.allocations.push(lock);
    rows.set(lock.hotkey, row);
  }
  for (const row of rows.values()) {
    let allocated = 0n;
    for (const part of row.allocations) {
      const amount = parseUnsignedDecimal(part.locked_rao);
      if (amount === null) return null;
      allocated += amount;
    }
    if (allocated !== parseUnsignedDecimal(row.locked_rao)) return null;
  }
  return [...rows.values()];
}

const hotkey = {
  key: "hotkey",
  label: "Hotkey",
  kind: "link",
  value: (row) => row.hotkey,
  format: (_, row) => shortHash(row.hotkey) ?? row.hotkey,
  href: (row) => `/accounts/${row.hotkey}`,
} satisfies DataTableColumn<{ hotkey: string }>;

const subnet = {
  key: "netuid",
  label: "Subnet",
  kind: "link",
  value: (row) => row.netuid,
  format: (_, row) => `SN${row.netuid}`,
  href: (row) => `/subnets/${row.netuid}`,
} satisfies DataTableColumn<{ netuid: number }>;

const collateralColumns: DataTableColumn<Collateral>[] = [
  hotkey,
  {
    key: "total",
    label: "Locked TAO",
    kind: "number",
    value: (row) => exactTao(row.locked_rao),
  },
  {
    key: "allocations",
    label: "By subnet",
    wrap: true,
    value: (row) =>
      row.allocations.map((a) => `SN${a.netuid} ${exactTao(a.locked_rao)}`).join(", "),
    render: (row) => (
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        {row.allocations.map((part) => (
          <span key={part.netuid}>
            <RouterLink href={`/subnets/${part.netuid}`}>SN{part.netuid}</RouterLink>{" "}
            {exactTao(part.locked_rao)}
          </span>
        ))}
        {row.allocations.length === 0 && "—"}
      </div>
    ),
  },
];

const clockColumns: DataTableColumn<Clock>[] = [
  subnet,
  {
    key: "short",
    label: "Short clock",
    kind: "number",
    value: (row) => exactClock(row.short_opened_u64f64_bits),
    format: (_, row) => formatNumber(u64f64ToNumber(row.short_opened_u64f64_bits)),
  },
  {
    key: "long",
    label: "Long clock",
    kind: "number",
    value: (row) => exactClock(row.long_opened_u64f64_bits),
    format: (_, row) => formatNumber(u64f64ToNumber(row.long_opened_u64f64_bits)),
  },
];

function LendingEvidence({ lending }: { lending: Card["lending"] }) {
  if (
    !lending ||
    !validBlock(lending.block_number) ||
    !Array.isArray(lending.short_root_collateral) ||
    !Array.isArray(lending.root_stake_locked_totals) ||
    !Array.isArray(lending.flow_clocks) ||
    !lending.flow_clocks.every(
      (row) =>
        validSubnet(row?.netuid) &&
        validClock(row.short_opened_u64f64_bits) &&
        validClock(row.long_opened_u64f64_bits),
    )
  )
    return <p className="mg-section-note">Lending observation unavailable.</p>;
  const rows = collateralRows(lending);
  if (!rows) return <p className="mg-section-note">Lending observation unavailable.</p>;
  return (
    <>
      <p className="mg-section-note">
        <strong>Lending</strong> at{" "}
        <RouterLink className="mg-focus-ring underline" href={`/blocks/${lending.block_number}`}>
          block {formatNumber(lending.block_number)}
        </RouterLink>
        {" · "}
        {rows.length
          ? "Short collateral remains part of root stake."
          : "No short collateral recorded."}
        {lending.flow_clocks.length === 0 && " No flow clocks recorded."}
      </p>
      {rows.length > 0 && (
        <DataTable
          rows={rows}
          columns={collateralColumns}
          rowKey={(row) => row.hotkey}
          caption="Root stake locked as short collateral"
          source="account-short-collateral"
          link={RouterLink}
          mobile="cards"
          pageSize={10}
          dense
        />
      )}
      {lending.flow_clocks.length > 0 && (
        <>
          <DataTable
            rows={lending.flow_clocks}
            columns={clockColumns}
            rowKey={(row) => String(row.netuid)}
            caption="Flow decay clocks"
            source="account-lending-clocks"
            link={RouterLink}
            mobile="cards"
            pageSize={10}
            dense
            expand={(row) => (
              <div className="break-all">
                <p>Short U64F64 bits · {row.short_opened_u64f64_bits ?? "—"}</p>
                <p>Long U64F64 bits · {row.long_opened_u64f64_bits ?? "—"}</p>
              </div>
            )}
          />
          <p className="mg-section-note">
            Clocks track decay. Use the positions observation to check open contracts. Expand a row
            for exact U64F64 bits.
          </p>
        </>
      )}
    </>
  );
}

const lockColumns: DataTableColumn<Card["locks"][number]>[] = [
  subnet,
  hotkey,
  { key: "kind", label: "Lock", value: (row) => row.kind },
  {
    key: "amount",
    label: "Atomic units",
    value: (row) => row.amount,
  },
  {
    key: "maturity",
    label: "Maturity block",
    value: (row) => row.maturity_block,
    format: (_, row) => formatNumber(row.maturity_block),
  },
];

function ConvictionEvidence({ card }: { card?: Card }) {
  const captured = formatAbsoluteTime(card?.captured_at);
  if (
    !card ||
    card.lock_count == null ||
    !Array.isArray(card.locks) ||
    card.locks.length !== card.lock_count ||
    (!captured && card.lock_count === 0) ||
    !card.locks.every(
      (row) =>
        validSubnet(row?.netuid) &&
        validKey(row.hotkey) &&
        parseUnsignedDecimal(row.amount) !== null,
    )
  )
    return <p className="mg-section-note">Conviction lock census unavailable.</p>;
  return (
    <>
      <p className="mg-section-note">
        <strong>Conviction locks</strong> · {formatNumber(card.lock_count)} recorded ·{" "}
        {captured ?? "Capture time unavailable"}
      </p>
      {card.locks.length > 0 && (
        <DataTable
          rows={card.locks}
          columns={lockColumns}
          rowKey={(row) => `${row.netuid}-${row.hotkey}-${row.kind}`}
          caption="Conviction locks"
          captionHidden
          source="account-conviction-locks"
          link={RouterLink}
          mobile="cards"
          pageSize={10}
          dense
        />
      )}
    </>
  );
}

export function AccountLocks({ ss58 }: { ss58: string }) {
  const { ref, nearViewport } = useNearViewport<HTMLDivElement>("320px 0px");
  const query = useQuery({ ...accountLocksQuery(ss58), enabled: nearViewport, retry: 0 });
  const card = query.data?.data?.ss58 === ss58 ? query.data.data : undefined;
  const held = card?.lending_positions;
  // The rate is asked of the runtime only for an account that has one to pay.
  const rates = useQuery({
    ...accountLendingQuery(ss58),
    enabled:
      nearViewport && !!(held?.shorts?.length || held?.longs?.length || held?.buy_longs?.length),
    retry: 0,
  });
  return (
    <div
      id="account-locks"
      ref={ref}
      className="scroll-mt-[calc(var(--mg-sticky-offset)+var(--mg-space-3xl))] space-y-2"
    >
      {query.isError && (
        <ErrorState
          error={query.error}
          onRetry={() => void query.refetch()}
          context="account locks and Lending"
        />
      )}
      {query.isPending ? (
        <p className="mg-section-note">
          {nearViewport ? "Loading account locks and Lending…" : "Account locks and Lending"}
        </p>
      ) : card || !query.isError ? (
        <>
          {query.isError && <p className="mg-section-note">Showing the last recorded response.</p>}
          <LendingPositions data={card?.lending_positions} rates={rates.data?.data} />
          <LendingEvidence lending={card?.lending} />
          <ConvictionEvidence card={card} />
        </>
      ) : null}
    </div>
  );
}
