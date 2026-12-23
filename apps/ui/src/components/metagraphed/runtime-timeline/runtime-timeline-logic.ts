import type {
  NextUpgrade,
  RuntimeChangeCounts,
  RuntimeUpgrade,
  RuntimeVersion,
} from "@/lib/metagraphed/queries/runtime";
import { formatNumber } from "@/lib/metagraphed/format";

const DAY_MS = 86_400_000;
/** Three marks columns a month: days 1 to 10, 11 to 20, and the rest. */
export const COLUMNS_PER_YEAR = 36;

export interface TimelineYear {
  year: number;
  /** COLUMNS_PER_YEAR columns, each oldest first. */
  columns: RuntimeUpgrade[][];
}

export const runtimeHref = (spec: number) => `/chain/runtime/${spec}`;

/**
 * Every upgrade on a calendar: one row a year, one column a third of a month.
 *
 * Upgrades cluster from several in one day to none in ten weeks, so a mark at
 * its exact instant would sit under its neighbours, worst on a phone where a
 * day is one pixel. A column stacks what it holds instead. Genesis carries no
 * timestamp and is placed by the upgrade that followed it, hours later.
 */
export function timelineYears(upgrades: readonly RuntimeUpgrade[]): TimelineYear[] {
  const years = new Map<number, RuntimeUpgrade[][]>();
  for (const upgrade of upgrades) {
    const time = Date.parse(upgrade.at ?? upgrade.endedAt ?? "");
    if (!Number.isFinite(time)) continue;
    const date = new Date(time);
    const year = date.getUTCFullYear();
    const third = Math.min(2, Math.floor((date.getUTCDate() - 1) / 10));
    let columns = years.get(year);
    if (!columns) {
      columns = Array.from({ length: COLUMNS_PER_YEAR }, () => []);
      years.set(year, columns);
    }
    columns[date.getUTCMonth() * 3 + third]!.push(upgrade);
  }
  const known = [...years.keys()];
  if (known.length === 0) return [];
  const first = Math.min(...known);
  // A year with no upgrade is still a year on the axis.
  return Array.from({ length: Math.max(...known) - first + 1 }, (_, index) => ({
    year: first + index,
    columns:
      years.get(first + index) ??
      Array.from({ length: COLUMNS_PER_YEAR }, (): RuntimeUpgrade[] => []),
  }));
}

/** Does an upgrade match the search: its spec number, its release tag, a
 * pallet it changed, or its headline? A number matches spec versions from
 * their first digit, so "60" finds 600 to 609 and not 160. */
export function matchesUpgrade(upgrade: RuntimeUpgrade, query: string): boolean {
  const needle = query
    .trim()
    .toLowerCase()
    .replace(/^spec\s*/, "");
  if (!needle) return true;
  if (/^\d+$/.test(needle)) return String(upgrade.spec).startsWith(needle);
  return [upgrade.releaseTag, upgrade.headline, ...(upgrade.pallets ?? [])].some((text) =>
    text?.toLowerCase().includes(needle),
  );
}

/** The version the arrow keys move to, or null where there is none. */
export function neighbour(
  specs: readonly number[],
  from: number | null,
  key: string,
): number | null {
  if (specs.length === 0) return null;
  if (key === "Home") return specs[0]!;
  if (key === "End") return specs.at(-1)!;
  const step = key === "ArrowRight" ? 1 : key === "ArrowLeft" ? -1 : 0;
  if (step === 0) return null;
  const at = from === null ? -1 : specs.indexOf(from);
  return specs[at === -1 ? specs.length - 1 : at + step] ?? null;
}

/** The UTC day an upgrade went live, as "22 Dec 2026". Only genesis has no
 * timestamp. Read from the date's own UTC text, which no locale changes. */
export function upgradeDate(at: string | null): string {
  const time = Date.parse(at ?? "");
  if (!Number.isFinite(time)) return "Genesis";
  return new Date(time).toUTCString().slice(5, 16).replace(/^0/, "");
}

/** How long a version ran: whole days, or hours and minutes under one. */
export function activeFor(from: string | null, until: string | null): string | null {
  const span = Date.parse(until ?? "") - Date.parse(from ?? "");
  if (!Number.isFinite(span) || span < 0) return null;
  const unit = (count: number, name: string) =>
    `${formatNumber(count)} ${name}${count === 1 ? "" : "s"}`;
  if (span >= DAY_MS) return unit(Math.floor(span / DAY_MS), "day");
  if (span >= 3_600_000) return unit(Math.floor(span / 3_600_000), "hour");
  return unit(Math.max(1, Math.round(span / 60_000)), "minute");
}

/** "3 added, 1 changed", "No differences", or null while nothing is known. */
export function countsLabel(counts: RuntimeChangeCounts | null): string | null {
  if (!counts) return null;
  const parts = (["added", "changed", "removed"] as const)
    .filter((key) => counts[key] > 0)
    .map((key) => `${formatNumber(counts[key])} ${key}`);
  return parts.length > 0 ? parts.join(", ") : "No differences";
}

/** What a mark says to a screen reader and on hover. */
export function markLabel(upgrade: RuntimeUpgrade): string {
  return [
    `Spec ${upgrade.spec}`,
    upgradeDate(upgrade.at),
    upgrade.comparisonStatus === "first"
      ? "the first runtime"
      : (countsLabel(upgrade.counts) ?? "not yet compared"),
  ].join(", ");
}

/** What stands in for notes when a version has none. */
export function notesGap(version: Pick<RuntimeVersion, "notesStatus" | "commit">): string | null {
  switch (version.notesStatus) {
    case "reviewed":
      return null;
    case "not_described":
      return "The upstream release does not say what changed.";
    case "pending":
      return "Reviewed notes for this version have not been written yet.";
    default:
      return version.commit && !version.commit.onMain
        ? "No public release notes found. One upstream development branch used this number, which does not prove what ran."
        : "No public release notes found.";
  }
}

/** Why a version shows no differences. */
export function comparisonGap(
  version: Pick<RuntimeVersion, "comparisonStatus" | "changes" | "previous">,
): string | null {
  if (version.comparisonStatus === "first")
    return "This was the first runtime, so there is nothing to compare it with.";
  if (version.comparisonStatus === "pending")
    return `Not yet compared with spec ${version.previous ?? "before it"}. The metadata of both versions is needed.`;
  if (version.changes === null) return "The differences could not be read right now.";
  return version.changes.length === 0
    ? `No call, event, error, storage item, constant or pallet differs from spec ${version.previous}. What the code does can still have changed.`
    : null;
}

/** The next upgrade, as far as the readings prove. No date: none is published. */
export function nextUpgradeLabel(next: NextUpgrade): string {
  switch (next.state) {
    case "testnet_soaking":
      return `Spec ${next.testnet} on testnet`;
    case "released_undeployed":
      return `Spec ${next.release?.spec} released`;
    case "none":
      return "None pending";
    default:
      return "Unknown";
  }
}

const AUDIENCES: Record<string, string> = {
  users: "users",
  miners: "miners",
  validators: "validators",
  subnet_owners: "subnet owners",
  integrators: "integrators",
};
export function audienceLabel(audiences: readonly string[]): string | null {
  const known = audiences.flatMap((audience) => AUDIENCES[audience] ?? []);
  if (known.length === 0) return null;
  if (known.length === Object.keys(AUDIENCES).length) return "For everyone";
  const last = known.pop();
  return known.length === 0 ? `For ${last}` : `For ${known.join(", ")} and ${last}`;
}
