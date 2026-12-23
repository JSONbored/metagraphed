// GET /api/v1/subnets/{netuid}/timeline: one netuid's whole record as one
// list, oldest first -- each registration and its end, each owner change
// (the transfer within a registration and the new owner a re-registration
// installs), each token symbol change and each identity change as a diff of
// its fields, every entry with its block and time. Shared by the REST
// handler and the MCP tool; the loader reads the subnet state seam
// (src/db/subnet-history-state.ts) and the builder is pure.
//
// WHERE A BLOCK COMES FROM. A registration's block is NetworkRegisteredAt,
// the chain's own. Every other entry's block is where its row began or
// ended: exact for the rows the subnet-history walk wrote (before the
// netuid's floor; the walk bisects each change to its block, and from
// `exact_from` reads it from the chain's events), and the pass that first
// saw it for forward rows unless a finalized event confirms the boundary.
// Keep that first observation separately when an event supplies the time.
//
// WHAT MADE A CHANGE. An owner or token change within one registration names
// the event that made it, and nothing more: a swapped coldkey, an owner
// hotkey set by a call, or the runtime's own reassignment. A change with no
// matching event is `unmatched`, never a transfer.
//
// HOW FAR IT IS WHOLE. `complete_from` is the first block the record is
// whole from: the walk's first block once a walk has landed, else the first
// block the state lanes hold for the netuid. An entry before it (a
// registration the lanes first saw already held) is `predates_capture`.
// Before the producer has observed the subnets family the route declines:
// `entry_count` is null, never 0.
import {
  sanitizeIdentityHistoryFields,
  sanitizeIdentityHistoryText,
} from "./chain-identity-sanitize.ts";
import {
  selectedSubnetStateStore,
  type SubnetTimelineIdentityRow,
  type SubnetTimelineRead,
  type SubnetTimelineSubnetRow,
} from "./subnet-state-store.ts";

type Row = Record<string, unknown>;

/** The identity fields an entry diffs: the ones the identity routes serve. */
export const TIMELINE_IDENTITY_FIELDS = [
  "subnet_name",
  "description",
  "github_repo",
  "subnet_url",
  "discord",
  "logo_url",
] as const;

export const TIMELINE_KINDS = [
  "registered",
  "deregistered",
  "owner_changed",
  "token_changed",
  "identity_changed",
] as const;

/** The most entries one response lists; `entry_count` counts every one. */
export const TIMELINE_ENTRY_CAP = 2_000;

type Kind = (typeof TIMELINE_KINDS)[number];

/** What made an owner or token change. Each but the last is a chain fact;
 * `unmatched` is a change of state with no matching event found. */
export const TIMELINE_CAUSES = [
  "registration",
  "coldkey-swap",
  "owner-hotkey-set",
  "owner-reassigned",
  "symbol-updated",
  "unmatched",
] as const;

type Cause = (typeof TIMELINE_CAUSES)[number];

const EVENT_CAUSES: Readonly<Record<string, Cause>> = {
  ColdkeySwapped: "coldkey-swap",
  SubnetOwnerHotkeySet: "owner-hotkey-set",
  SubnetOwnerChanged: "owner-reassigned",
  SymbolUpdated: "symbol-updated",
};

interface TimelineChange {
  field: string;
  from: string | null;
  to: string | null;
}

export interface TimelineEntry {
  first_observed_block?: number;
  event_method?: string;
  event_index?: number;
  extrinsic_index?: number | null;
  kind: Kind;
  block_number: number;
  observed_at: string | null;
  block_exact: boolean;
  predates_capture: boolean;
  registered_at_block: number | null;
  cause: Cause | null;
  owner_coldkey: string | null;
  owner_hotkey: string | null;
  previous_owner_coldkey: string | null;
  previous_owner_hotkey: string | null;
  token_symbol: string | null;
  previous_token_symbol: string | null;
  changes: TimelineChange[];
}

/** An entry before its time and completeness are read. */
type Pending = Omit<TimelineEntry, "observed_at" | "predates_capture">;

/** At one block: a registration's end, then the registration, then what
 * changed under it. */
const ORDER: Record<Kind, number> = {
  deregistered: 0,
  registered: 1,
  owner_changed: 2,
  token_changed: 3,
  identity_changed: 4,
};

function toIso(ms: number | undefined): string | null {
  return ms === undefined ? null : new Date(ms).toISOString();
}

const symbolOf = (row: SubnetTimelineSubnetRow) =>
  sanitizeIdentityHistoryText(row.token_symbol);

/** The served fields of one identity row, sanitized as the identity routes
 * serve them; an absent identity is every field null. */
function identityFields(
  row: SubnetTimelineIdentityRow | null,
): Record<string, string | null> {
  const clean = row ? sanitizeIdentityHistoryFields({ ...row.fields }) : {};
  return Object.fromEntries(
    TIMELINE_IDENTITY_FIELDS.map((field) => {
      const value = (clean as Row)[field];
      return [field, typeof value === "string" ? value : null];
    }),
  );
}

function diff(
  from: Record<string, string | null>,
  to: Record<string, string | null>,
): TimelineChange[] {
  const changes: TimelineChange[] = [];
  for (const field of TIMELINE_IDENTITY_FIELDS) {
    const was = from[field] ?? null;
    const now = to[field] ?? null;
    if (was !== now) changes.push({ field, from: was, to: now });
  }
  return changes;
}

/** Every entry of one netuid's record, oldest first. */
export function timelineEntries(read: SubnetTimelineRead): TimelineEntry[] {
  const subnetsFloor = read.walk?.subnets_floor ?? null;
  const identitiesFloor = read.walk?.identities_floor ?? null;
  const before = (floor: number | null, block: number) =>
    floor !== null && block < floor;
  const entries: Pending[] = [];
  const blank = {
    cause: null,
    owner_coldkey: null,
    owner_hotkey: null,
    previous_owner_coldkey: null,
    previous_owner_hotkey: null,
    token_symbol: null,
    previous_token_symbol: null,
    changes: [],
  };

  // Registrations, their ends, and what changed hands under them.
  const rows = read.subnets;
  rows.forEach((row, index) => {
    const previous = index > 0 ? rows[index - 1]! : null;
    const next = rows[index + 1] ?? null;
    const registered =
      previous === null ||
      previous.registered_at_block !== row.registered_at_block;
    const owner = {
      owner_coldkey: row.owner_coldkey,
      owner_hotkey: row.owner_hotkey,
    };
    if (registered)
      entries.push({
        ...blank,
        ...owner,
        kind: "registered",
        block_number: row.registered_at_block,
        block_exact: true,
        registered_at_block: row.registered_at_block,
        token_symbol: symbolOf(row),
      });
    if (previous !== null) {
      const block = registered ? row.registered_at_block : row.valid_from;
      const exact = registered || before(subnetsFloor, row.valid_from);
      const cause: Cause = registered ? "registration" : "unmatched";
      // A hotkey that only appeared (SubnetOwnerHotkey arriving) is no
      // change of hands.
      const hotkeyMoved =
        previous.owner_hotkey !== null &&
        row.owner_hotkey !== null &&
        previous.owner_hotkey !== row.owner_hotkey;
      if (previous.owner_coldkey !== row.owner_coldkey || hotkeyMoved)
        entries.push({
          ...blank,
          ...owner,
          kind: "owner_changed",
          block_number: block,
          block_exact: exact,
          registered_at_block: row.registered_at_block,
          cause,
          previous_owner_coldkey: previous.owner_coldkey,
          previous_owner_hotkey: previous.owner_hotkey,
        });
      const symbol = symbolOf(row);
      const was = symbolOf(previous);
      if (symbol !== null && was !== null && symbol !== was)
        entries.push({
          ...blank,
          kind: "token_changed",
          block_number: block,
          block_exact: exact,
          registered_at_block: row.registered_at_block,
          cause,
          token_symbol: symbol,
          previous_token_symbol: was,
        });
    }
    // A registration ends where its last row closed, or where the next
    // registration of the netuid pruned it, whichever came first.
    const last =
      next === null || next.registered_at_block !== row.registered_at_block;
    if (last && row.valid_to !== null) {
      const pruned =
        next !== null && next.registered_at_block <= row.valid_to
          ? next.registered_at_block
          : null;
      entries.push({
        ...blank,
        ...owner,
        kind: "deregistered",
        block_number: pruned ?? row.valid_to,
        block_exact: pruned !== null || before(subnetsFloor, row.valid_to),
        registered_at_block: row.registered_at_block,
      });
    }
  });

  // The registration a block lies in, for an identity entry.
  const registrationAt = (block: number) => {
    const held = rows.find(
      (row) =>
        row.valid_from <= block &&
        (row.valid_to === null || row.valid_to > block),
    );
    return held ? held.registered_at_block : null;
  };

  // Identity changes as diffs: a row against the one it follows directly,
  // or against no identity after a gap; a row closed with none after it
  // removed the identity.
  const identities = read.identities;
  identities.forEach((row, index) => {
    const previous = index > 0 ? identities[index - 1]! : null;
    const follows = previous !== null && previous.valid_to === row.valid_from;
    const changes = diff(
      identityFields(follows ? previous : null),
      identityFields(row),
    );
    if (changes.length > 0)
      entries.push({
        ...blank,
        kind: "identity_changed",
        block_number: row.valid_from,
        block_exact: before(identitiesFloor, row.valid_from),
        registered_at_block: registrationAt(row.valid_from),
        changes,
      });
    const next = identities[index + 1] ?? null;
    if (row.valid_to !== null && next?.valid_from !== row.valid_to) {
      const removed = diff(identityFields(row), identityFields(null));
      if (removed.length > 0)
        entries.push({
          ...blank,
          kind: "identity_changed",
          block_number: row.valid_to,
          block_exact: before(identitiesFloor, row.valid_to),
          registered_at_block: registrationAt(row.valid_to - 1),
          changes: removed,
        });
    }
  });

  const from = completeFrom(read);
  return entries
    .map((entry) => {
      const confirmed = read.confirmations?.get(
        `${entry.kind}:${entry.block_number}`,
      );
      const block = confirmed?.block_number ?? entry.block_number;
      return {
        ...entry,
        ...confirmed,
        cause:
          entry.cause === "unmatched" && confirmed
            ? EVENT_CAUSES[confirmed.event_method]!
            : entry.cause,
        block_exact: entry.block_exact || !!confirmed,
        observed_at: toIso(read.times[block]),
        predates_capture: from !== null && block < from,
      };
    })
    .sort(
      (a, b) =>
        a.block_number - b.block_number || ORDER[a.kind] - ORDER[b.kind],
    );
}

/** The first block the record is whole from: the walk's first block, else
 * the first block the state lanes hold for the netuid, else null. */
export function completeFrom(read: SubnetTimelineRead): number | null {
  if (read.walk) return read.walk.complete_from;
  const firsts = [
    read.subnets[0]?.valid_from,
    read.identities[0]?.valid_from,
  ].filter((block): block is number => block !== undefined);
  return firsts.length === 0 ? null : Math.min(...firsts);
}

export function buildSubnetTimeline(
  read: SubnetTimelineRead | null,
  netuid: unknown,
): Row {
  const entries = read ? timelineEntries(read) : [];
  return {
    schema_version: 1,
    netuid,
    observed_block: read?.observed_block ?? null,
    captured_at: read ? toIso(read.observed_ms) : null,
    complete_from: read ? completeFrom(read) : null,
    exact_from: read?.walk?.exact_from ?? null,
    walked: read ? read.walk !== null : null,
    entry_count: read ? entries.length : null,
    entries: entries.slice(0, TIMELINE_ENTRY_CAP),
  };
}

/**
 * A store read, or null: for no store bound, a store without the timeline,
 * the subnets family not yet observed, or a read that failed. Each renders
 * as the same schema-stable decline.
 */
export async function loadSubnetTimeline(
  env: unknown,
  netuid: number,
): Promise<SubnetTimelineRead | null> {
  try {
    return (await selectedSubnetStateStore(env)?.timeline?.(netuid)) ?? null;
  } catch {
    return null;
  }
}
