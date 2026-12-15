import { FilterSelect } from "@jsonbored/ui-kit";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { isValidSs58 } from "@/lib/metagraphed/accounts";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { formatAbsoluteTime, formatNumber } from "@/lib/metagraphed/format";
import { blockChainEventsQuery, subnetEventsQuery } from "@/lib/metagraphed/queries";
import type { AccountEvent } from "@/lib/metagraphed/types";
import { eventExtrinsicHref } from "../chain-detail/chain-detail-logic";
import { ErrorState } from "../states";
import { Account, Block } from "../subnet-change";

const kinds = [
  ["LockMoved", "Support moved"],
  ["StakeLocked", "Alpha locked"],
  ["StakeUnlocked", "Alpha unlocked"],
  ["PerpetualLockUpdated", "Lock terms changed"],
] as const;

const button =
  "mg-focus-ring min-h-11 rounded border border-rule-strong px-4 text-13 hover:bg-layer";

function Key({ value }: { value: unknown }) {
  return typeof value === "string" && isValidSs58(value) ? <Account ss58={value} /> : <>Unknown</>;
}

// SCALE newtypes may be returned as a single-element tuple.
function scalar(value: unknown) {
  return Array.isArray(value) && value.length === 1 ? value[0] : value;
}

function matchesAction(args: unknown, event: AccountEvent): args is Record<string, unknown> {
  if (
    !args ||
    typeof args !== "object" ||
    !("netuid" in args) ||
    scalar(args.netuid) !== event.netuid ||
    !("coldkey" in args) ||
    !event.coldkey ||
    args.coldkey !== event.coldkey
  ) {
    return false;
  }
  if (event.event_kind === "PerpetualLockUpdated") return true;
  if (!event.hotkey) return false;
  if (event.event_kind === "LockMoved") {
    return "destination_hotkey" in args && args.destination_hotkey === event.hotkey;
  }
  return "hotkey" in args && args.hotkey === event.hotkey;
}

function exactAmount(value: unknown): string | null {
  const raw = scalar(value);
  if (typeof raw !== "string" && !Number.isSafeInteger(raw)) return null;
  if (!/^\d+$/.test(String(raw))) return null;
  const digits = String(raw).padStart(10, "0");
  return `${digits.slice(0, -9)}.${digits.slice(-9)} α`;
}

// Only an opened row requests its block. The account index carries the
// destination alone and cannot say which lock terms were selected.
function Evidence({ event }: { event: AccountEvent }) {
  const block = event.block_number!;
  const query = useQuery({ ...blockChainEventsQuery(String(block)), retry: 0 });
  useRegisterApiSource([`/api/v1/blocks/${block}/chain-events`]);
  if (query.isPending) return <p role="status">Reading event…</p>;
  if (query.isError)
    return <ErrorState error={query.error} onRetry={() => void query.refetch()} context="event" />;
  const record = query.data.data.events.find(
    (row) =>
      row.block_number === block &&
      row.event_index === event.event_index &&
      row.pallet === "SubtensorModule" &&
      row.method === event.event_kind,
  );
  const args = record?.args;
  if (!record || !matchesAction(args, event)) return <p>Event details unavailable.</p>;
  const extrinsic = eventExtrinsicHref(record);
  return (
    <div className="grid gap-1">
      <p>
        Supporter · <Key value={event.coldkey} />
      </p>
      {event.event_kind === "LockMoved" ? (
        <>
          <p>
            From · <Key value={args.origin_hotkey} />
          </p>
          <p>
            To · <Key value={event.hotkey} />
          </p>
          <p>The event records a change of support without specifying an amount.</p>
        </>
      ) : event.event_kind === "PerpetualLockUpdated" ? (
        <p>
          {typeof args.enabled === "boolean"
            ? args.enabled
              ? "Perpetual lock enabled"
              : "Lock switched to gradual release"
            : "Updated terms unavailable"}
        </p>
      ) : (
        <>
          <p>
            Hotkey · <Key value={event.hotkey} />
          </p>
          <p>Recorded amount · {exactAmount(args.amount) ?? "Unavailable"}</p>
        </>
      )}
      <p>
        <Link
          className="underline underline-offset-2"
          to="/events/$block/$index"
          params={{ block: String(block), index: String(event.event_index) }}
        >
          Event {event.event_index}
        </Link>
        {extrinsic ? (
          <a className="ml-3 underline underline-offset-2" href={extrinsic}>
            Extrinsic {record.extrinsic_index}
          </a>
        ) : null}
      </p>
    </div>
  );
}

function Action({ event, prior }: { event: AccountEvent; prior: boolean }) {
  const [open, setOpen] = useState(false);
  const measured = event.event_kind === "StakeLocked" || event.event_kind === "StakeUnlocked";
  return (
    <li className="grid gap-1 border-t border-rule py-2 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap gap-x-3">
        <Block height={event.block_number!} />
        <span className="text-ink-muted">{formatAbsoluteTime(event.observed_at)}</span>
        {prior ? <span>Earlier registration</span> : null}
      </div>
      <details onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary className="mg-focus-ring min-h-11 cursor-pointer py-2">
          {kinds.find(([kind]) => kind === event.event_kind)?.[1]}
          {measured && event.alpha_amount != null && event.alpha_amount >= 0
            ? ` · ${formatNumber(event.alpha_amount)} α`
            : null}
        </summary>
        {open ? <Evidence event={event} /> : null}
      </details>
    </li>
  );
}

export function LockActions({ netuid, registeredAt }: { netuid: number; registeredAt?: number }) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState("LockMoved");
  const [pages, setPages] = useState<string[]>([]);
  const cursor = pages.at(-1);
  const query = useQuery({
    ...subnetEventsQuery(netuid, { kind, cursor, limit: 10 }),
    enabled: open,
    retry: 0,
  });
  const result = query.data?.data;
  const valid =
    result?.measured &&
    result.events.every(
      (e) =>
        e.netuid === netuid &&
        e.event_kind === kind &&
        Number.isSafeInteger(e.block_number) &&
        e.block_number! >= 0 &&
        Number.isSafeInteger(e.event_index) &&
        e.event_index! >= 0,
    );
  const next = valid && result.next_cursor;
  useRegisterApiSource(open ? [`/api/v1/subnets/${netuid}/events?kind=${kind}`] : []);
  return (
    <details className="mt-2 border-t border-rule" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="mg-focus-ring min-h-11 cursor-pointer py-3">
        Lock activity across registrations
      </summary>
      <p className="mg-section-note mb-2">
        Any holder can redirect support. These events do not establish a sale or a change of owner.
        Earlier records may be missing from the subnet index.
      </p>
      <FilterSelect
        aria-label="Lock action"
        className="mg-focus-ring min-h-11 appearance-auto! border-rule!"
        value={kind}
        onChange={(e) => {
          setKind(e.target.value);
          setPages([]);
        }}
      >
        {kinds.map(([value, name]) => (
          <option value={value} key={value}>
            {name}
          </option>
        ))}
      </FilterSelect>
      {!open ? null : query.isPending ? (
        <p role="status">Reading lock activity…</p>
      ) : query.isError ? (
        <ErrorState
          error={query.error}
          onRetry={() => void query.refetch()}
          context="lock history"
        />
      ) : !valid ? (
        <p>Lock activity unavailable for this page.</p>
      ) : result.events.length === 0 ? (
        <p>No indexed records on this page.</p>
      ) : (
        <ol>
          {result.events.map((event) => (
            <Action
              key={`${event.block_number}-${event.event_index}`}
              event={event}
              prior={registeredAt != null && event.block_number! < registeredAt}
            />
          ))}
        </ol>
      )}
      {pages.length || next ? (
        <div className="flex flex-wrap gap-2">
          <button
            className={button}
            type="button"
            disabled={!pages.length}
            onClick={() => setPages(pages.slice(0, -1))}
          >
            Newer actions
          </button>
          <button
            className={button}
            type="button"
            disabled={!next || pages.includes(next)}
            onClick={() => next && setPages([...pages, next])}
          >
            Older actions
          </button>
        </div>
      ) : null}
    </details>
  );
}
