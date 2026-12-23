// What a subnet-change alert says. One payload for every channel: a webhook
// receives the changes whole, a chat or an email one line each, a push the
// sentence.
import type { DueSubnetChanges } from "./alert-changes.ts";
import type { WatchChange } from "./watch-changes.ts";

/** The most lines a chat message lists. */
export const ALERT_CHANGE_LINES_MAX = 10;

const LABELS: Record<WatchChange["kind"], string> = {
  registered: "registered",
  reregistered: "registered again under a new owner",
  deregistered: "deregistered",
  owner_changed: "owner changed",
  rebranded: "rebranded",
  repository_changed: "repository changed",
  identity_changed: "identity changed",
  take_changed: "validator take changed",
  holder_moved: "large stake movement",
  net_flow: "net stake flow",
  liquidity_changed: "liquidity changed",
  emission_changed: "emission changed",
};

function line(change: WatchChange): string {
  const parts = [`SN${change.netuid} ${LABELS[change.kind]}`];
  if (change.amount_tao !== null)
    parts.push(`${change.amount_tao.toFixed(2)} TAO`);
  if (change.change_pct !== null) parts.push(`${change.change_pct}%`);
  for (const { field, before, after } of change.changes)
    parts.push(`${field} ${before ?? "none"} -> ${after ?? "none"}`);
  parts.push(change.source_url);
  return parts.join(" · ");
}

export function subnetChangePayload(
  row: { trigger_id: string } & Record<string, unknown>,
): Record<string, unknown> {
  const due = row as unknown as DueSubnetChanges;
  const netuids = [...new Set(due.changes.map((change) => change.netuid))];
  const noun = due.change_count === 1 ? "change" : "changes";
  const shown = due.changes.slice(0, ALERT_CHANGE_LINES_MAX);
  return {
    table: "subnet_changes",
    event_kind: "subnet_change",
    action_sentence: `${due.change_count} ${noun} on ${netuids.map((id) => `SN${id}`).join(", ")}`,
    ...(netuids.length === 1 ? { netuid: netuids[0] } : {}),
    since: due.since,
    until: due.until,
    change_count: due.change_count,
    changes: due.changes,
    missed: due.missed,
    lines: [
      ...shown.map(line),
      ...(due.change_count > shown.length
        ? [`and ${due.change_count - shown.length} more`]
        : []),
    ],
  };
}
