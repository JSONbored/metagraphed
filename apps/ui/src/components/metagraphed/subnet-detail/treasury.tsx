import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { formatNumber, formatPct } from "@/lib/metagraphed/format";
import { subnetTreasuryQuery } from "@/lib/metagraphed/queries";
import type { TreasuryReading } from "@/lib/metagraphed/types";
import { Account, Block } from "../subnet-change";

/** Each reason is about the source that was read, not about the subnet. */
const unsupported: Record<string, string> = {
  "no-fixed-share": "It sets no fixed share of miner weight",
  "recipient-not-pinned": "It names no recipient at a fixed commit",
  "earlier-registration": "It describes an earlier registration of this subnet",
  "mutable-condition": "It applies only while a setting outside the repository is on",
};

function recipientsText(review: TreasuryReading) {
  const uids = review.recipients?.map((recipient) => recipient.uid) ?? [
    review.weight_policy?.recipient_uid,
  ];
  return `${uids.length > 1 ? "UIDs" : "UID"} ${uids.join(" and ")}`;
}

/** The sources read without a reviewed policy: that they were read, and why a
 * share is unknown where the source cannot support one. */
function OtherReads({ readings }: { readings: TreasuryReading[] }) {
  if (readings.length === 0) return null;
  return (
    <ul className="mt-3 space-y-2 text-13">
      {readings.map((reading) => (
        <li key={reading.evidence.source_url} className="[overflow-wrap:anywhere]">
          {reading.evidence.source_url}
          <p className="mg-section-note">
            {reading.unsupported_reason
              ? `Share unknown · ${unsupported[reading.unsupported_reason] ?? reading.unsupported_reason}`
              : "Read · awaiting a maintainer's review"}
          </p>
        </li>
      ))}
    </ul>
  );
}

export function TreasuryEvidence({ netuid }: { netuid: number }) {
  const [open, setOpen] = useState(false);
  const query = useQuery({ ...subnetTreasuryQuery(netuid), enabled: open });
  const data = query.data?.data;
  const review = data?.readings.find(
    (reading) =>
      reading.review_state === "reviewed" && reading.weight_policy && reading.miner_payouts,
  );
  const others = data?.readings.filter((reading) => reading.review_state === "candidate") ?? [];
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
              {formatPct(review.declared_share, 1)} base to {recipientsText(review)};{" "}
              {formatPct(policy.fallback_share, 1)} when competition weights are unavailable.
              {policy.unallocated_weight_returns_to_treasury
                ? " Unused competition weight returns to the same recipient."
                : null}
            </dd>
            {review.source_label ? (
              <dd>The source calls this recipient “{review.source_label}”.</dd>
            ) : null}
            {review.scope_note ? <dd>{review.scope_note}</dd> : null}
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
              {formatPct(payouts.share, 1)} went to {recipientsText(review)} across{" "}
              {formatNumber(payouts.epochs.length)} finalized epochs, from block{" "}
              {formatNumber(from)} through {formatNumber(to)}.
            </dd>
            {review.recipients?.map((recipient) => (
              <dd key={recipient.uid}>
                UID {recipient.uid} · {formatPct(recipient.share, 1)} ·{" "}
                <Account ss58={recipient.hotkey} />
              </dd>
            ))}
            {review.observed_changes?.map((change) => (
              <dd key={change.block_number} className="mg-section-note">
                {formatPct(change.share, 1)} from <Block height={change.block_number} />
              </dd>
            ))}
          </div>
        </dl>
      ) : open ? (
        <p className="mg-section-note">Reviewed policy and miner payout evidence is unavailable.</p>
      ) : null}
      {open ? <OtherReads readings={others} /> : null}
    </details>
  );
}
