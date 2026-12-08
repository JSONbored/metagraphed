import { useRef, type CSSProperties, type ReactNode } from "react";
import { classNames } from "@/lib/format";
import { Skeleton } from "../skeleton";
import { useActiveEntity, useEntityMark } from "../interaction/active-entity";
import { ChartTooltip } from "../interaction/chart-tooltip";
import { markAriaLabel } from "./chart-aria";
import { csvTable } from "./chart-export";
import { ChartMenu } from "./chart-menu";
import { changeWeight } from "./treemap-geometry";

/**
 * The signed-change matrix (E6): one row per item, one column per window,
 * each cell's colour its change, rising in `--good` and falling in `--bad`,
 * deeper the larger the move up to its column's `saturateAt` (a 1h move and a
 * 30d move are not on one scale). A cell with no value is drawn neutral and
 * reads "—", never as "unchanged".
 *
 * Every cell is an entity mark, so hovering or arrowing across the grid shows
 * the item, the window and the figure; a row with an `href` links its label.
 * A visually hidden table carries the same numbers.
 */
export interface HeatmapColumn {
  key: string;
  label: string;
  /** The change at which this column's cells reach full colour. */
  saturateAt: number;
}

export interface HeatmapRow {
  key: string;
  label: string;
  href?: string;
  avatar?: ReactNode;
  /** One value per column, in column order; null where the source has none. */
  cells: ReadonlyArray<number | null | undefined>;
}

export interface HeatmapProps {
  columns: readonly HeatmapColumn[];
  rows: readonly HeatmapRow[];
  formatCell?: (value: number) => string;
  /** Header for the row labels, for the table and the CSV. */
  rowLabel: string;
  ariaLabel: string;
  source?: string;
  menu?: boolean;
  loading?: boolean;
  loadingRows?: number;
  className?: string;
}

const defaultCell = (value: number) =>
  `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value).toFixed(1)}%`;

const known = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value);

export function Heatmap({
  columns,
  rows,
  formatCell = defaultCell,
  rowLabel,
  ariaLabel,
  source = "heatmap",
  menu = true,
  loading = false,
  loadingRows = 8,
  className,
}: HeatmapProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const { active } = useActiveEntity();
  const style = { "--mg-heat-cols": columns.length } as CSSProperties;

  if (loading) {
    return (
      <div
        className={classNames("mg-heat", className)}
        data-mg-heat=""
        data-loading="true"
        style={style}
      >
        <div
          className="mg-heat-grid"
          role="group"
          aria-label={ariaLabel}
          aria-busy="true"
        >
          <span className="sr-only">Loading {ariaLabel}</span>
          {Array.from({ length: loadingRows }, (_, i) => (
            <Skeleton key={i} className="mg-heat-skeleton h-7 w-full" />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      className={classNames("mg-heat", className)}
      data-mg-heat=""
      style={style}
    >
      <div className="mg-heat-head" aria-hidden="true">
        <span />
        {columns.map((column) => (
          <span key={column.key}>{column.label}</span>
        ))}
      </div>
      <div
        className="mg-heat-grid"
        role="group"
        aria-label={ariaLabel}
        data-marks
      >
        <ChartTooltip top="mark" />
        {rows.map((row) => (
          <div key={row.key} className="mg-heat-row">
            <span className="mg-heat-label">
              {row.avatar ? (
                <span className="mg-heat-avatar">{row.avatar}</span>
              ) : null}
              {row.href ? (
                <a href={row.href}>{row.label}</a>
              ) : (
                <span>{row.label}</span>
              )}
            </span>
            {columns.map((column, i) => (
              <Cell
                key={column.key}
                entityKey={`${row.key}:${column.key}`}
                rowLabel={row.label}
                columnLabel={column.label}
                value={row.cells[i]}
                saturateAt={column.saturateAt}
                formatCell={formatCell}
                source={source}
                active={active?.key === `${row.key}:${column.key}`}
              />
            ))}
          </div>
        ))}
      </div>
      {menu ? (
        <div className="mg-chart-foot">
          <ChartMenu
            label={ariaLabel}
            target={rootRef}
            csv={() =>
              csvTable(
                [rowLabel, ...columns.map((c) => c.label)],
                rows.map((row) => [
                  row.label,
                  ...columns.map((_, i) => {
                    const value = row.cells[i];
                    return known(value) ? value : null;
                  }),
                ]),
              )
            }
          />
        </div>
      ) : null}
      <div className="mg-sr-table">
        <table>
          <caption>{ariaLabel}</caption>
          <thead>
            <tr>
              <th scope="col">{rowLabel}</th>
              {columns.map((column) => (
                <th key={column.key} scope="col">
                  {column.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key}>
                <th scope="row">{row.label}</th>
                {columns.map((column, i) => {
                  const value = row.cells[i];
                  return (
                    <td key={column.key}>
                      {known(value) ? formatCell(value) : "—"}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Cell({
  entityKey,
  rowLabel,
  columnLabel,
  value,
  saturateAt,
  formatCell,
  source,
  active,
}: {
  entityKey: string;
  rowLabel: string;
  columnLabel: string;
  value: number | null | undefined;
  saturateAt: number;
  formatCell: (value: number) => string;
  source: string;
  active: boolean;
}) {
  const text = known(value) ? formatCell(value) : "—";
  const weight = changeWeight(value, saturateAt);
  const tone =
    weight === null
      ? "unknown"
      : value! > 0
        ? "up"
        : value! < 0
          ? "down"
          : "flat";
  const mark = useEntityMark(entityKey, {
    source,
    label: markAriaLabel(`${rowLabel}, ${columnLabel}`, text),
    data: { title: rowLabel, total: `${columnLabel} ${text}` },
  });
  return (
    <button
      type="button"
      {...mark}
      className="mg-heat-cell"
      data-tone={tone}
      data-active={active ? "true" : undefined}
      style={
        {
          "--mg-heat-weight": `${Math.round((weight ?? 0) * 45)}%`,
        } as CSSProperties
      }
    >
      {text}
    </button>
  );
}

/** A deterministic specimen for /design/primitives and the e2e project. */
export function heatmapSpecimen(): {
  columns: HeatmapColumn[];
  rows: HeatmapRow[];
} {
  const columns: HeatmapColumn[] = [
    { key: "1h", label: "1h", saturateAt: 3 },
    { key: "1d", label: "1d", saturateAt: 10 },
    { key: "7d", label: "7d", saturateAt: 25 },
    { key: "1m", label: "1m", saturateAt: 50 },
  ];
  const names = [
    "Apex",
    "Targon",
    "Chutes",
    "Affine",
    "Score",
    "Nineteen",
    "Bitmind",
    "Gradients",
  ];
  const rows = names.map((label, r) => ({
    key: label.toLowerCase(),
    label,
    cells: columns.map((column, c) =>
      r === 5 && c === 3
        ? null
        : Math.round(Math.sin(r * 2.1 + c * 1.3) * column.saturateAt * 12) / 10,
    ),
  }));
  return { columns, rows };
}
