import { useEffect, useRef, useState } from "react";
import { useRouterState } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import {
  DataTable,
  FilterField,
  FilterSelect,
  RankedRails,
  SectionHead,
  type DataTableColumn,
} from "@jsonbored/ui-kit";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { useHydrated } from "@/hooks/use-hydrated";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { chainGammaQuery, gammaDepositsQuery, gammaSpendsQuery } from "@/lib/metagraphed/queries";
import {
  formatAtomicAmount,
  formatGammaUsd,
  formatTaoPerAlpha,
  formatUsd,
} from "@/lib/metagraphed/format";
import { atomicToWhole, u64f64ToNumber } from "@/lib/metagraphed/units";
import { shortHash } from "@/lib/metagraphed/blocks";
import type { ChainGammaSubnet, GammaDeposit, GammaSpend } from "@/lib/metagraphed/types";
import {
  chainGammaNote,
  chainGammaRows,
  depositCapLabel,
  depositClosedLabel,
  gammaDepositsNote,
  gammaSpendsNote,
  gammaFlag,
  type GammaScope,
} from "./chain-hub-logic";

type NameOf = (netuid: number) => string;

const alpha = (units: string | null) => formatAtomicAmount(units, "α");

type PanelProps = { nameOf: NameOf; open: boolean };

export function GammaDetails({ nameOf }: { nameOf: NameOf }) {
  const panel = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  const hash = useRouterState({ select: (state) => state.location.hash });

  // Router navigation can target a closed panel after the initial document load.
  useEffect(() => {
    const target = hash && document.getElementById(hash);
    if (!target || !panel.current?.contains(target)) return;
    panel.current.open = true;
    setOpen(true);
    target.scrollIntoView();
  }, [hash]);

  return (
    <details
      ref={panel}
      className="mt-2 min-w-0 border-t border-rule"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="mg-focus-ring min-h-11 cursor-pointer py-3 text-13">
        Gamma settings, deposits and spending
      </summary>
      <ChainGammaEvidence nameOf={nameOf} open={open} />
      <GammaDepositsEvidence nameOf={nameOf} open={open} />
      <GammaSpendsEvidence nameOf={nameOf} open={open} />
    </details>
  );
}

/**
 * Which subnets mint gamma, and the highest price each one's alpha mints it
 * at (`SubtensorModule.SubnetGamma*`, with the global `GammaEnabled`). The
 * price crosses the API as raw U64F64 bits; the table reads it as TAO per
 * alpha and keeps the bits one column away.
 *
 * Evidence under Emission splits -- gamma is where a split's gamma shares go
 * -- not an eighth page question. Nothing is fetched until the block nears
 * the viewport, and a route that has observed no capture says so.
 */
function ChainGammaEvidence({ nameOf, open }: PanelProps) {
  const { ref, nearViewport: near } = useNearViewport<HTMLElement>(undefined, open);
  const nearViewport = open && near;
  useRegisterApiSource(nearViewport ? ["/api/v1/chain/gamma"] : []);
  const [scope, setScope] = useState<GammaScope>("gamma");
  const { data, isPending, isError, error, refetch } = useQuery({
    ...chainGammaQuery(),
    enabled: nearViewport,
    retry: 0,
  });
  const hydrated = useHydrated();
  const loading = nearViewport && (!hydrated || isPending);
  const rows = loading ? [] : chainGammaRows(data?.data.subnets ?? [], scope);

  const columns: DataTableColumn<ChainGammaSubnet>[] = [
    {
      key: "netuid",
      label: "Subnet",
      kind: "link",
      value: (row) => nameOf(row.netuid),
      href: (row) => `/subnets/${row.netuid}`,
    },
    {
      key: "enabled",
      label: "Gamma",
      kind: "status",
      value: (row) => gammaFlag(row.enabled, "on", "off"),
    },
    {
      key: "whitelisted",
      label: "Whitelist",
      kind: "status",
      value: (row) => gammaFlag(row.whitelisted, "listed", "not listed"),
    },
    {
      key: "price",
      label: "Gamma price",
      kind: "number",
      sortable: true,
      value: (row) => u64f64ToNumber(row.price),
      format: (_, row) => formatTaoPerAlpha(u64f64ToNumber(row.price)),
    },
    {
      key: "pending",
      label: "Pending",
      kind: "number",
      sortable: true,
      value: (row) => atomicToWhole(row.pending_emission),
      format: (_, row) => alpha(row.pending_emission),
    },
    {
      key: "unconverted",
      label: "Unconverted",
      kind: "number",
      value: (row) => atomicToWhole(row.unconverted_emission),
      format: (_, row) => alpha(row.unconverted_emission),
    },
    {
      key: "price_bits",
      label: "Raw price",
      kind: "text",
      demote: true,
      definition: "SubnetGammaPrice as the chain stores it: U64F64 bits, TAO per alpha times 2^64.",
      value: (row) => row.price,
    },
  ];

  return (
    <section id="gamma" className="mg-section-evidence" aria-labelledby="gamma-heading" ref={ref}>
      <SectionHead
        id="gamma-heading"
        name="Gamma"
        question="Which subnets mint gamma, and the highest price each one's alpha mints it at."
        controls={
          <FilterField label="Subnets">
            <FilterSelect
              value={scope}
              onChange={(event) => setScope(event.target.value === "all" ? "all" : "gamma")}
            >
              <option value="gamma">Gamma subnets</option>
              <option value="all">Every subnet</option>
            </FilterSelect>
          </FilterField>
        }
      />
      {nearViewport && isError ? (
        <div className="mg-section-visual">
          <ErrorState error={error} onRetry={() => void refetch()} context="gamma state" />
        </div>
      ) : rows.length > 0 ? (
        <div className="mg-section-visual">
          <DataTable
            rows={rows}
            columns={columns}
            rowKey={(row) => String(row.netuid)}
            caption="Each subnet's gamma state"
            link={RouterLink}
            source="chain-gamma"
            pageSize={10}
            // Rows, not cards, on a phone: this section already holds the
            // splits table, and cards would stack a second and third tall
            // table under it -- the data wall one table per section avoids.
            mobile="scroll"
            dense
            storageKey="chain-gamma-columns"
          />
        </div>
      ) : null}
      <p className="mg-section-note">
        {!nearViewport
          ? "gamma state · chain-direct"
          : loading
            ? "Loading gamma state · chain-direct"
            : isError
              ? "chain-direct · retry the affected record above"
              : chainGammaNote(data?.data)}
      </p>
    </section>
  );
}

/**
 * The chain's gamma deposits (`SubtensorModule.GammaDeposits`): each account's
 * balance on a subnet's hotkey, in gamma units read as US dollars (10^9 gamma
 * units are one dollar), with its daily spend cap and whether it has closed.
 * Each account links to its own page.
 */
function GammaDepositsEvidence({ nameOf, open }: PanelProps) {
  const { ref, nearViewport: near } = useNearViewport<HTMLElement>(undefined, open);
  const nearViewport = open && near;
  useRegisterApiSource(nearViewport ? ["/api/v1/gamma/deposits"] : []);
  const { data, isPending, isError, error, refetch } = useQuery({
    ...gammaDepositsQuery(),
    enabled: nearViewport,
    retry: 0,
  });
  const hydrated = useHydrated();
  const loading = nearViewport && (!hydrated || isPending);
  const rows = loading ? [] : (data?.data.deposits ?? []);

  const columns: DataTableColumn<GammaDeposit>[] = [
    {
      key: "coldkey",
      label: "Account",
      kind: "link",
      value: (row) => row.coldkey,
      format: (_, row) => shortHash(row.coldkey) ?? row.coldkey,
      href: (row) => `/accounts/${row.coldkey}`,
    },
    {
      key: "hotkey",
      label: "Hotkey",
      kind: "link",
      value: (row) => row.hotkey,
      format: (_, row) => shortHash(row.hotkey) ?? row.hotkey,
      href: (row) => `/accounts/${row.hotkey}`,
    },
    {
      key: "netuid",
      label: "Subnet",
      kind: "link",
      value: (row) => nameOf(row.netuid),
      href: (row) => `/subnets/${row.netuid}`,
    },
    {
      key: "balance",
      label: "Balance",
      kind: "number",
      sortable: true,
      value: (row) => atomicToWhole(row.balance),
      format: (_, row) => formatGammaUsd(row.balance),
    },
    {
      key: "daily_cap",
      label: "Daily cap",
      kind: "number",
      value: (row) => (row.daily_cap === null ? null : atomicToWhole(row.daily_cap)),
      format: (_, row) => depositCapLabel(row.daily_cap),
    },
    {
      key: "closed_at",
      label: "State",
      kind: "text",
      value: (row) => row.closed_at,
      format: (_, row) => depositClosedLabel(row.closed_at),
    },
  ];

  return (
    <section
      id="gamma-deposits"
      className="mg-section-evidence"
      aria-labelledby="gamma-deposits-heading"
      ref={ref}
    >
      <SectionHead
        id="gamma-deposits-heading"
        name="Gamma deposits"
        question="Who holds gamma on deposit, on which subnet, and under what daily cap."
      />
      {nearViewport && isError ? (
        <div className="mg-section-visual">
          <ErrorState error={error} onRetry={() => void refetch()} context="gamma deposits" />
        </div>
      ) : rows.length > 0 ? (
        <div className="mg-section-visual">
          <div className="space-y-3">
            <RankedRails
              items={rows.slice(0, 10).map((row) => ({
                key: `${row.netuid}:${row.hotkey}`,
                label: `${nameOf(row.netuid)} · ${shortHash(row.hotkey) ?? row.hotkey}`,
                value: atomicToWhole(row.balance) ?? 0,
                ...(row.daily_cap === null
                  ? {}
                  : { secondary: atomicToWhole(row.daily_cap) ?? 0 }),
                href: `/accounts/${row.hotkey}`,
                detail: [
                  {
                    key: "balance",
                    label: "Balance",
                    value: formatGammaUsd(row.balance),
                  },
                  {
                    key: "cap",
                    label: "Daily cap",
                    value: depositCapLabel(row.daily_cap),
                  },
                  {
                    key: "state",
                    label: "State",
                    value: depositClosedLabel(row.closed_at),
                  },
                ],
              }))}
              formatValue={formatUsd}
              formatSecondary={formatUsd}
              scale="sqrt"
              columns={{
                value: "Balance",
                name: "Deposit",
                track: "Relative",
                secondary: "Daily cap",
              }}
              ariaLabel="Largest gamma deposits"
              source="gamma-deposit-rails"
            />
            <DataTable
              rows={rows}
              columns={columns}
              rowKey={(row) => `${row.netuid}:${row.hotkey}`}
              caption="Gamma deposits, largest first"
              link={RouterLink}
              source="gamma-deposits"
              pageSize={10}
              // Rows on a phone too, for the same reason as the gamma table.
              mobile="scroll"
              dense
              storageKey="gamma-deposits-columns"
            />
          </div>
        </div>
      ) : null}
      <p className="mg-section-note">
        {!nearViewport
          ? "gamma deposits · chain-direct"
          : loading
            ? "Loading gamma deposits · chain-direct"
            : isError
              ? "chain-direct · retry the affected record above"
              : gammaDepositsNote(data?.data)}
      </p>
    </section>
  );
}

/**
 * The chain's gamma spend totals (`SubtensorModule.GammaSpent`): what each
 * hotkey has spent at each service on a subnet, read as US dollars. Each
 * hotkey and service links to its own page, where its gamma is itemised.
 */
function GammaSpendsEvidence({ nameOf, open }: PanelProps) {
  const { ref, nearViewport: near } = useNearViewport<HTMLElement>(undefined, open);
  const nearViewport = open && near;
  useRegisterApiSource(nearViewport ? ["/api/v1/gamma/spends"] : []);
  const { data, isPending, isError, error, refetch } = useQuery({
    ...gammaSpendsQuery(),
    enabled: nearViewport,
    retry: 0,
  });
  const hydrated = useHydrated();
  const loading = nearViewport && (!hydrated || isPending);
  const rows = loading ? [] : (data?.data.spends ?? []);

  const columns: DataTableColumn<GammaSpend>[] = [
    {
      key: "hotkey",
      label: "Spender",
      kind: "link",
      value: (row) => row.hotkey,
      format: (_, row) => shortHash(row.hotkey) ?? row.hotkey,
      href: (row) => `/accounts/${row.hotkey}`,
    },
    {
      key: "service",
      label: "Service",
      kind: "link",
      value: (row) => row.service,
      format: (_, row) => shortHash(row.service) ?? row.service,
      href: (row) => `/accounts/${row.service}`,
    },
    {
      key: "netuid",
      label: "Subnet",
      kind: "link",
      value: (row) => nameOf(row.netuid),
      href: (row) => `/subnets/${row.netuid}`,
    },
    {
      key: "amount",
      label: "Spent",
      kind: "number",
      sortable: true,
      value: (row) => atomicToWhole(row.amount),
      format: (_, row) => formatGammaUsd(row.amount),
    },
  ];

  return (
    <section
      id="gamma-spends"
      className="mg-section-evidence"
      aria-labelledby="gamma-spends-heading"
      ref={ref}
    >
      <SectionHead
        id="gamma-spends-heading"
        name="Gamma spends"
        question="Which hotkeys have spent gamma at which services, and how much in all."
      />
      {nearViewport && isError ? (
        <div className="mg-section-visual">
          <ErrorState error={error} onRetry={() => void refetch()} context="gamma spends" />
        </div>
      ) : rows.length > 0 ? (
        <div className="mg-section-visual">
          <div className="space-y-3">
            <RankedRails
              items={rows.slice(0, 10).map((row) => ({
                key: `${row.netuid}:${row.service}:${row.hotkey}`,
                label: `${nameOf(row.netuid)} · ${shortHash(row.hotkey) ?? row.hotkey}`,
                value: atomicToWhole(row.amount) ?? 0,
                href: `/accounts/${row.hotkey}`,
                detail: [
                  {
                    key: "spent",
                    label: "Spent",
                    value: formatGammaUsd(row.amount),
                  },
                  {
                    key: "service",
                    label: "Service",
                    value: shortHash(row.service) ?? row.service,
                  },
                ],
              }))}
              formatValue={formatUsd}
              scale="sqrt"
              columns={{ value: "Spent", name: "Spender", track: "Relative" }}
              ariaLabel="Largest gamma spends"
              source="gamma-spend-rails"
            />
            <DataTable
              rows={rows}
              columns={columns}
              rowKey={(row) => `${row.netuid}:${row.service}:${row.hotkey}`}
              caption="Gamma spend totals, largest first"
              link={RouterLink}
              source="gamma-spends"
              pageSize={10}
              mobile="scroll"
              dense
              storageKey="gamma-spends-columns"
            />
          </div>
        </div>
      ) : null}
      <p className="mg-section-note">
        {!nearViewport
          ? "gamma spends · chain-direct"
          : loading
            ? "Loading gamma spends · chain-direct"
            : isError
              ? "chain-direct · retry the affected record above"
              : gammaSpendsNote(data?.data)}
      </p>
    </section>
  );
}
