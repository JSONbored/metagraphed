import { useMemo, useRef, type CSSProperties, type ReactNode } from "react";
import { classNames } from "@/lib/format";
import { Skeleton } from "../skeleton";
import { useActiveEntity, useEntityMark } from "../interaction/active-entity";
import { ChartTooltip } from "../interaction/chart-tooltip";
import { markAriaLabel } from "./chart-aria";
import { csvTable } from "./chart-export";
import { ChartMenu } from "./chart-menu";
import { changeWeight, squarify } from "./treemap-geometry";

/**
 * The size-and-change map (E6): one tile per item, its area the item's share
 * of the whole and its colour its change over a window, rising in `--good`
 * and falling in `--bad`, deeper the larger the move up to `saturateAt`. An
 * item whose change is unknown is drawn neutral, never as "unchanged".
 *
 * The layout is squarified for the box the chart is drawn in, so the tiles
 * stay near-square and comparable. Each tile shows its label, value and
 * change while it has room for them (a container query, not a measurement),
 * and every tile is an entity mark: hover or arrow to it for the tooltip, and
 * a tile with an `href` is a link. A visually hidden table carries the same
 * numbers.
 */
export interface TreemapItem {
  key: string;
  label: string;
  value: number;
  /** The signed change the colour encodes, in the caller's unit; null when unknown. */
  change?: number | null;
  href?: string;
  /** Leading glyph inside the tile, such as a subnet's icon. */
  avatar?: ReactNode;
}

export interface TreemapProps {
  items: readonly TreemapItem[];
  formatValue: (value: number) => string;
  formatChange?: (change: number) => string;
  /** The change at which the colour reaches full depth (default 10). */
  saturateAt?: number;
  /** What the value counts, for the table and the CSV header. */
  valueLabel: string;
  /** What the change is, for the table and the CSV header: "1d change". */
  changeLabel?: string;
  /** Group name, the table's caption and the downloads' name. */
  ariaLabel: string;
  source?: string;
  /** The box's aspect for the layout; the CSS height follows it. Default 16:9. */
  aspect?: number;
  menu?: boolean;
  loading?: boolean;
  className?: string;
}

const defaultChange = (change: number) =>
  `${change > 0 ? "+" : change < 0 ? "−" : ""}${Math.abs(change).toFixed(1)}%`;

export function Treemap({
  items,
  formatValue,
  formatChange = defaultChange,
  saturateAt = 10,
  valueLabel,
  changeLabel = "change",
  ariaLabel,
  source = "treemap",
  aspect = 16 / 9,
  menu = true,
  loading = false,
  className,
}: TreemapProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const tiles = useMemo(() => squarify(items, aspect, 1), [items, aspect]);
  const byKey = useMemo(
    () => new Map(items.map((item) => [item.key, item])),
    [items],
  );
  const total = useMemo(
    () =>
      items.reduce(
        (sum, item) =>
          Number.isFinite(item.value) && item.value > 0
            ? sum + item.value
            : sum,
        0,
      ),
    [items],
  );
  const { active } = useActiveEntity();
  const style = { "--mg-tree-aspect": String(aspect) } as CSSProperties;

  if (loading) {
    return (
      <div
        className={classNames("mg-tree", className)}
        data-mg-tree=""
        data-loading="true"
        style={style}
      >
        <div
          className="mg-tree-plot"
          role="group"
          aria-label={ariaLabel}
          aria-busy="true"
        >
          <span className="sr-only">Loading {ariaLabel}</span>
          <Skeleton className="h-full w-full" />
        </div>
      </div>
    );
  }

  const ordered = tiles
    .map((tile) => ({ tile, item: byKey.get(tile.key)! }))
    .filter(({ item }) => Boolean(item));
  const share = (value: number) =>
    total > 0 ? `${((value / total) * 100).toFixed(1)}%` : "";

  return (
    <div
      ref={rootRef}
      className={classNames("mg-tree", className)}
      data-mg-tree=""
      style={style}
    >
      <div
        className="mg-tree-plot"
        role="group"
        aria-label={ariaLabel}
        data-marks
      >
        <ChartTooltip top="mark" />
        {ordered.map(({ tile, item }) => (
          <Tile
            key={item.key}
            item={item}
            active={active?.key === item.key}
            source={source}
            value={formatValue(item.value)}
            share={share(item.value)}
            change={
              item.change == null || !Number.isFinite(item.change)
                ? null
                : formatChange(item.change)
            }
            changeLabel={changeLabel}
            weight={changeWeight(item.change, saturateAt)}
            rising={(item.change ?? 0) > 0}
            falling={(item.change ?? 0) < 0}
            style={
              {
                left: `${tile.x * 100}%`,
                top: `${tile.y * 100}%`,
                width: `${tile.w * 100}%`,
                height: `${tile.h * 100}%`,
              } as CSSProperties
            }
          />
        ))}
      </div>
      {menu ? (
        <div className="mg-chart-foot">
          <ChartMenu
            label={ariaLabel}
            target={rootRef}
            csv={() =>
              csvTable(
                ["key", "label", valueLabel, "share", changeLabel],
                ordered.map(({ item }) => [
                  item.key,
                  item.label,
                  item.value,
                  total > 0 ? item.value / total : null,
                  item.change ?? null,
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
              <th scope="col">Name</th>
              <th scope="col">{valueLabel}</th>
              <th scope="col">Share</th>
              <th scope="col">{changeLabel}</th>
            </tr>
          </thead>
          <tbody>
            {ordered.map(({ item }) => (
              <tr key={item.key}>
                <th scope="row">{item.label}</th>
                <td>{formatValue(item.value)}</td>
                <td>{share(item.value)}</td>
                <td>
                  {item.change == null || !Number.isFinite(item.change)
                    ? "—"
                    : formatChange(item.change)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Tile({
  item,
  active,
  source,
  value,
  share,
  change,
  changeLabel,
  weight,
  rising,
  falling,
  style,
}: {
  item: TreemapItem;
  active: boolean;
  source: string;
  value: string;
  share: string;
  change: string | null;
  changeLabel: string;
  weight: number | null;
  rising: boolean;
  falling: boolean;
  style: CSSProperties;
}) {
  const summary = [value, share, change ? `${change} ${changeLabel}` : null]
    .filter(Boolean)
    .join(" · ");
  const mark = useEntityMark(item.key, {
    source,
    label: markAriaLabel(item.label, summary),
    data: {
      title: item.label,
      total: value,
      rows: [
        { key: `${item.key}:share`, label: "Share", value: share },
        {
          key: `${item.key}:change`,
          label: changeLabel,
          value: change ?? "—",
        },
      ],
    },
  });
  const tone =
    weight === null ? "unknown" : rising ? "up" : falling ? "down" : "flat";
  const body = (
    <span className="mg-tree-body">
      <span className="mg-tree-name">
        {item.avatar ? (
          <span className="mg-tree-avatar">{item.avatar}</span>
        ) : null}
        <span>{item.label}</span>
      </span>
      <span className="mg-tree-meta">
        <span>{value}</span>
        {change ? <span>{change}</span> : null}
      </span>
    </span>
  );
  const props = {
    className: "mg-tree-tile",
    "data-tone": tone,
    "data-active": active ? "true" : undefined,
    style: {
      ...style,
      // Capped well short of the full colour so the tile's text keeps its
      // contrast at the deepest move, in both themes.
      "--mg-tree-weight": `${Math.round((weight ?? 0) * 45)}%`,
    } as CSSProperties,
  };
  if (item.href) {
    const { role: _role, ...linkMark } = mark;
    void _role;
    return (
      <a {...linkMark} {...props} href={item.href}>
        {body}
      </a>
    );
  }
  return (
    <button type="button" {...mark} {...props}>
      {body}
    </button>
  );
}

/** A deterministic specimen for /design/primitives and the e2e project. */
export function treemapSpecimen(): TreemapItem[] {
  const names = [
    "Apex",
    "Targon",
    "Chutes",
    "Affine",
    "Score",
    "Nineteen",
    "Bitmind",
    "Gradients",
    "Macrocosmos",
    "Omron",
    "Vidaio",
    "Dippy",
    "Templar",
    "Ridges",
    "Zeus",
    "Hone",
  ];
  return names.map((label, i) => ({
    key: label.toLowerCase(),
    label,
    value: Math.round(4000 / (i + 1.4)),
    change: i === 7 ? null : Math.round(Math.sin(i * 1.7) * 140) / 10,
  }));
}
