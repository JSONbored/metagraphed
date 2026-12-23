/**
 * What the emission picture says, as pure functions of its one read: the
 * sentence, the two bars, the table's rows and the daily columns. Every
 * figure comes from the read's parts, so the words and the drawing cannot
 * disagree.
 */
import {
  formatAbsoluteTime,
  formatNumber,
  formatTaoPerAlpha,
  formatUsd,
} from "@/lib/metagraphed/format";
import type { ApiSchema } from "@/lib/metagraphed/types";

export type EmissionRecipients = ApiSchema<"SubnetEmissionRecipientsArtifact">;
export type RecipientAccount = ApiSchema<"RecipientAccount">;
type Part = ApiSchema<"RecipientShare">["part"];
/** A slot of the split that the second bar can open. */
export type OpenSlot = "miners" | "validators";

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const LABEL: Record<Part, string> = {
  owner: "Subnet owner's cut",
  validators: "Validators and their stakers",
  miners: "Miners",
  burned: "Burned",
  recycled: "Recycled",
  gamma: "Other subnets' gamma",
  owner_validators: "The owner's validator and its stakers",
  other_validators: "Other validators and their stakers",
  validators_not_attributed: "Validator pay not attributed",
  treasury: "Treasury",
  same_owner: "Same owner",
  paid_by_owner: "Received TAO or stake from the owner",
  largest_miners: "Largest other miners",
  other_miners: "Other miners",
  withheld: "Burned or recycled on the owner's UIDs",
  miners_not_attributed: "Miner pay not attributed",
};

/** A part's name, a treasury under the word its own source uses. */
export function partLabel(part: Part, data: EmissionRecipients): string {
  if (part === "treasury") return capital(data.treasury_label ?? LABEL.treasury);
  const validators = data.accounts.filter((row) => row.part === "owner_validators");
  if (part === "owner_validators" && validators.flatMap((row) => row.hotkeys).length > 1)
    return "The owner's validators and their stakers";
  return LABEL[part];
}

/** The few words a wide segment carries beside the bar. */
const SHORT: Record<Part, string> = {
  owner: "Owner",
  validators: "Validators",
  miners: "Miners",
  burned: "Burned",
  recycled: "Recycled",
  gamma: "Gamma",
  owner_validators: "Owner's validator",
  other_validators: "Other validators",
  validators_not_attributed: "Not attributed",
  treasury: "Treasury",
  same_owner: "Same owner",
  paid_by_owner: "Received from the owner",
  largest_miners: "Miner",
  other_miners: "Other miners",
  withheld: "Burned or recycled",
  miners_not_attributed: "Not attributed",
};

/**
 * One swatch a part, from the site's own ramp. The slots are chosen, not
 * taken in order: every two parts that can touch in a bar or a day's column
 * stay apart in light and dark, for normal vision and for red-green colour
 * blindness, and no two rows of the table that mean different things share a
 * mark. Miners is the text's ink: it is a total that the second bar opens, and
 * nobody is paid as it. The parts of validator pay are a deep and a faint step
 * of the validators' hue, and the miners nothing names a faint one of the
 * largest miners'. Recycled is a faint step of burned, because both leave
 * circulation.
 */
const hue = (slot: number) => `var(--chart-${slot})`;
const faint = (color: string) => `color-mix(in srgb, ${color} 55%, var(--canvas))`;
const deep = (color: string) => `color-mix(in srgb, ${color} 50%, var(--ink-strong))`;
const NOT_ATTRIBUTED = "var(--chart-residual)";
export const SWATCH: Record<Part, string> = {
  owner: hue(7),
  validators: hue(3),
  miners: "var(--ink-strong)",
  burned: hue(11),
  recycled: faint(hue(11)),
  gamma: hue(8),
  owner_validators: deep(hue(3)),
  other_validators: faint(hue(3)),
  validators_not_attributed: NOT_ATTRIBUTED,
  treasury: hue(10),
  largest_miners: hue(5),
  other_miners: faint(hue(5)),
  same_owner: hue(9),
  paid_by_owner: hue(2),
  withheld: hue(11),
  miners_not_attributed: NOT_ATTRIBUTED,
};

/** One row of the table, and one segment of a bar. */
export interface RecipientRow {
  key: string;
  part: Part;
  label: string;
  /** The label beside the bar, where the segment is wide enough for one. */
  short: string;
  /** One of the largest miners, named on its own row. */
  account: RecipientAccount | null;
  /** The slot this row divides, or null for a slot. */
  of: OpenSlot | null;
  share: number;
  alphaDay: number | null;
  taoDay: number | null;
  usdDay: number | null;
  /** The newest day's share less the oldest day's; null for a named miner. */
  change: number | null;
  swatch: string;
}

const dayShare = (point: EmissionRecipients["points"][number], part: Part) =>
  point.parts.find((row) => row.part === part)?.share ?? 0;

/**
 * Every part that was paid, each under the slot it divides, in one order
 * whatever the numbers are. A published treasury keeps its row at zero: that
 * nothing reaches it now is the fact.
 */
export function recipientRows(data: EmissionRecipients): RecipientRow[] {
  const price = data.price?.alpha_price_tao ?? null;
  const usd = data.price?.tao_usd ?? null;
  const newest = data.points[0];
  const oldest = data.points.at(-1);
  const row = (
    part: Part,
    of: OpenSlot | null,
    share: number,
    alphaDay: number | null,
    account: RecipientAccount | null = null,
  ): RecipientRow => {
    const taoDay = alphaDay === null || price === null ? null : alphaDay * price;
    return {
      key: account ? `${part}:${account.coldkey}` : part,
      part,
      label: account
        ? `Miner ${account.coldkey.slice(0, 6)}…${account.coldkey.slice(-6)}`
        : partLabel(part, data),
      short: part === "treasury" ? partLabel(part, data) : SHORT[part],
      account,
      of,
      share,
      alphaDay,
      taoDay,
      usdDay: taoDay === null || usd === null ? null : taoDay * usd,
      change:
        account || part === "other_miners" || !newest || !oldest || newest === oldest
          ? null
          : dayShare(newest, part) - dayShare(oldest, part),
      swatch: SWATCH[part],
    };
  };
  const children = (slot: string) =>
    data.parts
      .filter((entry) => entry.of === slot)
      .flatMap((entry) => {
        if (entry.part === "largest_miners")
          return data.accounts
            .filter((account) => account.part === "largest_miners")
            .map((account) =>
              row("largest_miners", "miners", account.share, account.alpha_day, account),
            );
        const kept = entry.share > 0 || (entry.part === "treasury" && data.treasury_label !== null);
        return kept ? [row(entry.part, entry.of as OpenSlot, entry.share, entry.alpha_day)] : [];
      });
  return data.parts
    .filter((entry) => entry.of === null)
    .flatMap((entry) => {
      const inside = children(entry.part);
      // A miner slot of zero is the finding, so it is never left out.
      return entry.share > 0 || entry.part === "miners"
        ? [row(entry.part, null, entry.share, entry.alpha_day), ...inside]
        : [];
    });
}

/** Whole numbers that sum to 100, by largest remainder. */
export function per100(shares: readonly number[]): number[] {
  const exact = shares.map((share) => share * 100);
  const whole = exact.map(Math.floor);
  const missing =
    Math.round(exact.reduce((sum, value) => sum + value, 0)) -
    whole.reduce((sum, value) => sum + value, 0);
  const order = exact
    .map((value, index) => ({ index, rest: value - Math.floor(value) }))
    .sort((a, b) => b.rest - a.rest || a.index - b.index);
  for (const { index } of order.slice(0, Math.max(0, missing))) whole[index]! += 1;
  return whole;
}

const list = (items: readonly string[]) =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/**
 * The picture in one sentence: "Of every 100 alpha this subnet emits, 41 go to
 * validators and their stakers, 37 to its treasury, 18 to the owner and 4 to
 * other miners." Null when nothing was read.
 */
export function recipientSentence(data: EmissionRecipients): string | null {
  if (data.parts.length === 0) return null;
  const share = (...parts: Part[]) =>
    data.parts.filter((row) => parts.includes(row.part)).reduce((sum, row) => sum + row.share, 0);
  const named = share("treasury", "same_owner", "paid_by_owner") > 0;
  const kinds = [
    { share: share("owner"), to: "to the owner" },
    { share: share("other_validators", "owner_validators"), to: "to validators and their stakers" },
    { share: share("treasury"), to: `to its ${data.treasury_label ?? "treasury"}` },
    { share: share("same_owner"), to: "to miners a coldkey swap links to the owner" },
    { share: share("paid_by_owner"), to: "to miners that received TAO or stake from the owner" },
    { share: share("largest_miners", "other_miners"), to: named ? "to other miners" : "to miners" },
    { share: share("gamma"), to: "to other subnets' gamma" },
    { share: share("burned", "recycled", "withheld"), are: "burned or recycled" },
    {
      share: share("miners_not_attributed", "validators_not_attributed"),
      are: "not attributed to any account",
    },
  ];
  const counts = per100(kinds.map((kind) => kind.share));
  let verb: string | null = null;
  const phrases = kinds
    .map((kind, index) => ({ ...kind, count: counts[index]! }))
    .filter((kind) => kind.count > 0)
    .sort((a, b) => b.count - a.count)
    .map((kind) => {
      const next = kind.to ? "go" : "are";
      // "41 go to validators, 37 to its treasury": the verb once, until it changes.
      const said = verb === next ? "" : `${kind.count === 1 ? (kind.to ? "goes" : "is") : next} `;
      verb = next;
      return `${kind.count} ${said}${kind.to ?? kind.are}`;
    });
  return `Of every 100 alpha this subnet emits, ${list(phrases)}.`;
}

/** The daily parts the columns stack, in the order their colours stay apart in.
 * Validator pay is one series, and a day has no largest miners. */
const SERIES: { key: Part | "Other"; parts: Part[]; label?: string }[] = [
  { key: "owner", parts: ["owner"] },
  { key: "treasury", parts: ["treasury"] },
  { key: "validators", parts: ["owner_validators", "other_validators"] },
  { key: "same_owner", parts: ["same_owner"] },
  { key: "largest_miners", parts: ["other_miners"], label: "Other miners, the largest included" },
  { key: "paid_by_owner", parts: ["paid_by_owner"] },
  {
    key: "burned",
    parts: ["burned", "withheld"],
    label: "Burned, or withheld on the owner's UIDs",
  },
  { key: "recycled", parts: ["recycled"] },
  { key: "gamma", parts: ["gamma"] },
  {
    key: "Other",
    parts: ["validators_not_attributed", "miners_not_attributed"],
    label: "Not attributed",
  },
];
/** The series that take a colour of their own. */
export const SERIES_KEYS: string[] = SERIES.map(({ key }) => key).filter((key) => key !== "Other");

interface RecipientColumn {
  key: string;
  label: string;
  axisLabel: string;
  total: number;
  segments: { key: string; label: string; value: number }[];
}

/** One column a day, oldest first, in alpha; in percent when a day's rate is
 * not recorded, so days are never compared in two units. */
export function recipientColumns(data: EmissionRecipients): {
  unit: "alpha" | "percent";
  columns: RecipientColumn[];
} {
  const inAlpha = data.points.every((point) => point.alpha_day !== null);
  const columns = [...data.points].reverse().map((point) => {
    const whole = inAlpha ? point.alpha_day! : 100;
    const segments = SERIES.map(({ key, parts, label }) => ({
      key,
      label: label ?? partLabel(key as Part, data),
      value: parts.reduce((sum, part) => sum + dayShare(point, part), 0) * whole,
    })).filter((segment) => segment.value > 0);
    return {
      key: point.day,
      label: point.day,
      axisLabel: point.day.slice(5),
      total: segments.reduce((sum, segment) => sum + segment.value, 0),
      segments,
    };
  });
  return { unit: inAlpha ? "alpha" : "percent", columns };
}

/** Where the open slot's segment lies in the first bar, as percentages. */
export function slotSpan(rows: readonly RecipientRow[], slot: OpenSlot) {
  const slots = rows.filter((row) => row.of === null);
  const index = slots.findIndex((row) => row.part === slot);
  const from = slots.slice(0, Math.max(0, index)).reduce((sum, row) => sum + row.share, 0) * 100;
  return { from, to: from + (index < 0 ? 0 : slots[index]!.share * 100) };
}

/** Which slot the second bar opens on: miners, unless the split pays them
 * nothing. */
export function openingSlot(data: EmissionRecipients): OpenSlot {
  const miners = data.parts.find((row) => row.part === "miners");
  return miners && miners.share > 0 ? "miners" : "validators";
}

/** How many accounts the miner slot paid. A UID can hold incentive while the
 * split pays miners nothing, so this counts pay and says nothing of incentive. */
export function minersPaidNote({ miners_paid }: Pick<EmissionRecipients, "miners_paid">): string {
  const paid =
    miners_paid === null
      ? "How many accounts were paid in this period is not known."
      : miners_paid === 0
        ? "No account was paid in this period."
        : `${formatNumber(miners_paid)} ${miners_paid === 1 ? "account was" : "accounts were"} paid in this period.`;
  return `${paid} Incentive on the owner's own UIDs is burned or recycled, so it is not counted.`;
}

/** Whose word "treasury" is: the source's only where the record holds it. */
export function treasuryNameNote(sourceLabel: string | null | undefined): string {
  return sourceLabel
    ? `The source calls this recipient “${sourceLabel}”.`
    : "The record holds no name from the source for this recipient. “Treasury” is this site's word.";
}

/** The prices behind the TAO and USD columns. The time belongs to the pool's
 * price alone: the USD price is another reading, and the answer has no time
 * for it. */
export function priceNote(price: NonNullable<EmissionRecipients["price"]>): string {
  const alpha = `An alpha is valued at ${formatTaoPerAlpha(price.alpha_price_tao)}, its pool's price at ${formatAbsoluteTime(price.observed_at)}.`;
  return price.tao_usd === null
    ? `${alpha} No current USD price is held.`
    : `${alpha} A TAO is valued at ${formatUsd(price.tao_usd)}, the newest USD price held when this was read.`;
}
