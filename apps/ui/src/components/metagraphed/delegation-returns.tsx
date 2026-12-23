import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { DataTable, DefinitionsProvider, type DataTableColumn } from "@jsonbored/ui-kit";
import { AddressDisplay } from "@/components/metagraphed/address-display";
import { reasons } from "@/components/metagraphed/pool-performance";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { DEFINITIONS } from "@/lib/metagraphed/definitions";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { earlyStart } from "@/lib/metagraphed/delegation-window";
import {
  delegationReturnsQuery,
  type ReturnsSubject,
  type ReturnWindow,
} from "@/lib/metagraphed/queries";
import type { ApiSchema } from "@/lib/metagraphed/types";
import {
  formatAbsoluteTime,
  formatAtomicAmount,
  formatNumber,
  formatPct,
  formatSignedPct,
} from "@/lib/metagraphed/format";

type Return = ApiSchema<"DelegationReturn">;
const WINDOWS: ReturnWindow[] = ["1d", "7d", "30d", "90d"];
const control =
  "mg-focus-ring min-h-11 rounded border border-rule-strong px-3 text-13 hover:bg-layer aria-pressed:bg-layer aria-pressed:font-semibold";

const TERMS = {
  "Return in TAO":
    "Change in the TAO value of a fixed number of pool shares at spot prices, which is also the performance against holding TAO.",
  "Return in alpha":
    "Change in alpha per pool share after validator take, so deposits and withdrawals do not count.",
  "Return in USD": "The TAO return compounded with the change in USD per TAO.",
  "TAO drawdown": "The largest fall from a peak in the daily TAO value.",
  "Daily volatility": "The standard deviation of daily TAO returns, not annualized.",
  "Daily downside": "The root mean square of the negative daily TAO returns.",
};
const DEFINED = { ...DEFINITIONS, ...TERMS };

const change = (
  key: string,
  label: string,
  definition: keyof typeof TERMS,
  value: (row: Return) => number | null,
  demote = false,
): DataTableColumn<Return> => ({
  key,
  label,
  definition,
  demote,
  kind: "number",
  sortable: true,
  value,
  format: (cell) => formatSignedPct(typeof cell === "number" ? cell : null, 2),
});

const COLUMNS: DataTableColumn<Return>[] = [
  change("tao_return", "In TAO", "Return in TAO", (row) => row.tao_return),
  change("alpha_return", "In alpha", "Return in alpha", (row) => row.alpha_return),
  change("usd_return", "In USD", "Return in USD", (row) => row.usd_return),
  change(
    "drawdown",
    "Drawdown",
    "TAO drawdown",
    (row) => row.daily_tao_risk?.max_drawdown ?? null,
    true,
  ),
  change(
    "volatility",
    "Volatility",
    "Daily volatility",
    (row) => row.daily_tao_risk?.volatility ?? null,
    true,
  ),
  change(
    "downside",
    "Downside",
    "Daily downside",
    (row) => row.daily_tao_risk?.downside_deviation ?? null,
    true,
  ),
  {
    key: "end_alpha",
    label: "Pool",
    kind: "number",
    sortable: true,
    value: (row) => (row.end_alpha === null ? null : Number(row.end_alpha)),
    format: (_, row) => formatAtomicAmount(row.end_alpha, "α"),
  },
];
const VALIDATOR: DataTableColumn<Return> = {
  key: "hotkey",
  label: "Validator",
  kind: "identifier",
  value: (row) => row.hotkey,
  render: (row) => <AddressDisplay ss58={row.hotkey} compact fallback="—" />,
};
const SUBNET: DataTableColumn<Return> = {
  key: "netuid",
  label: "Subnet",
  kind: "link",
  sortable: true,
  value: (row) => row.netuid,
  format: (_, row) => `SN${row.netuid}`,
  href: (row) => `/subnets/${row.netuid}`,
};

function Inputs({ row }: { row: Return }) {
  return (
    <div className="grid min-w-0 gap-1 whitespace-normal break-all text-11">
      <p>
        Start {row.start_alpha ?? "unknown"} atomic α · {row.start_shares ?? "unknown"} shares
      </p>
      <p>
        End {row.end_alpha ?? "unknown"} atomic α · {row.end_shares ?? "unknown"} shares
      </p>
      {row.reasons.length ? (
        <ul className="text-ink-muted">
          {row.reasons.map((reason) => (
            <li key={reason}>{reasons[reason] ?? "Some measurements are unavailable."}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function Comparison({ subject }: { subject: ReturnsSubject }) {
  const [window, setWindow] = useState<ReturnWindow>("7d");
  useRegisterApiSource(["/api/v1/chain/delegation-returns"]);
  const query = useQuery(delegationReturnsQuery(subject, window));
  const data = query.data;
  const byValidator = "netuid" in subject;
  const subnet = byValidator ? data?.subnets[0] : undefined;
  const held = subnet?.validators;
  const caption = byValidator
    ? `SN${subject.netuid} validator returns`
    : "Delegation returns by subnet";
  return (
    <section aria-label={caption} className="grid min-w-0 gap-3 text-13">
      <div role="group" aria-label="Comparison period" className="flex flex-wrap gap-2">
        {WINDOWS.map((value) => (
          <button
            key={value}
            type="button"
            className={control}
            aria-pressed={value === window}
            onClick={() => setWindow(value)}
          >
            {value}
          </button>
        ))}
      </div>
      {query.isError ? (
        <ErrorState
          error={query.error}
          onRetry={() => void query.refetch()}
          context="delegation returns"
        />
      ) : (
        <>
          {subnet ? (
            <p role="status" className="text-11 text-ink-muted">
              {subnet.start
                ? `Block ${formatNumber(subnet.start.block_number)}, ${formatAbsoluteTime(subnet.start.captured_at)}, to block `
                : "No usable observation at the start of this period. Newest block "}
              {formatNumber(subnet.end.block_number)}, {formatAbsoluteTime(subnet.end.captured_at)}.
              {earlyStart(subnet.start_early_hours, data!.window_days)}
              {held?.tao_return != null
                ? ` Stake spread as it was at the start changed ${formatSignedPct(held.tao_return, 2)} in TAO and ${formatSignedPct(held.alpha_return, 2)} in alpha, from ${held.validators_measured} of ${held.validators} validators holding ${formatPct(held.alpha_coverage, 1)} of their alpha.`
                : null}
            </p>
          ) : null}
          <DefinitionsProvider definitions={DEFINED}>
            <DataTable
              rows={data?.returns ?? []}
              columns={[byValidator ? VALIDATOR : SUBNET, ...COLUMNS]}
              rowKey={(row) => `${row.netuid}-${row.hotkey}`}
              caption={caption}
              loading={query.isPending}
              empty="No pool is recorded here."
              pageSize={25}
              expand={(row) => <Inputs row={row} />}
              link={RouterLink}
              source="delegation-returns"
              storageKey="delegation-returns-columns"
              mobile="cards"
            />
          </DefinitionsProvider>
          <p className="text-11 text-ink-muted">
            A fixed number of pool shares at spot prices, after validator take. Exit fees, slippage
            and realized wallet gains are not included. A dash means the observations do not support
            the figure. Open a row for its inputs and the reason.
          </p>
        </>
      )}
    </section>
  );
}

/** Loads on request, so opening a page costs nothing until it is asked for. */
export function DelegationReturns({ subject }: { subject: ReturnsSubject }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="grid min-w-0 gap-3">
      <button
        type="button"
        aria-expanded={open}
        className={`${control} justify-self-start`}
        onClick={() => setOpen(!open)}
      >
        {open
          ? "Hide comparison"
          : "netuid" in subject
            ? "Compare validator returns"
            : "Compare every subnet"}
      </button>
      {open ? <Comparison subject={subject} /> : null}
    </div>
  );
}
