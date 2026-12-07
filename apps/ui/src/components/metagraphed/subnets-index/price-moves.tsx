import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AnalyticsSection, BrandIcon, Heatmap } from "@jsonbored/ui-kit";
import { EmptyState, ErrorState } from "@/components/metagraphed/states";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { economicsQuery } from "@/lib/metagraphed/queries";
import { PRICE_MOVE_COLUMNS, PRICE_MOVES_FEATURED, priceMoveRows } from "./market-map-logic";

/**
 * Section 3 — every subnet's alpha price move over 1h, 1d, 7d and 1m at once,
 * in the market map's order, so a subnet that is red today and green on the
 * month reads as one row. Same economics projection as the sections above:
 * no request of its own.
 */
export function PriceMovesSection({ nameOf }: { nameOf: (netuid: number) => string }) {
  const [expanded, setExpanded] = useState(false);
  const { ref, nearViewport } = useNearViewport("0px 0px");
  const economics = useQuery({ ...economicsQuery({ fields: "directory" }), retry: 0 });
  const rows = useMemo(
    () => priceMoveRows(economics.data?.data ?? [], nameOf),
    [economics.data, nameOf],
  );
  const shown = expanded ? rows : rows.slice(0, PRICE_MOVES_FEATURED);
  const label = "Alpha price change by subnet over 1h, 1d, 7d and 1m";

  return (
    <AnalyticsSection
      id="price-moves"
      name="Price moves"
      question="Which way each subnet's price has moved, over every window at once."
      visualRef={ref}
      visual={
        !nearViewport || economics.isPending ? (
          <Heatmap
            columns={PRICE_MOVE_COLUMNS}
            rows={[]}
            rowLabel="Subnet"
            ariaLabel={label}
            loading
          />
        ) : economics.isError ? (
          <ErrorState
            error={economics.error}
            onRetry={() => void economics.refetch()}
            context="subnet price moves"
          />
        ) : rows.length > 0 ? (
          <>
            <Heatmap
              columns={PRICE_MOVE_COLUMNS}
              rows={shown.map((row) => ({
                key: String(row.netuid),
                label: row.name,
                href: `/subnets/${row.netuid}`,
                avatar: <BrandIcon size={14} name={row.name} netuid={row.netuid} decorative />,
                cells: row.cells,
              }))}
              rowLabel="Subnet"
              ariaLabel={label}
              source="subnet-price-moves"
            />
            {rows.length > PRICE_MOVES_FEATURED ? (
              <button
                type="button"
                className="mg-rails-more"
                aria-expanded={expanded}
                onClick={() => setExpanded((open) => !open)}
              >
                {expanded ? "Show fewer" : `Show all ${rows.length}`}
              </button>
            ) : null}
          </>
        ) : (
          <EmptyState
            title="No price moves yet"
            description="No subnet has an alpha market cap in the economics source right now."
          />
        )
      }
      footnote="Alpha price change in percent, largest market cap first. Each window has its own full-colour move: ±3% (1h), ±10% (1d), ±25% (7d), ±50% (1m); grey where the source has no change. Root has no alpha pool and is not listed."
    />
  );
}
