import { useQuery } from "@tanstack/react-query";
import {
  DataTable,
  FactStrip,
  RankedRails,
  SectionHead,
  type DataTableColumn,
} from "@jsonbored/ui-kit";
import { ErrorState } from "@/components/metagraphed/states";
import { RouterLink } from "@/components/metagraphed/router-link";
import { useHydrated } from "@/hooks/use-hydrated";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { shortHash } from "@/lib/metagraphed/blocks";
import { formatNumber, formatPct } from "@/lib/metagraphed/format";
import { chainHoldersQuery, chainYieldQuery } from "@/lib/metagraphed/queries";
import type { ChainHolderSubnet } from "@/lib/metagraphed/types";
import { holdersFacts, holdersNote, holdersRows, yieldFacts, yieldNote } from "./ownership-logic";

type NameOf = (netuid: number) => string;

const share = (value: unknown) => formatPct(typeof value === "number" ? value : null, 1);

/**
 * Who owns each subnet's alpha (`/chain/holders`): in how many subnets one
 * account owns a majority or all of it, and the subnets whose largest holder
 * owns the most. Evidence under Concentration, which measures how stake is
 * spread across neurons; this is the different question of who owns the
 * token. Nothing is fetched until the block nears the viewport.
 */
export function ChainHoldersEvidence({ nameOf }: { nameOf: NameOf }) {
  const { ref, nearViewport } = useNearViewport<HTMLElement>();
  useRegisterApiSource(nearViewport ? ["/api/v1/chain/holders"] : []);
  const { data, isPending, isError, error, refetch } = useQuery({
    ...chainHoldersQuery(),
    enabled: nearViewport,
    retry: 0,
  });
  const hydrated = useHydrated();
  const loading = nearViewport && (!hydrated || isPending);
  const holders = !nearViewport || loading ? null : (data?.data ?? null);
  const facts = holdersFacts(holders);
  const rows = holdersRows(holders);

  const columns: DataTableColumn<ChainHolderSubnet>[] = [
    {
      key: "netuid",
      label: "Subnet",
      kind: "link",
      value: (row) => nameOf(row.netuid),
      href: (row) => `/subnets/${row.netuid}`,
    },
    {
      key: "holders",
      label: "Holders",
      kind: "number",
      value: (row) => row.holder_count,
      format: (value) => formatNumber(typeof value === "number" ? value : null),
    },
    {
      key: "top1",
      label: "Largest holder",
      kind: "number",
      value: (row) => row.top1_share,
      format: share,
    },
    { key: "top5", label: "Top 5", kind: "number", value: (row) => row.top5_share, format: share },
    {
      key: "top10",
      label: "Top 10",
      kind: "number",
      value: (row) => row.top10_share,
      format: share,
    },
    {
      key: "top_holder",
      label: "Account",
      kind: "link",
      value: (row) => row.top_holder ?? "—",
      format: (_, row) => shortHash(row.top_holder) ?? "—",
      href: (row) => (row.top_holder ? `/accounts/${row.top_holder}` : undefined),
    },
  ];

  return (
    <section
      id="chain-holders"
      className="mg-section-evidence"
      aria-labelledby="chain-holders-heading"
      ref={ref}
    >
      <SectionHead
        id="chain-holders-heading"
        name="Alpha ownership"
        question="How much of each subnet's alpha its largest holders own."
      />
      {nearViewport && isError ? (
        <div className="mg-section-visual">
          <ErrorState error={error} onRetry={() => void refetch()} context="alpha ownership" />
        </div>
      ) : facts ? (
        <>
          <div className="mg-section-visual">
            <FactStrip cells={facts} />
          </div>
          {rows.length > 0 ? (
            <div className="mg-section-visual">
              <div className="space-y-3">
                {rows.some((row) => row.top1_share !== null) ? (
                  <RankedRails
                    items={rows
                      .filter((row) => row.top1_share !== null)
                      .slice(0, 10)
                      .map((row) => ({
                        key: String(row.netuid),
                        label: nameOf(row.netuid),
                        value: row.top1_share ?? 0,
                        ...(row.top5_share === null ? {} : { secondary: row.top5_share }),
                        href: `/subnets/${row.netuid}`,
                        detail: [
                          {
                            key: "top1",
                            label: "Largest holder",
                            value: formatPct(row.top1_share, 1),
                          },
                          {
                            key: "top5",
                            label: "Top 5",
                            value: formatPct(row.top5_share, 1),
                          },
                          {
                            key: "top10",
                            label: "Top 10",
                            value: formatPct(row.top10_share, 1),
                          },
                          {
                            key: "holders",
                            label: "Holders",
                            value: formatNumber(row.holder_count),
                          },
                        ],
                      }))}
                    formatValue={(value) => formatPct(value, 1)}
                    formatSecondary={(value) => formatPct(value, 1)}
                    max={1}
                    columns={{
                      value: "Largest",
                      name: "Subnet",
                      track: "Share of alpha",
                      secondary: "Top 5",
                    }}
                    ariaLabel="Largest alpha-holder share by subnet"
                    source="chain-holder-rails"
                  />
                ) : null}
                <DataTable
                  rows={rows}
                  columns={columns}
                  rowKey={(row) => String(row.netuid)}
                  caption="The subnets whose largest holder owns the most alpha"
                  link={RouterLink}
                  source="chain-holders"
                  pageSize={10}
                  mobile="scroll"
                  dense
                  storageKey="chain-holders-columns"
                />
              </div>
            </div>
          ) : null}
        </>
      ) : null}
      <p className="mg-section-note">
        {!nearViewport
          ? "alpha ownership per subnet · chain-direct"
          : loading
            ? "Loading alpha ownership · chain-direct"
            : isError
              ? "chain-direct · retry the affected record above"
              : holdersNote(holders)}
      </p>
    </section>
  );
}

/**
 * What a unit of stake earns (`/chain/yield`): each neuron's emission over
 * its own stake, as quantiles across every subnet. Evidence under Emission,
 * which ranks where a block's emission goes; this says what that emission
 * returns on the stake that earns it.
 */
export function ChainYieldEvidence() {
  const { ref, nearViewport } = useNearViewport<HTMLElement>();
  useRegisterApiSource(nearViewport ? ["/api/v1/chain/yield"] : []);
  const { data, isPending, isError, error, refetch } = useQuery({
    ...chainYieldQuery(),
    enabled: nearViewport,
    retry: 0,
  });
  const hydrated = useHydrated();
  const loading = nearViewport && (!hydrated || isPending);
  const yields = !nearViewport || loading ? null : (data?.data ?? null);
  const facts = yieldFacts(yields);

  return (
    <section
      id="chain-yield"
      className="mg-section-evidence"
      aria-labelledby="chain-yield-heading"
      ref={ref}
    >
      <SectionHead
        id="chain-yield-heading"
        name="Emission yield"
        question="What a neuron's stake earns in emission, across every subnet."
      />
      {nearViewport && isError ? (
        <div className="mg-section-visual">
          <ErrorState error={error} onRetry={() => void refetch()} context="emission yield" />
        </div>
      ) : (
        facts.map((cells) => (
          <div className="mg-section-visual" key={cells[0].label}>
            <FactStrip cells={cells} />
          </div>
        ))
      )}
      <p className="mg-section-note">
        {!nearViewport
          ? "per-neuron emission yield · chain-direct"
          : loading
            ? "Loading emission yield · chain-direct"
            : isError
              ? "chain-direct · retry the affected record above"
              : yieldNote(yields)}
      </p>
    </section>
  );
}
