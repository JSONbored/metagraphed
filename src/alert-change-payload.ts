// What a subnet-change alert says. One payload for every channel: a webhook
// receives the changes whole, a chat or an email one line each, a push the
// sentence.
import type { DueSubnetChanges } from "../schemas-src/alert-change-wire.ts";
import type { WatchChange } from "./watch-changes.ts";

/** The most lines a chat message lists. */
export const ALERT_CHANGE_LINES_MAX = 10;
/** The most characters of one value a chat message shows. */
const VALUE_MAX = 60;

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

/** A value set on chain is its author's text. In a code span no channel reads
 * it as a mention, a link or markup, and it stays on its line. */
function quoted(value: string | null): string {
  if (value === null) return "none";
  const text = value.replace(/[`\s]+/g, " ");
  return `\`${text.length > VALUE_MAX ? `${text.slice(0, VALUE_MAX - 1)}…` : text}\``;
}

function line(change: WatchChange): string {
  const parts = [`SN${change.netuid} ${LABELS[change.kind]}`];
  if (change.amount_tao !== null)
    parts.push(`${change.amount_tao.toFixed(2)} TAO`);
  if (change.change_pct !== null) parts.push(`${change.change_pct}%`);
  for (const { field, before, after } of change.changes)
    parts.push(`${field} ${quoted(before)} -> ${quoted(after)}`);
  parts.push(change.source_url);
  return parts.join(" · ");
}

export function subnetChangePayload(
  due: DueSubnetChanges,
): Record<string, unknown> {
  const netuids = [...new Set(due.changes.map((change) => change.netuid))];
  const noun = due.change_count === 1 ? "change" : "changes";
  const sentence =
    netuids.length === 0
      ? "Some changes could not be read"
      : `${due.change_count} ${noun} on ${netuids.map((id) => `SN${id}`).join(", ")}` +
        (due.missed ? "; some may be missing" : "");
  return {
    table: "subnet_changes",
    event_kind: "subnet_change",
    action_sentence: sentence,
    ...(netuids.length === 1 ? { netuid: netuids[0] } : {}),
    since: due.since,
    until: due.until,
    change_count: due.change_count,
    changes: due.changes,
    missed: due.missed,
    // The count first: a message lists only the newest.
    lines: [
      sentence,
      ...(due.missed
        ? [
            `Changes from ${due.missed.from} to ${due.missed.to} may be missing: too many or too old to read.`,
          ]
        : []),
      ...due.changes.slice(0, ALERT_CHANGE_LINES_MAX).map(line),
    ],
  };
}
