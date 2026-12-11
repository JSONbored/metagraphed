import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { SectionHead } from "@jsonbored/ui-kit";
import { subnetTimelineQuery } from "@/lib/metagraphed/queries";
import { formatAbsoluteTime, formatNumber } from "@/lib/metagraphed/format";
import { useHydrated } from "@/hooks/use-hydrated";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { ErrorState } from "@/components/metagraphed/states";
import type { SubnetTimelineEntry } from "@/lib/metagraphed/types";

/** The entries an opened subnet lists, newest first; the count says how many. */
const ENTRIES_SHOWN = 50;

const FIELD_LABEL: Record<string, string> = {
  subnet_name: "name",
  description: "description",
  github_repo: "repository",
  subnet_url: "site",
  discord: "Discord",
  logo_url: "logo",
};

function Account({ ss58 }: { ss58: string }) {
  return (
    <Link to="/accounts/$ss58" params={{ ss58 }}>
      {ss58}
    </Link>
  );
}

function shown(value: string | null): string {
  return value === null ? "none" : `“${value}”`;
}

function tokenText(entry: SubnetTimelineEntry): string {
  return `Token ${entry.previous_token_symbol ?? "none"} → ${entry.token_symbol ?? "none"}`;
}

function identityText(entry: SubnetTimelineEntry): string {
  const parts = entry.changes.map((change) => {
    const label = FIELD_LABEL[change.field] ?? change.field;
    return `${label} ${shown(change.from)} → ${shown(change.to)}`;
  });
  return `Identity: ${parts.join("; ")}`;
}

/** What one entry says, in a line. */
function EntryText({ entry }: { entry: SubnetTimelineEntry }) {
  switch (entry.kind) {
    case "registered":
      return (
        <>
          Registered
          {entry.owner_coldkey ? (
            <>
              {" by "}
              <Account ss58={entry.owner_coldkey} />
            </>
          ) : null}
          {entry.token_symbol ? ` · token ${entry.token_symbol}` : null}
        </>
      );
    case "deregistered":
      return <>Deregistered</>;
    case "owner_changed":
      return (
        <>
          {entry.cause === "registration" ? "Owner at registration " : "Owner transferred "}
          {entry.previous_owner_coldkey ? (
            <>
              {"from "}
              <Account ss58={entry.previous_owner_coldkey} />{" "}
            </>
          ) : null}
          {entry.owner_coldkey ? (
            <>
              {"to "}
              <Account ss58={entry.owner_coldkey} />
            </>
          ) : null}
        </>
      );
    case "token_changed":
      return <>{tokenText(entry)}</>;
    default:
      return <>{identityText(entry)}</>;
  }
}

/**
 * The netuid's whole record: every team that registered it, who owned it,
 * every token and identity it declared, and when each registration ended,
 * newest first. Netuids are reused, so this is how one subnet is told from
 * the one before it on the same number.
 */
export function SubnetTimelineSection({ netuid }: { netuid: number }) {
  const { ref, nearViewport } = useNearViewport<HTMLDivElement>();
  useRegisterApiSource(nearViewport ? [`/api/v1/subnets/${netuid}/timeline`] : []);
  const { data, isPending, isError, error, refetch } = useQuery({
    ...subnetTimelineQuery(netuid),
    enabled: nearViewport,
    retry: 0,
  });
  const hydrated = useHydrated();
  const loading = nearViewport && (!hydrated || isPending);
  const timeline = data?.data;
  const entries = [...(timeline?.entries ?? [])].reverse();

  return (
    <section id="timeline" className="mg-section-evidence" aria-labelledby="timeline-heading">
      <SectionHead
        id="timeline-heading"
        name="Timeline"
        question="Who registered this netuid, who owned it, and what it was called, since genesis."
      />
      <div className="mg-section-visual" ref={ref}>
        {!nearViewport || loading ? null : isError ? (
          <ErrorState error={error} onRetry={() => void refetch()} context="subnet timeline" />
        ) : entries.length > 0 ? (
          <ol className="flex flex-col gap-1 text-11">
            {entries.slice(0, ENTRIES_SHOWN).map((entry, index) => (
              <li key={`${entry.kind}-${entry.block_number}-${index}`}>
                {`Block ${formatNumber(entry.block_number)}`}
                {entry.block_exact ? "" : " (first seen)"}
                {entry.observed_at ? ` · ${formatAbsoluteTime(entry.observed_at) ?? ""}` : ""}
                {" · "}
                <EntryText entry={entry} />
                {entry.predates_capture ? " · before the record is complete" : ""}
              </li>
            ))}
            {entries.length > ENTRIES_SHOWN ? (
              <li className="text-ink-muted">
                and {formatNumber(entries.length - ENTRIES_SHOWN)} earlier entries
              </li>
            ) : null}
          </ol>
        ) : (
          <p className="mg-section-empty">No subnet record observed yet.</p>
        )}
      </div>
      <p className="mg-section-note">
        {!nearViewport || loading
          ? "registrations, owners, tokens and identities · chain state"
          : isError
            ? "chain state · retry the affected record above"
            : timeline?.entry_count == null
              ? "No subnet record observed yet · chain state"
              : `${formatNumber(timeline.entry_count)} entries${
                  timeline.complete_from === null
                    ? ""
                    : ` · complete from block ${formatNumber(timeline.complete_from)}`
                }${timeline.walked ? "" : " · earlier registrations not yet read"} · chain state`}
      </p>
    </section>
  );
}
