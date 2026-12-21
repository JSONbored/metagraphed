import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  AnalyticsSection,
  DataTable,
  FactStrip,
  RankedRails,
  type DataTableColumn,
} from "@jsonbored/ui-kit";
import { AddressDisplay } from "@/components/metagraphed/address-display";
import { accountPositionsQuery } from "@/lib/metagraphed/queries";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { formatAbsoluteTime, formatNumber, joinAmountUnit } from "@/lib/metagraphed/format";
import type {
  AccountPortfolio,
  AccountPosition,
  AccountStakeBreakdown,
} from "@/lib/metagraphed/types";
import { useRelativeTime } from "@/hooks/use-time-format";
import { positionsBySubnet, type PositionRow } from "./account-detail-logic";
import { AccountLocks } from "./locks";

/**
 * The portfolio provides pool-backed stake quantities. The independent
 * position snapshots provide account-to-hotkey relationships.
 */
export function PositionsSection({
  ss58,
  nameOf,
  stakePortfolio,
  stakePending,
}: {
  ss58: string;
  nameOf: (netuid: number) => string;
  stakePortfolio?: AccountPortfolio;
  stakePending?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const formatRelative = useRelativeTime();
  const query = useQuery({ ...accountPositionsQuery(ss58), retry: 0 });
  const { data, isPending, isError } = query;
  const positions = data?.data.positions ?? [];
  const rows = positionsBySubnet(positions, nameOf);
  const unavailable = isError && !data;
  const incomplete = Boolean(data?.data.degraded);
  const stake = stakePortfolio?.stake_breakdown;
  const stakeCapturedAt = formatAbsoluteTime(stakePortfolio?.stake_captured_at);
  const pricedSubnets = stake?.subnets.filter((row) => row.stake_tao !== null).length ?? 0;
  const heldSubnets = stake?.subnets.length ?? 0;

  const stakeColumns: DataTableColumn<AccountStakeBreakdown["subnets"][number]>[] = [
    {
      key: "netuid",
      label: "Subnet",
      kind: "link",
      value: (row) => nameOf(row.netuid),
      href: (row) => `/subnets/${row.netuid}`,
    },
    {
      key: "stake_alpha",
      label: "Alpha held",
      kind: "number",
      value: (row) => row.stake_alpha,
      format: (_, row) => joinAmountUnit(formatNumber(row.stake_alpha), "α"),
    },
    {
      key: "stake_tao",
      label: "Value in TAO",
      kind: "number",
      value: (row) => row.stake_tao,
      format: (_, row) =>
        row.stake_tao === null ? "—" : joinAmountUnit(formatNumber(row.stake_tao), "τ"),
    },
    { key: "hotkey_count", label: "Hotkeys", kind: "number", value: (row) => row.hotkey_count },
    {
      key: "priced_at",
      label: "Price time",
      value: (row) => formatAbsoluteTime(row.priced_at) ?? "—",
    },
  ];

  const subnetColumns: DataTableColumn<PositionRow>[] = [
    {
      key: "netuid",
      label: "Subnet",
      kind: "link",
      value: (row) => row.label,
      href: (row) => `/subnets/${row.netuid}`,
    },
    {
      key: "hotkeys",
      label: "Hotkeys",
      kind: "number",
      value: (row) => row.hotkeys,
      format: (value) => (typeof value === "number" ? formatNumber(value) : "—"),
    },
  ];

  const columns: DataTableColumn<AccountPosition>[] = [
    {
      key: "netuid",
      label: "Subnet",
      kind: "link",
      value: (row) => nameOf(row.netuid),
      href: (row) => `/subnets/${row.netuid}`,
    },
    {
      key: "hotkey",
      label: "Hotkey",
      kind: "identifier",
      value: (row) => row.hotkey ?? "—",
      render: (row) => <AddressDisplay ss58={row.hotkey} compact fallback="—" />,
    },
  ];

  return (
    <AnalyticsSection
      id="positions"
      name="Positions"
      question="Pool-backed stake and recorded subnet ties."
      visual={
        <>
          {stake ? (
            <>
              <FactStrip
                cells={[
                  {
                    label: "Root principal",
                    value: joinAmountUnit(formatNumber(stake.root_stake_tao), "τ"),
                  },
                  {
                    label: "Subnet stake value",
                    value:
                      stake.alpha_stake_tao === null
                        ? "—"
                        : joinAmountUnit(formatNumber(stake.alpha_stake_tao), "τ"),
                  },
                ]}
              />
              <p className="mg-section-note">
                {stakeCapturedAt
                  ? `Stake snapshot ${stakeCapturedAt}`
                  : "Stake capture time unavailable"}
                {" · "}
                {heldSubnets === 0
                  ? "No subnet stake"
                  : `${formatNumber(pricedSubnets)} of ${formatNumber(heldSubnets)} held subnets priced`}
              </p>
              {stake.subnets.length > 0 ? (
                <div className="space-y-3">
                  {pricedSubnets > 0 ? (
                    <RankedRails
                      items={[...stake.subnets]
                        .filter((row) => row.stake_tao !== null)
                        .sort((a, b) => (b.stake_tao ?? 0) - (a.stake_tao ?? 0))
                        .slice(0, 10)
                        .map((row) => ({
                          key: String(row.netuid),
                          label: nameOf(row.netuid),
                          value: row.stake_tao ?? 0,
                          secondary: row.stake_alpha,
                          href: `/subnets/${row.netuid}`,
                          detail: [
                            {
                              key: "alpha",
                              label: "Alpha held",
                              value: joinAmountUnit(formatNumber(row.stake_alpha), "α"),
                            },
                            {
                              key: "hotkeys",
                              label: "Hotkeys",
                              value: formatNumber(row.hotkey_count),
                            },
                            {
                              key: "priced",
                              label: "Price time",
                              value: formatAbsoluteTime(row.priced_at) ?? "Time unavailable",
                            },
                          ],
                        }))}
                      formatValue={(value) => joinAmountUnit(formatNumber(value), "τ")}
                      formatSecondary={(value) => joinAmountUnit(formatNumber(value), "α")}
                      scale="sqrt"
                      max={Math.max(0, ...stake.subnets.map((row) => row.stake_tao ?? 0))}
                      secondaryScale="own"
                      columns={{
                        value: "Value",
                        name: "Subnet",
                        track: "Relative",
                        secondary: "Alpha held",
                      }}
                      ariaLabel="Account stake value by subnet"
                      source="account-stake-pool-rails"
                    />
                  ) : null}
                  <DataTable
                    rows={stake.subnets}
                    columns={stakeColumns}
                    rowKey={(row) => String(row.netuid)}
                    caption="Stake by subnet"
                    link={RouterLink}
                    source="account-stake-pools"
                    mobile="cards"
                    pageSize={10}
                  />
                </div>
              ) : null}
            </>
          ) : stakePending === false ? (
            <p className="mg-section-note">Pool-backed stake breakdown unavailable.</p>
          ) : null}
          <AccountLocks ss58={ss58} />
          {unavailable ? (
            <ErrorState
              error={query.error}
              onRetry={() => void query.refetch()}
              context="position snapshots"
            />
          ) : incomplete && rows.length === 0 ? (
            <p role="status">Position relationship coverage is unavailable.</p>
          ) : (
            <DataTable
              rows={rows}
              columns={subnetColumns}
              rowKey={(row) => row.key}
              caption="Recorded ties by subnet"
              link={RouterLink}
              source="account-subnet"
              loading={isPending}
              empty="No position relationships recorded in this response."
              mobile="cards"
              pageSize={10}
            />
          )}
        </>
      }
      footnote={
        isPending ? (
          "Loading position snapshots"
        ) : unavailable ? (
          "Position snapshots unavailable"
        ) : (
          <>
            {isError ? (
              <span role="status">
                Refresh failed; showing the last recorded response.{" "}
                <button
                  type="button"
                  className="mg-section-more"
                  disabled={query.isFetching}
                  onClick={() => void query.refetch()}
                >
                  {query.isFetching ? "Retrying…" : "Retry refresh"}
                </button>{" "}
              </span>
            ) : null}
            {incomplete ? "Incomplete position coverage · returned relationships only. " : null}
            Recorded ties describe account-to-hotkey relationships. Root holdings are not covered by
            this relationship snapshot. Recorded ties do not establish wallet holdings.
            {data?.data.captured_at
              ? ` Relationship snapshot ${formatRelative(data.data.captured_at)}.`
              : " Relationship capture time unavailable."}
            {data?.data.degraded?.snapshot_captured_at
              ? ` Source snapshot ${formatRelative(data.data.degraded.snapshot_captured_at)}.`
              : null}
            {data?.data.degraded?.latest_stake_event_at
              ? ` Latest recorded stake activity ${formatRelative(data.data.degraded.latest_stake_event_at)}.`
              : null}
            {positions.length > 0 && !expanded ? (
              <button type="button" className="mg-section-more" onClick={() => setExpanded(true)}>
                Show recorded relationships ({formatNumber(positions.length)})
              </button>
            ) : null}
          </>
        )
      }
    >
      {expanded ? (
        <DataTable
          rows={positions}
          columns={columns}
          rowKey={(row) => `${row.hotkey}-${row.netuid}`}
          caption="Recorded position relationships"
          link={RouterLink}
          source="account-position"
          pageSize={25}
          storageKey="account-positions-columns"
          mobile="cards"
        />
      ) : null}
    </AnalyticsSection>
  );
}
