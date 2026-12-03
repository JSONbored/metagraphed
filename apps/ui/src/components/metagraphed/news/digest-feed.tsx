import { useMemo, useState } from "react";
import { LoadMore } from "@jsonbored/ui-kit";
import { RouterLink } from "@/components/metagraphed/router-link";
import {
  DIGEST_PAGE_SIZE,
  digestMonthLabel,
  digestMonths,
  digestSubjectLabel,
  digestSubjects,
  filterDigests,
  sortDigests,
  type DigestEntry,
  type DigestSubjectFilter,
} from "@/lib/metagraphed/digest-feed";

const selectClass =
  "min-h-9 rounded border border-border bg-card px-2 text-13 text-ink-strong hover:border-ink/30 focus-visible:outline-2 focus-visible:outline-accent";

/**
 * Every published digest week, newest first, narrowed by subject and month
 * and shown a page at a time (#12031). The static lists below it stay for
 * readers without script and for the page's markdown twin.
 */
export function DigestFeed({ digests }: { digests: readonly DigestEntry[] }) {
  const sorted = useMemo(() => sortDigests(digests), [digests]);
  const subjects = useMemo(() => digestSubjects(sorted), [sorted]);
  const months = useMemo(() => digestMonths(sorted), [sorted]);
  const [subject, setSubject] = useState<DigestSubjectFilter>("all");
  const [month, setMonth] = useState("all");
  const [shown, setShown] = useState(DIGEST_PAGE_SIZE);
  const matching = useMemo(() => filterDigests(sorted, subject, month), [sorted, subject, month]);
  const visible = matching.slice(0, shown);

  return (
    <section aria-labelledby="digest-feed-heading" className="not-prose my-6">
      <h2 id="digest-feed-heading" className="text-16 font-medium text-ink-strong mb-2">
        Browse digests
      </h2>
      <div className="flex flex-wrap items-end gap-3 mb-3">
        <label className="flex flex-col gap-1 text-11 text-ink-muted">
          Subject
          <select
            className={selectClass}
            value={String(subject)}
            onChange={(event) => {
              const value = event.target.value;
              setSubject(value === "all" || value === "network" ? value : Number(value));
              setShown(DIGEST_PAGE_SIZE);
            }}
          >
            <option value="all">Every subject</option>
            {subjects.map((value) => (
              <option key={String(value)} value={String(value)}>
                {digestSubjectLabel(value)}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-11 text-ink-muted">
          Week starting in
          <select
            className={selectClass}
            value={month}
            onChange={(event) => {
              setMonth(event.target.value);
              setShown(DIGEST_PAGE_SIZE);
            }}
          >
            <option value="all">Any month</option>
            {months.map((value) => (
              <option key={value} value={value}>
                {digestMonthLabel(value)}
              </option>
            ))}
          </select>
        </label>
        {subject !== "all" || month !== "all" ? (
          <button
            type="button"
            className="min-h-9 rounded border border-border bg-paper px-2.5 text-13 text-ink-muted hover:text-ink-strong"
            onClick={() => {
              setSubject("all");
              setMonth("all");
              setShown(DIGEST_PAGE_SIZE);
            }}
          >
            Reset
          </button>
        ) : null}
      </div>
      <p className="text-11 text-ink-muted mb-2" aria-live="polite">
        {matching.length === 0
          ? "No published digest matches these filters. Quiet weeks get no page."
          : `${matching.length} ${matching.length === 1 ? "digest" : "digests"}`}
      </p>
      {visible.length > 0 ? (
        <ul className="divide-y divide-border border-y border-border">
          {visible.map((entry) => (
            <li key={entry.url} className="flex items-baseline justify-between gap-3 py-2">
              <RouterLink href={entry.url} className="text-13 text-ink-strong hover:text-accent">
                {digestSubjectLabel(entry.subject)}
              </RouterLink>
              <span className="text-11 text-ink-muted tabular-nums whitespace-nowrap">
                {entry.week}
                {entry.start ? ` · from ${entry.start}` : ""}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {matching.length > visible.length ? (
        <LoadMore
          hasMore
          isLoading={false}
          onLoadMore={() => setShown((value) => value + DIGEST_PAGE_SIZE)}
          shown={visible.length}
          total={matching.length}
        />
      ) : null}
    </section>
  );
}
