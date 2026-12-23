// What an account-event alert says. One payload for every channel: a webhook
// receives the events, a chat or an email one line each, a push the sentence.
import type {
  AlertEvent,
  DueAccountEvents,
} from "../schemas-src/alert-event-wire.ts";

const API_ORIGIN = "https://api.metagraph.sh";

const short = (account: string) =>
  `${account.slice(0, 6)}…${account.slice(-6)}`;

function line(event: AlertEvent): string {
  const parts = [`#${event.block_number}`, event.event_kind];
  if (event.netuid !== null) parts.push(`SN${event.netuid}`);
  if (event.amount_tao !== null)
    parts.push(`${event.amount_tao.toFixed(4)} TAO`);
  if (event.hotkey !== null) parts.push(`hotkey ${short(event.hotkey)}`);
  if (event.coldkey !== null) parts.push(`coldkey ${short(event.coldkey)}`);
  return parts.join(" · ");
}

/** The public feed of the same blocks under the alert's own filter: its
 * account's or its subnet's, else its kind's. No feed filters by amount, so
 * one of an alert with a minimum lists smaller events too, and an alert on an
 * amount alone has none. */
function feedUrl(due: DueAccountEvents): string | null {
  const { account, netuid, eventKind } = due.trigger;
  const query = new URLSearchParams();
  let path: string;
  if (account || typeof netuid === "number") {
    path = account
      ? `/api/v1/accounts/${encodeURIComponent(account)}/events`
      : `/api/v1/subnets/${netuid}/events`;
    if (account && typeof netuid === "number")
      query.set("netuid", String(netuid));
    if (eventKind) query.set("kind", eventKind);
    query.set("block_start", String(due.from_block));
    query.set("block_end", String(due.to_block));
  } else if (eventKind) {
    // By name alone, as the alert is: two pallets may share one.
    path = "/api/v1/chain-events";
    query.set("method", eventKind);
    query.set("before", String(due.to_block + 1));
  } else return null;
  return `${API_ORIGIN}${path}?${query}`;
}

export function accountEventsPayload(
  due: DueAccountEvents,
): Record<string, unknown> {
  const { events, trigger } = due;
  const kinds = [...new Set(events.map((event) => event.event_kind))];
  const netuids = [...new Set(events.map((event) => event.netuid))];
  // The events listed name the kind only where they are all of them.
  const listed = due.count_exact && due.event_count === events.length;
  const kind =
    trigger.eventKind ?? (listed && kinds.length === 1 ? kinds[0]! : null);
  const netuid =
    trigger.netuid ?? (listed && netuids.length === 1 ? netuids[0]! : null);
  const url = feedUrl(due);
  const sentence =
    `${due.count_exact ? "" : "At least "}${due.event_count} ` +
    `${kind ?? "account"} ${due.event_count === 1 ? "event" : "events"}` +
    (trigger.account ? ` for ${short(trigger.account)}` : "") +
    (netuid === null ? "" : ` on SN${netuid}`);
  return {
    table: "account_events",
    ...(kind === null ? {} : { event_kind: kind }),
    ...(netuid === null ? {} : { netuid }),
    action_sentence: sentence,
    from_block: due.from_block,
    to_block: due.to_block,
    event_count: due.event_count,
    count_exact: due.count_exact,
    events,
    feed_url: url,
    last_today: due.last_today,
    // What must be read comes first: a channel's limit cuts the list's end.
    lines: [
      sentence,
      ...(listed
        ? []
        : [
            `The first ${events.length} are below.` +
              (url ? ` All of them: ${url}` : ""),
          ]),
      ...(due.last_today
        ? [
            "This alert has reached its daily limit and is quiet until 00:00 UTC.",
          ]
        : []),
      ...events.map(line),
    ],
  };
}
