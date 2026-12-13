import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { formatNumber, formatPct } from "@/lib/metagraphed/format";
import { subnetTreasuryQuery } from "@/lib/metagraphed/queries";

export function TreasuryEvidence({ netuid }: { netuid: number }) {
  const [open, setOpen] = useState(false);
  const query = useQuery({ ...subnetTreasuryQuery(netuid), enabled: open });
  const data = query.data?.data;
  const review = data?.readings.find(
    (reading) =>
      reading.review_state === "reviewed" && reading.weight_policy && reading.miner_payouts,
  );
  const policy = review?.weight_policy;
  const payouts = review?.miner_payouts;
  const from = payouts?.epochs[0]?.block_number;
  const to = payouts?.epochs.at(-1)?.block_number;
  const citation = review?.evidence;
  const pinnedSource =
    citation?.source_url &&
    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(citation.source_url) &&
    citation.read_at_sha &&
    /^[0-9a-f]{40}$/.test(citation.read_at_sha)
      ? `${citation.source_url}/blob/${citation.read_at_sha}`
      : null;

  return (
    <details
      className="mg-section-evidence rounded border border-border p-3"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer text-13 font-medium text-ink-strong">
        Treasury policy and payouts
      </summary>
      {open && query.isPending ? (
        <p className="mg-section-note" role="status">
          Loading treasury evidence…
        </p>
      ) : open && query.isError ? (
        <button
          type="button"
          className="mg-section-note underline"
          onClick={() => void query.refetch()}
        >
          Retry treasury evidence
        </button>
      ) : open && review && policy && payouts && from != null && to != null ? (
        <dl className="mt-3 space-y-3 text-13">
          <div>
            <dt className="text-ink-muted">Declared validator weight</dt>
            <dd>
              {formatPct(review.declared_share, 1)} base to UID {policy.recipient_uid};{" "}
              {formatPct(policy.fallback_share, 1)} when competition weights are unavailable.
              {policy.unallocated_weight_returns_to_treasury
                ? " Unused competition weight returns to the same UID."
                : null}
            </dd>
            {pinnedSource ? (
              <dd className="mg-section-note">
                <a className="underline" href={`${pinnedSource}/${policy.policy_path}`}>
                  Pinned allocation code
                </a>
                {" · "}
                <a className="underline" href={`${pinnedSource}/${policy.fallback_path}`}>
                  Pinned fallback code
                </a>
              </dd>
            ) : null}
          </div>
          <div>
            <dt className="text-ink-muted">Observed miner incentive payouts</dt>
            <dd>
              {formatPct(payouts.share, 1)} went to UID {payouts.recipient_uid} across{" "}
              {formatNumber(payouts.epochs.length)} finalized epochs, from block{" "}
              {formatNumber(from)} through {formatNumber(to)}.
            </dd>
          </div>
        </dl>
      ) : open ? (
        <p className="mg-section-note">Reviewed policy and miner payout evidence is unavailable.</p>
      ) : null}
    </details>
  );
}
