import type { FactCells } from "@jsonbored/ui-kit";
import { asDecodedCall, callArgValue } from "@jsonbored/chain-summaries";
import type { Block, ChainEvent, Extrinsic } from "@/lib/metagraphed/types";
import { callLabel, eventLabel } from "@/components/metagraphed/chain-stream/chain-stream-logic";
import { formatNumber } from "@/lib/metagraphed/format";
import {
  asRao,
  asRawAlpha,
  parseUnsignedDecimal,
  raoToTao,
  rawAlphaToAlpha,
} from "@/lib/metagraphed/units";

/**
 * The derivations behind /blocks/$ref and /extrinsics/$hash (#11621). Pure,
 * so every rule below is testable without a browser and the two pages stay
 * thin enough to read in one sitting.
 */

/**
 * The blocks endpoint permits at most 100 rows. Keep the centred cadence
 * window one row below that ceiling: an odd count keeps the subject in the
 * middle without asking the API for an invalid 101-row response.
 */
export const CADENCE_BLOCK_LIMIT = 99;

/** How many blocks either side of the subject the cadence line covers. */
export const CADENCE_SPAN = (CADENCE_BLOCK_LIMIT - 1) / 2;

/** The [start, end] block range a cadence line asks the feed for. */
export function cadenceRange(block: number, span = CADENCE_SPAN): [number, number] {
  // Clamped at the genesis end: a negative block_start is not a smaller
  // window, it is a request the API has no answer for.
  return [Math.max(0, block - span), block + span];
}

export interface CadencePoint {
  t: number;
  v: number;
  block: number;
}

/**
 * Block time against block number, for the window around one block.
 *
 * `t` is the BLOCK NUMBER, not a timestamp. The x axis of this chart is the
 * chain's own clock: plotting against wall time would space the points by the
 * very quantity the chart measures, so a slow block would be drawn wide as
 * well as tall and say the same thing twice.
 *
 * Ascending, because a chart read left-to-right is read oldest-first, while
 * the feed answers newest-first.
 */
export function cadencePoints(blocks: readonly Block[]): CadencePoint[] {
  const ordered = [...blocks].sort((a, b) => a.block_number - b.block_number);
  const points: CadencePoint[] = [];
  for (let i = 1; i < ordered.length; i += 1) {
    const now = ordered[i]!;
    const prev = ordered[i - 1]!;
    // Only consecutive blocks measure a block time. A gap in the feed would
    // otherwise be drawn as one very slow block, which is a claim about the
    // chain made from a fact about the indexer.
    if (now.block_number !== prev.block_number + 1) continue;
    const a = now.observed_at ? Date.parse(now.observed_at) : NaN;
    const b = prev.observed_at ? Date.parse(prev.observed_at) : NaN;
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    const gap = a - b;
    if (gap <= 0) continue;
    points.push({ t: now.block_number, v: gap / 1000, block: now.block_number });
  }
  return points;
}

export interface Segment {
  key: string;
  label: string;
  value: number;
}

/**
 * A block's events grouped by pallet, largest first.
 *
 * By pallet rather than by `Pallet.Event`: a block emits a handful of pallets
 * and dozens of distinct events, and the question the composition answers is
 * "what kind of work was this block", which is the pallet's question.
 */
export function eventsByPallet(events: readonly ChainEvent[]): Segment[] {
  const counts = new Map<string, number>();
  for (const event of events) {
    const pallet = event.pallet?.trim();
    if (pallet) counts.set(pallet, (counts.get(pallet) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([key, value]) => ({ key, label: key, value }))
    .sort((a, b) => b.value - a.value || a.key.localeCompare(b.key));
}

export interface ArgRow {
  key: string;
  name: string;
  type: string | null;
  value: string;
}

/**
 * An extrinsic's call arguments as name / type / decoded value rows.
 *
 * Values are stringified here rather than in the cell so the CSV, the sort
 * and the screen all say the same thing. An object or array argument is
 * rendered as compact JSON: it is one value, and splitting it into more rows
 * would invent structure the call does not have.
 */
export function argRows(args: Extrinsic["call_args"]): ArgRow[] {
  if (!Array.isArray(args)) {
    return Object.entries(args ?? {}).map(([name, value], i) => ({
      key: `${i}-${name}`,
      name,
      type: null,
      value: stringifyArg(value),
    }));
  }
  return args.map((arg, i) => {
    const record = (arg ?? {}) as Record<string, unknown>;
    const name = typeof record.name === "string" && record.name ? record.name : `arg ${i}`;
    return {
      key: `${i}-${name}`,
      name,
      type: typeof record.type === "string" && record.type ? record.type : null,
      value: stringifyArg(record.value),
    };
  });
}

/** Call order describes submitted instructions. A successful wrapper can
 * still contain failed or skipped instructions. */
export function nestedCalls(args: unknown) {
  const rows: { path: string; call: string }[] = [];
  function visit(parent: unknown, prefix: string, depth: number) {
    const calls = callArgValue(parent, "calls");
    const call = callArgValue(parent, "call");
    const children = Array.isArray(calls) ? calls : call != null ? [call] : [];
    for (const [index, raw] of children.entries()) {
      if (rows.length >= 100 || depth >= 6) return false;
      const path = prefix + String(index + 1);
      const decoded = asDecodedCall(raw);
      rows.push({
        path,
        call: decoded
          ? (callLabel(decoded.call_module, decoded.call_function) ?? "Undecoded call")
          : "Undecoded call",
      });
      if (decoded && !visit(decoded.call_args, path + ".", depth + 1)) return false;
    }
    return true;
  }
  const complete = visit(args, "", 0);
  return { rows, complete };
}

export function dispatchOutcome(success: boolean | null | undefined, events: ChainEvent[]) {
  const interrupted = events.find((e) => e.pallet === "Utility" && e.method === "BatchInterrupted");
  if (interrupted)
    return {
      message: "A call in this batch failed. Later calls in the batch were skipped.",
      href: eventHref(interrupted),
    };
  const failed = events.find((e) => e.pallet === "System" && e.method === "ExtrinsicFailed");
  if (success === false || failed)
    return {
      message: "The call failed. A network fee may still apply.",
      href: failed ? eventHref(failed) : null,
    };
  if (success == null) return { message: "The outcome has not been decoded.", href: null };
  return null;
}

/** Items a summarised list argument names before its ellipsis. */
const ARG_LIST_PREVIEW = 6;

/**
 * How one argument value reads in a table cell. A single address- or
 * hash-like token is an identifier, middle-truncated with its copy control. A
 * list is summarised as its length and first few items: middle-truncating
 * `[7,9,12,…]` cut through the JSON and left a fragment like `[7,9,1…ted]"]`
 * that named neither the length nor the items. Anything else reads as is.
 */
export function argDisplay(
  value: string,
  type?: string | null,
): { text: string; identifier: boolean } {
  // A byte argument served as text, such as a remark, is what somebody typed.
  // It reads literally, whatever list or address it resembles.
  if (type === "Vec<u8>" && !value.startsWith("0x")) return { text: value, identifier: false };
  // Keep the original integer in ArgRow for copying. Only the runtime
  // descriptor can distinguish a balance from a plain u64 or an identifier.
  if (type === "TaoBalance" || type === "Compact<TaoBalance>") {
    const rao = parseUnsignedDecimal(value);
    if (rao != null) return { text: `${raoToTao(asRao(rao))}τ`, identifier: false };
  }
  if (type === "AlphaBalance" || type === "Compact<AlphaBalance>") {
    const raw = parseUnsignedDecimal(value);
    if (raw != null) return { text: `${rawAlphaToAlpha(asRawAlpha(raw))} α`, identifier: false };
  }
  if (value.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) {
        const items = parsed.map((item) =>
          typeof item === "string" ? item : JSON.stringify(item),
        );
        const preview = items.slice(0, ARG_LIST_PREVIEW).join(", ");
        const more = items.length > ARG_LIST_PREVIEW ? ", …" : "";
        const noun = items.length === 1 ? "item" : "items";
        return {
          text:
            items.length === 0
              ? "0 items"
              : `${formatNumber(items.length)} ${noun}: ${preview}${more}`,
          identifier: false,
        };
      }
    } catch {
      // Not JSON: fall through and show it as text.
    }
  }
  return {
    text: value,
    identifier: /^(0x[0-9a-fA-F]{16,}|[1-9A-HJ-NP-Za-km-z]{40,})$/.test(value),
  };
}

/**
 * A raw chain event's decoded arguments as stable, copyable label/value rows.
 *
 * Event args are less regular than call args: runtimes may publish an object,
 * an array, or a scalar. Keep the top-level shape visible without recursively
 * inventing a schema the runtime did not provide.
 */
export function eventArgRows(args: ChainEvent["args"]): ArgRow[] {
  if (args === null || args === undefined) return [];
  if (Array.isArray(args)) {
    return args.map((value, index) => ({
      key: String(index),
      name: `arg ${index}`,
      type: null,
      value: stringifyArg(value),
    }));
  }
  if (typeof args === "object") {
    return Object.entries(args as Record<string, unknown>).map(([name, value]) => ({
      key: name,
      name,
      type: null,
      value: stringifyArg(value),
    }));
  }
  return [{ key: "value", name: "value", type: null, value: stringifyArg(args) }];
}

/** Canonical deep link for one decoded event, when both coordinates exist. */
export function eventHref(event: Pick<ChainEvent, "block_number" | "event_index">): string | null {
  const block = event.block_number;
  const index = event.event_index;
  if (!Number.isSafeInteger(block) || !Number.isSafeInteger(index) || block! < 0 || index! < 0) {
    return null;
  }
  return `/events/${block}/${index}`;
}

/** The route form accepted by the extrinsic detail resolver: block-index. */
export function eventExtrinsicHref(
  event: Pick<ChainEvent, "block_number" | "extrinsic_index">,
): string | null {
  const block = event.block_number;
  const index = event.extrinsic_index;
  if (!Number.isSafeInteger(block) || !Number.isSafeInteger(index) || block! < 0 || index! < 0) {
    return null;
  }
  return `/extrinsics/${block}-${index}`;
}

function stringifyArg(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export interface Fact {
  key: string;
  label: string;
  value: string;
}

/**
 * The block hero's sentence facts.
 *
 * `spec` is included because it is the one field that tells a reader whether
 * this block ran the runtime they think it did, and it is free — the detail
 * response carries it. Size is NOT included: the endpoint publishes no byte
 * count for a block, and a stat strip with a permanent em-dash in it teaches
 * readers to stop reading stat strips.
 */
export function blockFacts(
  block: Block | null | undefined,
  fmt: { count: (n: number) => string },
): Fact[] {
  if (!block) return [];
  const facts: Fact[] = [];
  if (typeof block.extrinsic_count === "number") {
    facts.push({
      key: "extrinsics",
      label: "extrinsics",
      value: fmt.count(block.extrinsic_count),
    });
  }
  if (typeof block.event_count === "number") {
    facts.push({ key: "events", label: "events", value: fmt.count(block.event_count) });
  }
  const spec = block.spec_version;
  if (typeof spec === "number") facts.push({ key: "spec", label: "spec", value: fmt.count(spec) });
  return facts;
}

/**
 * The block hero's ruled metric ledger.
 *
 * A single known reading remains in the sentence: a one-cell fact strip
 * would look like a missing comparison. Two or three known readings form a
 * scan-friendly ledger, with the runtime spec written out instead of the
 * cramped inline "spec" label.
 */
export function blockFactCells(
  block: Block | null | undefined,
  fmt: { count: (n: number) => string },
  /** Draws the runtime spec, so the page can link it to its own page. */
  spec: (value: string) => FactCells[number]["value"] = (value) => value,
): FactCells | undefined {
  const facts = blockFacts(block, fmt).map((fact) => ({
    label:
      fact.key === "spec"
        ? "Runtime spec"
        : `${fact.label.slice(0, 1).toUpperCase()}${fact.label.slice(1)}`,
    value: fact.key === "spec" ? spec(fact.value) : fact.value,
  }));

  if (facts.length === 2) return [facts[0]!, facts[1]!];
  if (facts.length === 3) return [facts[0]!, facts[1]!, facts[2]!];
  return undefined;
}

/**
 * A header-published zero is already decisive evidence: a second detail read
 * can only return the same empty collection. Unknown counts still fetch, so
 * the UI never infers absence from a missing or delayed header field.
 */
export function shouldFetchCountedBlockDetail(count: number | null | undefined): boolean {
  return count !== 0;
}

/** The extrinsic hero's sentence facts. */
export function extrinsicFacts(
  extrinsic: Extrinsic | null | undefined,
  fmt: { count: (n: number) => string; tao: (n: number) => string },
): Fact[] {
  if (!extrinsic) return [];
  const facts: Fact[] = [];
  if (typeof extrinsic.block_number === "number") {
    facts.push({
      key: "block",
      label: "in block",
      value: `#${fmt.count(extrinsic.block_number)}`,
    });
  }
  // Stated only when the tier HAS a reading: `success == null` means no
  // decode, which is not "failed" and must not be drawn as it.
  if (extrinsic.success != null) {
    facts.push({ key: "result", label: "result", value: extrinsic.success ? "ok" : "failed" });
  }
  if (typeof extrinsic.fee_tao === "number") {
    facts.push({ key: "fee", label: "fee", value: fmt.tao(extrinsic.fee_tao) });
  }
  if (typeof extrinsic.tip_tao === "number" && extrinsic.tip_tao > 0) {
    facts.push({ key: "tip", label: "tip", value: fmt.tao(extrinsic.tip_tao) });
  }
  return facts;
}

/** A call template can describe a transfer in the past tense even when it failed. */
export function confirmedSummary(extrinsic: Extrinsic | null): string | null {
  return extrinsic?.success === true ? (extrinsic.summary ?? null) : null;
}

/** `module.function` for a title, or the hash's short form, or the ref. */
export function extrinsicTitle(extrinsic: Extrinsic | null | undefined, fallback: string): string {
  return callLabel(extrinsic?.call_module, extrinsic?.call_function) ?? fallback;
}

export { callLabel, eventLabel };

/**
 * The previous / next block a hero's two actions point at.
 *
 * Returned as hrefs rather than numbers so the caller cannot accidentally
 * build `/blocks/null`: an absent neighbour is an absent action, which is how
 * the head of the chain and genesis are meant to render.
 */
export function neighbourHrefs(
  prev: number | null | undefined,
  next: number | null | undefined,
): { prev: string | null; next: string | null } {
  return {
    prev: typeof prev === "number" ? `/blocks/${prev}` : null,
    next: typeof next === "number" ? `/blocks/${next}` : null,
  };
}

const isIndex = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * The neighbouring events of one event in its block (#12027).
 *
 * The block's event record is complete (the route takes no limit), so the
 * neighbours are the nearest indices present in it, and an index the record
 * lacks never gets a link.
 */
export function eventNeighbourHrefs(
  block: number | null | undefined,
  index: number,
  eventIndices: readonly (number | null | undefined)[],
): { prev: string | null; next: string | null } {
  if (!isIndex(block)) return { prev: null, next: null };
  let prev: number | null = null;
  let next: number | null = null;
  for (const value of eventIndices) {
    if (!isIndex(value)) continue;
    if (value < index && (prev == null || value > prev)) prev = value;
    if (value > index && (next == null || value < next)) next = value;
  }
  return {
    prev: prev == null ? null : `/events/${block}/${prev}`,
    next: next == null ? null : `/events/${block}/${next}`,
  };
}

/**
 * The neighbouring extrinsics of one extrinsic in its block (#12027).
 *
 * Extrinsic indices run 0..count-1 with no gaps, so the previous one exists
 * whenever the index is above zero; the next one is offered only while the
 * block's extrinsic count is known and says it exists.
 */
export function extrinsicNeighbourHrefs(
  block: number | null | undefined,
  index: number | null | undefined,
  extrinsicCount: number | null | undefined,
): { prev: string | null; next: string | null } {
  if (!isIndex(block) || !isIndex(index)) return { prev: null, next: null };
  return {
    prev: index > 0 ? `/extrinsics/${block}-${index - 1}` : null,
    next:
      isIndex(extrinsicCount) && index + 1 < extrinsicCount
        ? `/extrinsics/${block}-${index + 1}`
        : null,
  };
}

/**
 * What the extrinsic page's raw-event table says when it holds no rows
 * (#12027).
 *
 * The page reads two tiers. "Decoded economic effects" are the account events
 * attributed to this call, carried on the extrinsic record itself; "What it
 * produced" is the raw chain-event index for the call's block and position,
 * which keeps a narrower window. An audit found a page showing one decoded
 * effect directly above "No events are decoded for this extrinsic" -- two
 * tiers answering differently, read as a contradiction. When the effects
 * table has rows, the empty raw table says which tier is silent instead of
 * claiming the call emitted nothing.
 */
export function extrinsicEventsEmpty(economicEffects: number): string {
  if (economicEffects <= 0) return "No events are decoded for this extrinsic.";
  const effects = economicEffects === 1 ? "effect above comes" : "effects above come";
  return (
    `The raw event index holds no events for this call. The ${economicEffects} economic ${effects} ` +
    "from the account-event tier, which is kept separately, so this call did emit events."
  );
}
