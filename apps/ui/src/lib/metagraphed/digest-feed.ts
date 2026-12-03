// The weekly-digest feed on /news (#12031): every published week as one
// list, newest first, narrowed by subject and month and revealed a page at a
// time, so the index is useful without walking a 120-subject archive tree.

/** One published digest week. */
export interface DigestEntry {
  url: string;
  /** "network", or the subnet's netuid. */
  subject: "network" | number;
  /** ISO week, e.g. "2026-W46". */
  week: string;
  /** First day of the week the digest covers (YYYY-MM-DD), when known. */
  start: string | null;
}

export const DIGEST_PAGE_SIZE = 20;

/** Every subject, or "network", or a netuid. */
export type DigestSubjectFilter = "all" | "network" | number;

const WEEK_URL = /^\/news\/(network|sn(\d{1,4}))\/(\d{4})-w(\d{2})$/;

/**
 * The digest a page URL names, or null for an archive or index page. The
 * start day comes from the page's `temporalCoverage` ("start/end").
 */
export function digestEntryFromPage(
  url: string,
  temporalCoverage: string | null | undefined,
): DigestEntry | null {
  const match = WEEK_URL.exec(url);
  if (!match) return null;
  const start = /^(\d{4}-\d{2}-\d{2})\//.exec(temporalCoverage ?? "")?.[1] ?? null;
  return {
    url,
    subject: match[2] == null ? "network" : Number(match[2]),
    week: `${match[3]}-W${match[4]}`,
    start,
  };
}

const subjectRank = (subject: DigestEntry["subject"]): number =>
  subject === "network" ? -1 : subject;

/** Newest week first; within a week, the network then subnets by netuid. */
export function sortDigests(entries: readonly DigestEntry[]): DigestEntry[] {
  return [...entries].sort(
    (a, b) => b.week.localeCompare(a.week) || subjectRank(a.subject) - subjectRank(b.subject),
  );
}

/** The subjects present, the network first and then by netuid. */
export function digestSubjects(entries: readonly DigestEntry[]): DigestEntry["subject"][] {
  return [...new Set(entries.map((entry) => entry.subject))].sort(
    (a, b) => subjectRank(a) - subjectRank(b),
  );
}

/** The months (YYYY-MM) a digest week starts in, newest first. */
export function digestMonths(entries: readonly DigestEntry[]): string[] {
  const months = entries.flatMap((entry) => (entry.start ? [entry.start.slice(0, 7)] : []));
  return [...new Set(months)].sort((a, b) => b.localeCompare(a));
}

/** The entries one subject and month (or "all") select, order kept. */
export function filterDigests(
  entries: readonly DigestEntry[],
  subject: DigestSubjectFilter,
  month: string,
): DigestEntry[] {
  return entries.filter(
    (entry) =>
      (subject === "all" || entry.subject === subject) &&
      (month === "all" || entry.start?.slice(0, 7) === month),
  );
}

/** "The network" or "Subnet 19". */
export function digestSubjectLabel(subject: DigestEntry["subject"]): string {
  return subject === "network" ? "The network" : `Subnet ${subject}`;
}

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** "November 2026" for "2026-11"; the value itself if it is not a month. */
export function digestMonthLabel(month: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  const name = match ? MONTH_NAMES[Number(match[2]) - 1] : undefined;
  return match && name ? `${name} ${match[1]}` : month;
}
