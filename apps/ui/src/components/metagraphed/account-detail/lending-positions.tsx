import { DataTable, type DataTableColumn } from "@jsonbored/ui-kit";
import { RouterLink } from "@/components/metagraphed/router-link";
import { isValidSs58 } from "@/lib/metagraphed/accounts";
import { formatNumber, formatPct, joinAmountUnit } from "@/lib/metagraphed/format";
import type { AccountLendingRates } from "@/lib/metagraphed/lending-queries";
import type { ApiSchema } from "@/lib/metagraphed/types";
import {
  asRao,
  asRawAlpha,
  parseUnsignedDecimal,
  raoToTao,
  rawAlphaToAlpha,
} from "@/lib/metagraphed/units";

type Observation = ApiSchema<"AccountLendingPositions">;
type Position =
  | (Observation["shorts"][number] & { side: "Short" })
  | (Observation["longs"][number] & { side: "Long" | "Buy long" });

function tao(raw: string) {
  return joinAmountUnit(raoToTao(asRao(BigInt(raw))), "τ");
}

function alpha(raw: string) {
  return joinAmountUnit(rawAlphaToAlpha(asRawAlpha(BigInt(raw))), "α");
}

const unsigned = (raw: string) => parseUnsignedDecimal(raw) !== null;

function positions(data: Observation): Position[] | null {
  if (
    !Number.isSafeInteger(data.block_number) ||
    data.block_number < 0 ||
    !Array.isArray(data.shorts) ||
    !Array.isArray(data.longs) ||
    !Array.isArray(data.buy_longs)
  )
    return null;
  const rows: Position[] = [
    ...data.shorts.map((row) => ({ ...row, side: "Short" as const })),
    ...data.longs.map((row) => ({ ...row, side: "Long" as const })),
    ...data.buy_longs.map((row) => ({ ...row, side: "Buy long" as const })),
  ];
  const seen = new Set<string>();
  for (const row of rows) {
    const key = row.side + row.netuid;
    if (
      seen.has(key) ||
      !Number.isInteger(row.netuid) ||
      row.netuid < 1 ||
      row.netuid > 65535 ||
      !Number.isSafeInteger(row.opened_at_block) ||
      row.opened_at_block < 0 ||
      row.opened_at_block > data.block_number ||
      !Number.isSafeInteger(row.charge_by_block) ||
      row.charge_by_block < row.opened_at_block ||
      !unsigned(row.lifted_tao_rao)
    )
      return null;
    seen.add(key);
    if (row.side === "Short") {
      if (
        !["lift", "mint"].includes(row.funding) ||
        !unsigned(row.collateral_tao_rao) ||
        !unsigned(row.owed_alpha_rao) ||
        !unsigned(row.proceeds_tao_rao) ||
        (row.interest_base_tao_rao !== null && !unsigned(row.interest_base_tao_rao))
      )
        return null;
    } else if (
      typeof row.hotkey !== "string" ||
      !isValidSs58(row.hotkey) ||
      !unsigned(row.collateral_alpha_rao) ||
      !unsigned(row.lifted_alpha_rao)
    )
      return null;
  }
  return rows.sort((a, b) => b.opened_at_block - a.opened_at_block || a.netuid - b.netuid);
}

type LiveShort = NonNullable<AccountLendingRates["shorts"]>[number];
type LiveLong = NonNullable<AccountLendingRates["longs"]>[number];
type Live = LiveShort | LiveLong;

/** The runtime's reading of one indexed position. A position closed and opened
 * again since has another opening block, and is not this one. */
function liveOf(rates: AccountLendingRates | undefined, row: Position): Live | undefined {
  const rows: Live[] =
    (row.side === "Short"
      ? rates?.shorts
      : row.side === "Long"
        ? rates?.longs
        : rates?.buy_longs) ?? [];
  return rows.find(
    (live) => live.netuid === row.netuid && live.opened_at_block === row.opened_at_block,
  );
}

const rate = (bps: number | null | undefined) => (bps == null ? "—" : formatPct(bps / 10_000, 2));

const columns = (rates?: AccountLendingRates): DataTableColumn<Position>[] => [
  { key: "side", label: "Position", value: (row) => row.side },
  {
    key: "netuid",
    label: "Subnet",
    kind: "link",
    value: (row) => row.netuid,
    format: (_, row) => `SN${row.netuid}`,
    href: (row) => `/subnets/${row.netuid}`,
  },
  {
    key: "collateral",
    label: "Collateral",
    value: (row) =>
      row.side === "Short" ? tao(row.collateral_tao_rao) : alpha(row.collateral_alpha_rao),
  },
  { key: "lifted", label: "Lifted TAO", value: (row) => tao(row.lifted_tao_rao) },
  {
    key: "rate",
    label: "Rate a year",
    kind: "number",
    value: (row) => liveOf(rates, row)?.rate_bps ?? null,
    format: (_, row) => rate(liveOf(rates, row)?.rate_bps),
  },
  {
    key: "opened",
    label: "Opened at block",
    kind: "link",
    value: (row) => row.opened_at_block,
    format: (_, row) => formatNumber(row.opened_at_block),
    href: (row) => `/blocks/${row.opened_at_block}`,
  },
  {
    key: "charge_by",
    label: "Charge by block",
    value: (row) => row.charge_by_block,
    format: (_, row) => formatNumber(row.charge_by_block),
  },
];

const liveTao = (raw: string) => (unsigned(raw) ? tao(raw) : "an unknown amount");

function LiveDetails({ live }: { live?: Live }) {
  if (!live) return <p>Current rate unavailable.</p>;
  return (
    <>
      <p>
        Rate · {rate(live.rate_bps)} a year, from a subnet rate of {rate(live.subnet_rate_bps)}
      </p>
      <p>
        {"debt_value_tao_rao" in live
          ? `Owed alpha is worth ${liveTao(live.debt_value_tao_rao)}`
          : `Collateral would sell for ${liveTao(live.sale_value_tao_rao)}`}
      </p>
      <p>
        The chain ends it between blocks {formatNumber(live.ends_from_block)} and{" "}
        {formatNumber(live.ends_by_block)}
      </p>
    </>
  );
}

function Details({ row, live }: { row: Position; live?: Live }) {
  if (row.side === "Short")
    return (
      <div className="space-y-1">
        <LiveDetails live={live} />
        <p>Funding · {row.funding === "mint" ? "Mint" : "Lift"}</p>
        <p>Alpha owed · {alpha(row.owed_alpha_rao)}</p>
        <p>Proceeds · {tao(row.proceeds_tao_rao)}</p>
        <p>
          Interest base · {tao(row.interest_base_tao_rao ?? row.proceeds_tao_rao)}
          {row.interest_base_tao_rao === null && " (from proceeds)"}
        </p>
        <p>
          Collateral includes any locked root stake. Lifted TAO is reserved for return to the pool.
        </p>
      </div>
    );
  return (
    <div className="space-y-1 break-all">
      <LiveDetails live={live} />
      <p>
        Collateral hotkey · <RouterLink href={`/accounts/${row.hotkey}`}>{row.hotkey}</RouterLink>
      </p>
      <p>Lifted alpha · {alpha(row.lifted_alpha_rao)}</p>
      <p>
        {row.side === "Buy long"
          ? "Lifted TAO buys alpha that stays locked with the collateral."
          : "The holder receives the lifted TAO."}
      </p>
    </div>
  );
}

export function LendingPositions({
  data,
  rates,
}: {
  data?: Observation | null;
  rates?: AccountLendingRates;
}) {
  const rows = data && positions(data);
  if (!rows || !data) return <p className="mg-section-note">Open Lending positions unavailable.</p>;
  return (
    <>
      <p className="mg-section-note">
        <strong>Open Lending positions</strong> at{" "}
        <RouterLink className="mg-focus-ring underline" href={`/blocks/${data.block_number}`}>
          block {formatNumber(data.block_number)}
        </RouterLink>
        {rows.length
          ? " · “Charge by” marks the end of the next interest window. Expand a position for details."
          : " · No open positions recorded."}
      </p>
      {rows.length > 0 && (
        <DataTable
          rows={rows}
          columns={columns(rates)}
          rowKey={(row) => row.side + row.netuid}
          caption="Open Lending positions"
          captionHidden
          source="account-lending-positions"
          link={RouterLink}
          mobile="cards"
          pageSize={10}
          dense
          expand={(row) => <Details row={row} live={liveOf(rates, row)} />}
        />
      )}
    </>
  );
}
