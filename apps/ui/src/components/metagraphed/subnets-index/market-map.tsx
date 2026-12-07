import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AnalyticsSection, BrandIcon, RangeControl, Treemap } from "@jsonbored/ui-kit";
import { EmptyState, ErrorState } from "@/components/metagraphed/states";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { formatTao } from "@/lib/metagraphed/format";
import { economicsQuery } from "@/lib/metagraphed/queries";
import {
  MARKET_MAP_SATURATION,
  MARKET_MAP_WINDOWS,
  marketMapTiles,
  type MarketMapWindow,
} from "./market-map-logic";

/**
 * Section 2 — the whole market at a glance: every subnet's alpha market cap
 * as a tile's area, and its price change over the window as the tile's
 * colour. It reads the same economics projection the directory and the
 * rankings already loaded, so it costs no request of its own.
 */
export function MarketMapSection({ nameOf }: { nameOf: (netuid: number) => string }) {
  const [window, setWindow] = useState<MarketMapWindow>("1d");
  const { ref, nearViewport } = useNearViewport("0px 0px");
  const economics = useQuery({ ...economicsQuery({ fields: "directory" }), retry: 0 });
  const tiles = useMemo(
    () => marketMapTiles(economics.data?.data ?? [], window, nameOf),
    [economics.data, window, nameOf],
  );
  const label = `Subnets by alpha market cap, coloured by ${window} price change`;

  return (
    <AnalyticsSection
      id="market-map"
      name="Market map"
      question="Where the value sits, and which way it moved."
      visualRef={ref}
      controls={
        <RangeControl
          label="Price change"
          options={MARKET_MAP_WINDOWS}
          value={window}
          onChange={(next) => setWindow(next as MarketMapWindow)}
        />
      }
      visual={
        !nearViewport || economics.isPending ? (
          <Treemap
            items={[]}
            formatValue={formatTao}
            valueLabel="Market cap (TAO)"
            ariaLabel={label}
            loading
          />
        ) : economics.isError ? (
          <ErrorState
            error={economics.error}
            onRetry={() => void economics.refetch()}
            context="subnet market map"
          />
        ) : tiles.length > 0 ? (
          <Treemap
            items={tiles.map((tile) => ({
              key: String(tile.netuid),
              label: tile.name,
              value: tile.value,
              change: tile.change,
              href: `/subnets/${tile.netuid}`,
              avatar: <BrandIcon size={14} name={tile.name} netuid={tile.netuid} decorative />,
            }))}
            formatValue={formatTao}
            saturateAt={MARKET_MAP_SATURATION[window]}
            valueLabel="Market cap (TAO)"
            changeLabel={`${window} price change (%)`}
            ariaLabel={label}
            source="subnet-market-map"
          />
        ) : (
          <EmptyState
            title="No market caps yet"
            description="No subnet has an alpha market cap in the economics source right now."
          />
        )
      }
      footnote="Area: alpha market cap in TAO. Colour: alpha price change over the window, full depth at ±10% (1d) or ±25% (7d); grey where the source has no change. Root has no alpha pool and is not drawn."
    />
  );
}
