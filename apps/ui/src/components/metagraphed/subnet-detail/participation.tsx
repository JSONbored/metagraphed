import { useQuery } from "@tanstack/react-query";
import { AnalyticsSection, FactStrip, type FactCells } from "@jsonbored/ui-kit";
import { economicsQuery, subnetCostToParticipateQuery } from "@/lib/metagraphed/queries";
import { formatNumber, formatPct, formatTao } from "@/lib/metagraphed/format";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { ErrorState } from "@/components/metagraphed/states";

/**
 * What holding a slot takes and what it earns: the validator floors, the
 * slots in use, and the share of miners earning nothing. It sits on the
 * registrations page, whose hero already states the registration cost and the
 * window's arrivals and evictions.
 */
export function ParticipationSection({ netuid }: { netuid: number }) {
  const { ref, nearViewport } = useNearViewport();
  const cost = useQuery({
    ...subnetCostToParticipateQuery(netuid),
    enabled: nearViewport,
    retry: 0,
  });
  const economics = useQuery({
    ...economicsQuery({ fields: "detail" }),
    enabled: nearViewport,
    retry: 0,
  });

  const row = economics.data?.data.find((entry) => entry.netuid === netuid);
  const entry = cost.data?.data.entry_cost;
  const maxUids = typeof row?.max_uids === "number" ? row.max_uids : null;
  const used =
    (typeof row?.miner_count === "number" ? row.miner_count : 0) +
    (typeof row?.validator_count === "number" ? row.validator_count : 0);
  const zeroPct = cost.data?.data.earnings?.zero_emission_pct;

  const cells: FactCells = [
    {
      label: "Permit floor",
      value:
        entry?.validator_permit_floor_tao != null
          ? formatTao(entry.validator_permit_floor_tao)
          : "—",
      loading: cost.isPending,
    },
    {
      label: "Earning floor",
      value:
        entry?.validator_earning_floor_tao != null
          ? formatTao(entry.validator_earning_floor_tao)
          : "—",
      loading: cost.isPending,
    },
    {
      label: "Slots",
      value: maxUids != null ? `${formatNumber(used)} / ${formatNumber(maxUids)}` : "—",
      loading: economics.isPending,
    },
    {
      label: "Miners earning nothing",
      value: typeof zeroPct === "number" ? formatPct(zeroPct, 0) : "—",
      loading: cost.isPending,
      delta:
        typeof zeroPct === "number"
          ? zeroPct > 0.5
            ? { text: "most", tone: "bad" }
            : { text: "some", tone: "neutral" }
          : undefined,
    },
  ];

  return (
    <AnalyticsSection
      id="participation"
      name="Participation"
      question="What holding a slot takes, and what it earns."
      visualRef={ref}
      visual={
        cost.isError ? (
          <ErrorState
            error={cost.error}
            onRetry={() => void cost.refetch()}
            context="subnet participation floors"
          />
        ) : (
          <FactStrip cells={cells} variant="grid" />
        )
      }
      footnote={
        cost.isError
          ? "chain-direct · retry the affected record above"
          : "a declared minimum is the floor to run, not the spec to earn"
      }
    />
  );
}
