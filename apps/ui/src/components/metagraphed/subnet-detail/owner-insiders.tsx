import { useQuery } from "@tanstack/react-query";
import { CompositionBreakdown, LineWithWindow, MarkerRail, SectionHead } from "@jsonbored/ui-kit";
import {
  insiderScoreStandingQuery,
  subnetInsiderScoreHistoryQuery,
  subnetInsiderScoreQuery,
  subnetInsiderSignalsQuery,
  subnetOwnerLinksQuery,
} from "@/lib/metagraphed/queries";
import { formatDecimal, formatNumber, formatPct, formatTao } from "@/lib/metagraphed/format";
import { useHydrated } from "@/hooks/use-hydrated";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { ErrorState } from "@/components/metagraphed/states";
import type {
  InsiderScoreFactor,
  InsiderSignalRow,
  OwnerLinkedAccountRow,
} from "@/lib/metagraphed/types";
import { AddressDisplay } from "../address-display";

/** The linked accounts an opened subnet lists; the count says how many. */
const ACCOUNTS_SHOWN = 20;

const RELATION_LABEL: Record<string, string> = {
  successor: "owner swapped to it",
  predecessor: "swapped to the owner",
  "funded-by-owner": "received TAO from the owner",
  "stake-from-owner": "received stake from the owner",
};

function holds(row: OwnerLinkedAccountRow): string {
  if (row.holds_uid && row.holds_stake) return "holds a UID and stake";
  if (row.holds_uid) return "holds a UID";
  return row.holds_stake ? "holds stake" : "holds nothing here now";
}

function signalValue(row: InsiderSignalRow): string {
  if (row.value === null) return "not measured";
  if (row.unit === "lift") return `${formatDecimal(row.value)}× lift`;
  if (row.unit === "count") return `${formatNumber(row.value)} events`;
  if (row.unit === "tao") return formatTao(row.value);
  return formatPct(row.value);
}

/**
 * The subnet's insider score: the signals below weighted by the named
 * method, with how much of its weight is measured, or the reason it is
 * withheld.
 */
function InsiderScoreLine({ netuid, enabled }: { netuid: number; enabled: boolean }) {
  useRegisterApiSource(enabled ? [`/api/v1/subnets/${netuid}/insider-score`] : []);
  const { data, isError } = useQuery({
    ...subnetInsiderScoreQuery(netuid),
    enabled,
    retry: 0,
  });
  const score = data?.data;
  if (isError || !score || !score.method) return null;
  return (
    <>
      <p>
        {score.score === null
          ? `Insider score withheld · ${score.withheld_reason ?? "not measured"}`
          : `Insider score ${formatDecimal(score.score, 1)} · ${score.band ?? ""} · ${
              score.method
            } · ${formatPct(score.coverage, 0)} of its weight measured${
              score.young ? " · control weighs half on a young subnet" : ""
            }`}
      </p>
      {score.notices.map((notice) => (
        <p key={notice}>{notice}</p>
      ))}
      {score.factors.length > 0 ? (
        <InsiderScoreFactors factors={score.factors} netuid={netuid} />
      ) : null}
    </>
  );
}

/** The weighted factors that make up the current insider score, grouped by
 * what they measure. The bars are the points each group contributes; every
 * factor keeps its value, weight and low/high anchors visible below. */
function InsiderScoreFactors({
  factors,
  netuid,
}: {
  factors: InsiderScoreFactor[];
  netuid: number;
}) {
  const groups = new Map<string, number>();
  for (const factor of factors) {
    groups.set(factor.group, (groups.get(factor.group) ?? 0) + (factor.points ?? 0));
  }
  return (
    <div className="grid min-w-0 gap-2">
      <CompositionBreakdown
        segments={[...groups].map(([group, points]) => ({
          key: group,
          label: group.replaceAll("_", " "),
          value: points,
        }))}
        formatValue={(value) => `${formatDecimal(value, 2)} pts`}
        legendCols={5}
        ariaLabel={`Subnet ${netuid} insider score by factor group`}
        source={`sn-${netuid}-insider-factors`}
      />
      <dl className="grid gap-1">
        {factors.map((factor) => (
          <div key={factor.id} className="flex flex-wrap justify-between gap-x-3">
            <dt>
              {factor.id} · {factor.label}
            </dt>
            <dd className="tabular-nums text-ink-muted">
              {factor.value === null
                ? "not measured"
                : factor.id === "D3"
                  ? `${formatDecimal(factor.value)}× lift`
                  : formatPct(factor.value)}
              {factor.weight !== null ? ` · weight ${formatNumber(factor.weight)}` : ""}
              {factor.low !== null || factor.high !== null
                ? ` · anchors ${factor.low ?? "—"}–${factor.high ?? "—"}`
                : ""}
            </dd>
            {factor.detail ? (
              <dd className="basis-full text-11 text-ink-muted [overflow-wrap:anywhere]">
                {factor.detail}
              </dd>
            ) : null}
          </div>
        ))}
      </dl>
    </div>
  );
}

/**
 * The score's trend and standing from the daily lane: the first and newest
 * scored day in the last 90 days, how many distinct readings lie between
 * them, and this subnet's rank among every scored subnet on the newest day.
 * Each day is replayed under the current method, so the trend follows the
 * published weights.
 */
function InsiderScoreTrend({ netuid, enabled }: { netuid: number; enabled: boolean }) {
  useRegisterApiSource(
    enabled
      ? [`/api/v1/subnets/${netuid}/insider-score/history`, "/api/v1/chain/insider-scores"]
      : [],
  );
  const history = useQuery({
    ...subnetInsiderScoreHistoryQuery(netuid),
    enabled,
    retry: 0,
  });
  const standing = useQuery({
    ...insiderScoreStandingQuery(netuid),
    enabled,
    retry: 0,
  });
  const scored = (history.data?.data.points ?? []).filter((point) => point.score !== null);
  const rank = standing.data?.data;
  const points = scored.map((point) => ({
    t: Date.parse(`${point.day}T00:00:00Z`),
    v: point.score!,
  }));
  const first = scored[0];
  const last = scored.at(-1);
  return (
    <div className="grid min-w-0 gap-3">
      {points.length > 1 ? (
        <LineWithWindow
          id={`sn-${netuid}-insider-score`}
          points={points}
          daily
          window={{ from: points[0]!.t, to: points[points.length - 1]!.t }}
          unit="score"
          formatValue={(value) => formatDecimal(value, 1)}
          ariaLabel={`Subnet ${netuid} insider score by day`}
          source={`sn-${netuid}-insider-score`}
          zeroBaseline
        />
      ) : null}
      {first && last && first.day !== last.day ? (
        <p>
          {`Score ${formatDecimal(first.score, 1)} on ${first.day} → ${formatDecimal(
            last.score,
            1,
          )} on ${last.day} · ${formatNumber(
            history.data?.data.distinct_observations ?? scored.length,
          )} distinct readings`}
        </p>
      ) : null}
      {rank && rank.rank !== null && rank.scored_count !== null ? (
        <p>
          {`Ranked ${formatNumber(rank.rank)} of ${formatNumber(
            rank.scored_count,
          )} scored subnets on ${rank.day ?? "the newest day"}, highest first`}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The subnet's insider signals: each a measured share of its validation, pay
 * or registrations held by the owner-linked set listed above, with its
 * window, and its basis on hover. A share is a floor, since an account
 * outside the set is unresolved.
 */
function InsiderSignalsList({ netuid, enabled }: { netuid: number; enabled: boolean }) {
  useRegisterApiSource(enabled ? [`/api/v1/subnets/${netuid}/insider-signals`] : []);
  const { data, isError } = useQuery({
    ...subnetInsiderSignalsQuery(netuid),
    enabled,
    retry: 0,
  });
  const signals = data?.data.signals ?? [];
  if (isError || signals.length === 0) return null;
  const shares = signals.filter((row) => row.unit === "share" && row.value !== null);
  const other = signals.filter((row) => row.unit !== "share" || row.value === null);
  return (
    <div className="grid min-w-0 gap-3">
      {shares.length > 0 ? (
        <MarkerRail
          items={shares.map((row) => ({
            key: row.id,
            label: `${row.id} · ${row.label}`,
            value: row.value,
            tag: row.display_only
              ? "shown"
              : row.window_days
                ? `${formatNumber(row.window_days)}d`
                : "now",
          }))}
          max={100}
          formatValue={(value) => formatPct(value)}
          columns={{ ratio: "Share", name: "Owner-linked signal", scale: "0–100%" }}
          ariaLabel={`Subnet ${netuid} insider signals by share`}
          source={`sn-${netuid}-insider-signals`}
        />
      ) : null}
      {other.length > 0 ? (
        <dl className="flex flex-col gap-1" aria-label="Other insider signals">
          {other.map((row) => (
            <div key={row.id} className="flex flex-wrap gap-x-2">
              <dt>
                {row.id} · {row.label}
              </dt>
              <dd title={row.basis}>
                {signalValue(row)}
                {row.window_days ? ` · ${formatNumber(row.window_days)} days` : " · now"}
                {row.display_only ? " · shown, not scored" : ""}
                {row.missing ? ` · ${row.missing}` : ""}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
    </div>
  );
}

/**
 * Who the owner is here, and which accounts the chain links to the owner:
 * the owner's own hotkeys with their UIDs, then each account one on-chain
 * step from the owner coldkey (a coldkey swap, or TAO or stake from it to an
 * account that participates), every link cited to the event that made it.
 * Measured facts only: an account not listed is unresolved, which is not a
 * finding.
 *
 * Evidence under the subnet's value flow, beside the owner cut it explains.
 */
export function OwnerInsidersEvidence({ netuid }: { netuid: number }) {
  const { ref, nearViewport } = useNearViewport<HTMLDivElement>();
  useRegisterApiSource(nearViewport ? [`/api/v1/subnets/${netuid}/owner-links`] : []);
  const { data, isPending, isError, error, refetch } = useQuery({
    ...subnetOwnerLinksQuery(netuid),
    enabled: nearViewport,
    retry: 0,
  });
  const hydrated = useHydrated();
  const loading = nearViewport && (!hydrated || isPending);
  const links = data?.data;

  return (
    <section
      id="owner-insiders"
      className="mg-section-evidence"
      aria-labelledby="owner-insiders-heading"
    >
      <SectionHead
        id="owner-insiders-heading"
        name="Owner & insiders"
        question="Which keys the owner holds here, and which accounts the chain links to them."
      />
      <div className="mg-section-visual" ref={ref}>
        {!nearViewport || loading ? null : (
          <div className="grid min-w-0 gap-4 lg:grid-cols-2">
            <div className="grid min-w-0 content-start gap-3">
              <InsiderScoreLine netuid={netuid} enabled={nearViewport} />
              <InsiderScoreTrend netuid={netuid} enabled={nearViewport} />
              <InsiderSignalsList netuid={netuid} enabled={nearViewport} />
            </div>
            <div className="grid min-w-0 content-start gap-2 text-11">
              {isError ? (
                <ErrorState error={error} onRetry={() => void refetch()} context="owner links" />
              ) : links && links.owner_coldkey ? (
                <>
                  <p>
                    Owner coldkey{" "}
                    <AddressDisplay ss58={links.owner_coldkey} fallback={links.owner_coldkey} />
                  </p>
                  <ol className="flex flex-col gap-1">
                    {links.owner_hotkeys.map((key) => (
                      <li key={key.hotkey}>
                        <AddressDisplay ss58={key.hotkey} fallback={key.hotkey} />
                        {key.uids.length > 0
                          ? ` · UID ${key.uids.map((uid) => formatNumber(uid)).join(", ")}`
                          : " · no UID"}
                      </li>
                    ))}
                  </ol>
                  {links.accounts.length > 0 ? (
                    <ol className="flex flex-col gap-1">
                      {links.accounts.slice(0, ACCOUNTS_SHOWN).map((row) => (
                        <li key={row.coldkey}>
                          <AddressDisplay ss58={row.coldkey} fallback={row.coldkey} />
                          {` · ${holds(row)}`}
                          {row.links.map((link) => (
                            <span key={`${link.relation}-${link.block_number}`}>
                              {" · "}
                              <a href={link.source_url}>
                                {RELATION_LABEL[link.relation] ?? link.relation}, block{" "}
                                {formatNumber(link.block_number)}
                              </a>
                            </span>
                          ))}
                        </li>
                      ))}
                      {links.accounts.length > ACCOUNTS_SHOWN ? (
                        <li className="text-ink-muted">
                          and {formatNumber(links.accounts.length - ACCOUNTS_SHOWN)} more accounts
                        </li>
                      ) : null}
                    </ol>
                  ) : (
                    <p className="mg-section-empty">No account is linked to the owner on chain.</p>
                  )}
                </>
              ) : (
                <p className="mg-section-empty">No owner capture observed yet.</p>
              )}
            </div>
          </div>
        )}
      </div>
      <p className="mg-section-note">
        {!nearViewport || loading
          ? "owner keys and on-chain links · chain state"
          : isError
            ? "chain state · retry the affected record above"
            : links?.account_count == null
              ? "No owner capture observed yet · chain state"
              : `${formatNumber(links.account_count)} linked accounts${
                  links.child_key_count
                    ? ` · ${formatNumber(links.child_key_count)} child keys`
                    : ""
                }${
                  links.transfers_capped ? " · older transfers not read" : ""
                } · an account not listed is unresolved, not a finding · chain state`}
      </p>
    </section>
  );
}
