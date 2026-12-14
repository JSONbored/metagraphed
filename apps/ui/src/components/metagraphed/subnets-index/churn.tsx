import { useQuery } from "@tanstack/react-query";
import {
  AnalyticsSection,
  RangeControl,
  RankGrid,
  StackedColumns,
  type RankGridItem,
} from "@jsonbored/ui-kit";
import { NetworkActivity, type ActivityProps } from "./activity";
import { ErrorState } from "@/components/metagraphed/states";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { chainSubnetLifecycleQuery } from "@/lib/metagraphed/queries";
import { formatNumber } from "@/lib/metagraphed/format";
import { churnByDay, churnWindow } from "./subnets-index-logic";

/** Keep the existing #churn deep link and delay reads until the section is in view. */
export function ChurnSection({ search, update }: ActivityProps) {
  const changes = search.activity === "changes";
  const controls = (
    <RangeControl<"churn" | "changes">
      label="Subnet activity"
      value={search.activity}
      options={[
        { value: "churn", label: "Churn" },
        { value: "changes", label: "Changes" },
      ]}
      onChange={(activity) => update({ activity })}
    />
  );
  const { ref, nearViewport } = useNearViewport("0px 0px");
  const query = useQuery({
    ...chainSubnetLifecycleQuery(1000),
    // Lifecycle history is a fourth, distinct analysis after the crawlable
    // directory. Its empty/error states remain truthful once it is reached.
    enabled: nearViewport && !changes,
    retry: 0,
  });
  const { data } = query;
  const entries = data?.data.entries ?? [];
  const columns = churnByDay(entries);
  const window = churnWindow(entries);

  const recent: RankGridItem[] = entries.slice(0, 10).map((entry) => ({
    key: `${entry.netuid}-${entry.block_number}`,
    label: `SN${entry.netuid}`,
    value: entry.event,
    share: entry.observed_at?.slice(5, 10),
    href: entry.block_number != null ? `/blocks/${entry.block_number}` : undefined,
  }));

  if (changes)
    return (
      <AnalyticsSection
        id="churn"
        name="Activity"
        question="What changed across Finney?"
        controls={controls}
        visualRef={ref}
        visual={nearViewport ? <NetworkActivity search={search} update={update} /> : null}
        empty={false}
        footnote="Finney chain state · entries without exact evidence use the first observation"
      />
    );

  return (
    <AnalyticsSection
      id="churn"
      name="Activity"
      controls={controls}
      question="Subnets registering and deregistering, by day."
      visualRef={ref}
      visual={
        !nearViewport || query.isPending ? (
          <StackedColumns
            columns={[]}
            seriesOrder={["registered", "deregistered"]}
            formatValue={(value) => formatNumber(value)}
            ariaLabel="Subnet registrations and deregistrations by day"
            columnSource="subnet-churn-day"
            loading
            loadingColumns={14}
          />
        ) : query.isError ? (
          <ErrorState
            error={query.error}
            onRetry={() => void query.refetch()}
            context="subnet lifecycle history"
          />
        ) : columns.length > 0 ? (
          <StackedColumns
            columns={columns}
            seriesOrder={["registered", "deregistered"]}
            formatValue={(value) => formatNumber(value)}
            ariaLabel="Subnet registrations and deregistrations by day"
            columnSource="subnet-churn-day"
          />
        ) : null
      }
      legend={
        !nearViewport || query.isPending ? (
          <RankGrid
            items={[]}
            cols={5}
            ariaLabel="The ten most recent lifecycle transitions"
            source="subnet-churn"
            loading
            loadingItems={5}
          />
        ) : recent.length > 0 ? (
          <RankGrid
            items={recent}
            cols={5}
            ariaLabel="The ten most recent lifecycle transitions"
            source="subnet-churn"
          />
        ) : null
      }
      footnote={
        !nearViewport
          ? "registration and deregistration history · chain-direct"
          : query.isPending
            ? "loading captured subnet lifecycle history"
            : query.isError
              ? "subnet lifecycle history could not be loaded"
              : window
                ? `${window[0]} → ${window[1]} · ${formatNumber(entries.length)} transitions · chain state`
                : "no lifecycle transitions captured yet"
      }
    />
  );
}
