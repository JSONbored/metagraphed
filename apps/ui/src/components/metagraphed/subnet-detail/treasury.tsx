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

function Unread({ retry }: { retry: () => void }) {
  return (
    <button type="button" className="mg-section-note underline" onClick={retry}>
      Retry treasury evidence
    </button>
  );
}

/** The sources read without a reviewed policy: that they were read, and why a
 * share is unknown where the source cannot support one. */
export function TreasurySources({ netuid }: { netuid: number }) {
  const query = useQuery(subnetTreasuryQuery(netuid));
  const readings =
    query.data?.data.readings.filter((reading) => reading.review_state === "candidate") ?? [];
  if (query.isError) return <Unread retry={() => void query.refetch()} />;
  if (readings.length === 0) return null;
  return (
    <div>
      <p>Published sources read for a policy on miner pay:</p>
      <ul className="mt-2 grid gap-2">
        {readings.map((reading) => (
          <li key={reading.evidence.source_url}>
            {reading.evidence.source_url}
            <p className="text-11 text-ink-muted">
              {reading.unsupported_reason
                ? `Share unknown · ${unsupported[reading.unsupported_reason] ?? reading.unsupported_reason}`
                : "Read · awaiting a maintainer's review"}
            </p>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The published policy a maintainer reviewed, and the payouts observed when
 * they did: two facts apart from what the period above was paid. */
export function TreasuryPolicy({ netuid }: { netuid: number }) {
  const query = useQuery(subnetTreasuryQuery(netuid));
  const review = query.data?.data.readings.find(
    (reading) =>
      reading.review_state === "reviewed" && reading.weight_policy && reading.miner_payouts,
  );
  if (query.isPending)
    return (
      <p className="text-ink-muted" role="status">
        Loading the published policy…
      </p>
    );
  if (query.isError) return <Unread retry={() => void query.refetch()} />;
  const policy = review?.weight_policy;
  const payouts = review?.miner_payouts;
  const from = payouts?.epochs[0]?.block_number;
  const to = payouts?.epochs.at(-1)?.block_number;
  if (!review || !policy || !payouts || from == null || to == null)
    return <p className="text-ink-muted">The reviewed policy is unavailable.</p>;
  const citation = review.evidence;
  const pinnedSource =
    citation.source_url &&
    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(citation.source_url) &&
    citation.read_at_sha &&
    /^[0-9a-f]{40}$/.test(citation.read_at_sha)
      ? `${citation.source_url}/blob/${citation.read_at_sha}`
      : null;
  return (
    <dl className="grid gap-3">
      <div>
        <dt className="text-ink-muted">Published policy, a share of validator weight</dt>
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
          <dd>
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
        <dt className="text-ink-muted">Payouts observed when the policy was reviewed</dt>
        <dd>
          {formatPct(payouts.share, 1)} of miner incentive went to {recipientsText(review)} across{" "}
          {formatNumber(payouts.epochs.length)} finalized epochs, from block {formatNumber(from)}{" "}
          through {formatNumber(to)}.
        </dd>
        {review.recipients?.map((recipient) => (
          <dd key={recipient.uid}>
            UID {recipient.uid} · {formatPct(recipient.share, 1)} ·{" "}
            <Account ss58={recipient.hotkey} />
          </dd>
        ))}
        {review.observed_changes?.map((change) => (
          <dd key={change.block_number} className="text-ink-muted">
            {formatPct(change.share, 1)} from <Block height={change.block_number} />
          </dd>
        ))}
      </div>
    </dl>
  );
}
