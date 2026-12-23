import { Link } from "@tanstack/react-router";
import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { classNames } from "@jsonbored/ui-kit";
import type { RuntimeUpgrade } from "@/lib/metagraphed/queries/runtime";
import { formatNumber } from "@/lib/metagraphed/format";
import { markLabel, neighbour, timelineYears } from "./runtime-timeline-logic";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Every runtime upgrade from genesis to now, one row a year.
 *
 * Each mark is a link to its version, so the chart works without JavaScript
 * and a mark can be opened in a new tab. The marks are one tab stop: the arrow
 * keys walk the versions in order, Home and End jump to the first and newest,
 * and Enter opens the one in focus. The table under the chart lists the same
 * versions with full-size targets.
 */
export function RuntimeTimelineChart({
  upgrades,
  matches,
  selected,
}: {
  upgrades: readonly RuntimeUpgrade[];
  matches: ReadonlySet<number>;
  selected: number | null;
}) {
  const years = useMemo(() => timelineYears(upgrades), [upgrades]);
  const specs = useMemo(
    () => upgrades.flatMap(({ spec }) => (matches.has(spec) ? [spec] : [])),
    [upgrades, matches],
  );
  const chart = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState<number | null>(null);
  const stop = [focused, selected, specs.at(-1) ?? null].find(
    (spec) => spec !== null && matches.has(spec),
  );

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const next = neighbour(specs, focused ?? stop ?? null, event.key);
    if (next === null) return;
    event.preventDefault();
    setFocused(next);
    chart.current?.querySelector<HTMLElement>(`[data-spec="${next}"]`)?.focus();
  };

  return (
    <div
      ref={chart}
      role="group"
      aria-label={`Runtime upgrades by date, ${formatNumber(specs.length)} shown. Use the arrow keys to move between versions.`}
      className="grid min-w-0 gap-1"
      onKeyDown={onKeyDown}
    >
      {years.map(({ year, columns }) => (
        <div key={year} className="grid min-w-0 grid-cols-[2.5rem_minmax(0,1fr)] items-end gap-2">
          <span className="pb-1 text-11 text-ink-muted">{year}</span>
          <div className="grid min-h-9 min-w-0 grid-cols-[repeat(36,minmax(0,1fr))] border-b border-rule">
            {columns.map((column, index) => (
              <div
                key={index}
                className={classNames(
                  "flex min-w-0 flex-col-reverse items-center gap-px pb-px sm:flex-row sm:flex-wrap-reverse sm:content-start sm:items-start sm:gap-0.5 sm:pb-0.5",
                  index % 3 === 0 && index > 0 && "border-l border-rule",
                )}
              >
                {column.map((upgrade) => {
                  const { spec } = upgrade;
                  const isSelected = spec === selected;
                  const matched = matches.has(spec);
                  return (
                    <Link
                      key={spec}
                      to="/chain/runtime/$spec"
                      params={{ spec: String(spec) }}
                      resetScroll={false}
                      preload="intent"
                      data-spec={spec}
                      title={markLabel(upgrade)}
                      aria-label={markLabel(upgrade)}
                      aria-current={isSelected ? "true" : undefined}
                      aria-hidden={matched ? undefined : true}
                      tabIndex={spec === stop ? 0 : -1}
                      onFocus={() => setFocused(spec)}
                      className={classNames(
                        "mg-focus-ring block h-2 w-full max-w-2 sm:size-2.5 sm:max-w-none",
                        isSelected
                          ? "bg-accent outline-2 outline-offset-1 outline-ink-strong"
                          : matched
                            ? "bg-ink-muted hover:bg-ink-strong"
                            : "pointer-events-none bg-border",
                      )}
                    />
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      ))}
      <div className="grid min-w-0 grid-cols-[2.5rem_minmax(0,1fr)] gap-2" aria-hidden="true">
        <span />
        <div className="grid min-w-0 grid-cols-12 text-10 text-ink-muted sm:text-11">
          {MONTHS.map((month) => (
            <span key={month} className="overflow-hidden">
              <span className="sm:hidden">{month.slice(0, 1)}</span>
              <span className="hidden sm:inline">{month}</span>
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}
