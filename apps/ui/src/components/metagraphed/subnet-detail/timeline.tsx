import { useQuery } from "@tanstack/react-query";
import { ChangeKind, SubnetChange } from "../subnet-change";
import { SectionHead } from "@jsonbored/ui-kit";
import { useMemo, useState, type CSSProperties } from "react";
import { subnetTimelineQuery } from "@/lib/metagraphed/queries";
import { getRegistrationManifests } from "@/lib/metagraphed/registration-manifests.functions";
import { formatNumber } from "@/lib/metagraphed/format";
import { useHydrated } from "@/hooks/use-hydrated";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { ErrorState } from "@/components/metagraphed/states";
import type { SubnetTimelineEntry } from "@/lib/metagraphed/types";

/** The number of entries to add when a reader asks for earlier history. */
const ENTRIES_SHOWN = 50;

const LIFECYCLE_KINDS: Record<string, { label: string; color: number }> = {
  registered: { label: "Registration", color: 6 },
  deregistered: { label: "Deregistration", color: 11 },
  owner_changed: { label: "Owner change", color: 3 },
  token_changed: { label: "Token change", color: 8 },
  identity_changed: { label: "Identity change", color: 2 },
};

function eventAnchor(entry: SubnetTimelineEntry, index: number) {
  return `timeline-entry-${entry.kind}-${entry.block_number}-${index}`;
}

/** One horizontal registration-era rail. Each mark links to the exact entry
 * below it, so the feed remains the evidence rather than a second chart. */
function LifecycleRail({ entries }: { entries: SubnetTimelineEntry[] }) {
  const ordered = useMemo(
    () => [...entries].sort((a, b) => a.block_number - b.block_number),
    [entries],
  );
  if (ordered.length === 0) return null;
  const first = ordered[0]!;
  const last = ordered[ordered.length - 1]!;
  const span = Math.max(1, last.block_number - first.block_number);
  const counts = new Map<string, number>();
  for (const entry of ordered) counts.set(entry.kind, (counts.get(entry.kind) ?? 0) + 1);
  return (
    <div className="mb-4 grid min-w-0 gap-2">
      <div
        className="relative h-9 border-y border-rule"
        role="list"
        aria-label="Subnet lifecycle events"
      >
        {ordered.map((entry, index) => {
          const position = ((entry.block_number - first.block_number) / span) * 100;
          const kind = LIFECYCLE_KINDS[entry.kind] ?? { label: entry.kind, color: 1 };
          return (
            <a
              key={eventAnchor(entry, index)}
              role="listitem"
              href={`#${eventAnchor(entry, index)}`}
              title={`${kind.label} · block ${formatNumber(entry.block_number)}${
                entry.observed_at ? ` · ${entry.observed_at}` : ""
              }`}
              aria-label={`${kind.label} at block ${formatNumber(entry.block_number)}`}
              className="mg-focus-ring absolute top-2.5 size-3 border border-[var(--swatch)] bg-[var(--swatch)]"
              style={
                {
                  left: `calc(${Math.min(100, Math.max(0, position))}% - 6px)`,
                  "--swatch": `var(--chart-${kind.color})`,
                } as CSSProperties
              }
            />
          );
        })}
      </div>
      <div className="flex justify-between text-11 text-ink-muted">
        <span>Block {formatNumber(first.block_number)}</span>
        <span>Block {formatNumber(last.block_number)}</span>
      </div>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-11 text-ink-muted">
        {[...counts].map(([kind, count]) => {
          const meta = LIFECYCLE_KINDS[kind] ?? { label: kind, color: 1 };
          return (
            <li key={kind} className="inline-flex items-center gap-1.5">
              <span
                className="size-2 bg-[var(--swatch)]"
                style={{ "--swatch": `var(--chart-${meta.color})` } as CSSProperties}
                aria-hidden="true"
              />
              {meta.label} · {formatNumber(count)}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * The netuid's whole record: every team that registered it, who owned it,
 * every token and identity it declared, and when each registration ended,
 * newest first. Netuids are reused, so this is how one subnet is told from
 * the one before it on the same number.
 */
export function SubnetTimelineSection({ netuid }: { netuid: number }) {
  const { ref, nearViewport } = useNearViewport<HTMLDivElement>();
  const [shownCount, setShownCount] = useState(ENTRIES_SHOWN);
  useRegisterApiSource(nearViewport ? [`/api/v1/subnets/${netuid}/timeline`] : []);
  const { data, isPending, isError, error, refetch } = useQuery({
    ...subnetTimelineQuery(netuid),
    enabled: nearViewport,
    retry: 0,
  });
  const { data: manifests } = useQuery({
    queryKey: ["registration-manifests", netuid],
    queryFn: () => getRegistrationManifests({ data: netuid }),
    enabled: nearViewport,
    staleTime: Infinity,
    retry: 0,
  });
  const hydrated = useHydrated();
  const loading = nearViewport && (!hydrated || isPending);
  const timeline = data?.data;
  const [kind, setKind] = useState("");
  const entries = (timeline?.entries ?? [])
    .filter((entry) => !kind || entry.kind === kind)
    .reverse();

  return (
    <section id="timeline" className="mg-section-evidence" aria-labelledby="timeline-heading">
      <SectionHead
        id="timeline-heading"
        name="Timeline"
        question="Who registered this netuid, who owned it, and what it was called, since genesis."
      />
      <div className="mg-section-visual" ref={ref}>
        {timeline?.entry_count != null ? (
          <>
            <LifecycleRail entries={entries} />
            <div className="max-w-56">
              <ChangeKind
                value={kind}
                onChange={(value) => {
                  setKind(value);
                  setShownCount(ENTRIES_SHOWN);
                }}
              />
            </div>
          </>
        ) : null}
        {!nearViewport || loading ? null : isError ? (
          <ErrorState error={error} onRetry={() => void refetch()} context="subnet timeline" />
        ) : entries.length > 0 ? (
          <ol className="divide-rule divide-y">
            {entries.slice(0, shownCount).map((entry, index) => (
              <li id={eventAnchor(entry, index)} key={eventAnchor(entry, index)} className="py-4">
                <SubnetChange entry={entry} />
                {entry.kind === "registered"
                  ? manifests
                      ?.filter(({ block }) => block === entry.block_number)
                      .map(({ href, name }) => (
                        <span key={href}>
                          {" · "}
                          <a className="underline underline-offset-2" href={href}>
                            {name} registry manifest
                          </a>
                        </span>
                      ))
                  : null}
              </li>
            ))}
            {entries.length > shownCount ? (
              <li className="text-ink-muted">
                <button
                  type="button"
                  className="underline underline-offset-2"
                  onClick={() => setShownCount((count) => count + ENTRIES_SHOWN)}
                >
                  Show earlier entries ({formatNumber(entries.length - shownCount)})
                </button>
              </li>
            ) : null}
          </ol>
        ) : (
          <p className="mg-section-empty">
            {timeline?.entry_count == null
              ? "Subnet history is unavailable."
              : "No recorded changes match this filter."}
          </p>
        )}
      </div>
      <p className="mg-section-note">
        {!nearViewport || loading
          ? "registrations, owners, tokens and identities · chain state"
          : isError
            ? "chain state · retry the affected record above"
            : timeline?.entry_count == null
              ? "Subnet history unavailable · chain state"
              : `${formatNumber(timeline.entry_count)} ${timeline.entry_count === 1 ? "entry" : "entries"}${
                  timeline.complete_from === null
                    ? ""
                    : ` · complete from block ${formatNumber(timeline.complete_from)}`
                }${timeline.walked ? "" : " · earlier registrations not yet read"}${
                  timeline.entries.length >= 2000 ? " · the first 2,000 entries are shown" : ""
                } · chain state`}
      </p>
    </section>
  );
}
