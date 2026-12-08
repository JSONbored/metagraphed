import { describe, expect, it } from "vitest";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ActiveEntityProvider } from "../interaction/active-entity";
import { momentumAriaLabel } from "./chart-aria";
import { LineWithWindow, lineSpecimen } from "./line-with-window";
import { Treemap, treemapSpecimen } from "./treemap";
import { Heatmap, heatmapSpecimen } from "./heatmap";
import {
  StackedColumns,
  stackScrollState,
  stackedSpecimen,
} from "./stacked-columns";

// SSR-markup checks in the suite's plain-node environment; hover, keyboard
// and the scroll position are covered by the Playwright interaction project.

const render = (node: ReturnType<typeof h>) =>
  renderToStaticMarkup(h(ActiveEntityProvider, null, node));

describe("StackedColumns", () => {
  const spec = stackedSpecimen();
  const html = render(
    h(StackedColumns, {
      ...spec,
      ariaLabel: "Daily emission by subnet",
      formatValue: (v: number) => `${v}τ`,
    }),
  );

  it("is one column button per period, named by its period and total", () => {
    const buttons = html.match(/class="mg-stack-col"/g) ?? [];
    expect(buttons.length).toBe(spec.columns.length);
    const last = spec.columns[spec.columns.length - 1]!;
    expect(html).toContain(`aria-label="${last.label} · ${last.total}τ total"`);
    expect(html).toContain(
      'role="group" aria-label="Daily emission by subnet"',
    );
  });

  it("gives each series a ramp swatch in order and collapses the rest into Other", () => {
    for (let i = 0; i < spec.seriesOrder.length; i++) {
      expect(html).toContain(`--swatch:var(--chart-${i + 1})`);
    }
    expect(html).toContain('data-entity="Other"');
    expect(html).toContain("--swatch:var(--chart-residual)");
    expect(html).not.toContain("--chart-12");
  });

  it("hides every axis label that is off the weekly cadence at rest", () => {
    const hidden = html.match(/data-label-hidden="true"/g) ?? [];
    expect(hidden.length).toBe(
      spec.columns.length - Math.ceil(spec.columns.length / 7),
    );
    expect(html).toContain('class="mg-stack-axis-total"');
  });

  it("carries the same numbers in a visually hidden table", () => {
    expect(html).toContain(
      '<div class="mg-sr-table"><table><caption>Daily emission by subnet</caption>',
    );
    expect(html).toContain(
      '<th scope="col">Period</th><th scope="col">Total</th>',
    );
    const rows = html.match(/<th scope="row">/g) ?? [];
    expect(rows.length).toBe(spec.columns.length);
  });

  it("heads a histogram's table by its bins, not by a period", () => {
    const bins = render(
      h(StackedColumns, {
        ...spec,
        ariaLabel: "Subnet 64 UIDs by stake weight",
        columnLabel: "Range",
      }),
    );
    expect(bins).toContain(
      '<th scope="col">Range</th><th scope="col">Total</th>',
    );
    expect(bins).not.toContain('<th scope="col">Period</th>');
  });

  it("makes the bars row the marks group, so one tooltip and one Tab stop serve it", () => {
    expect(html).toContain(
      'class="mg-stack-bars" role="group" aria-label="Daily emission by subnet" data-marks',
    );
    // SSR renders the tooltip host empty; it fills in after mount.
    expect(html).not.toContain("mg-chart-tooltip-head");
  });

  it("keeps the temporal plot's geometry while its series is loading", () => {
    const loading = render(
      h(StackedColumns, {
        columns: [],
        seriesOrder: spec.seriesOrder,
        ariaLabel: "Daily emission by subnet",
        loading: true,
        loadingColumns: 7,
      }),
    );
    expect(loading).toContain('data-loading="true"');
    expect(loading).toContain(
      'class="mg-stack-bars" role="group" aria-label="Daily emission by subnet" aria-busy="true"',
    );
    expect((loading.match(/mg-stack-col--skeleton/g) ?? []).length).toBe(7);
    expect(loading).not.toContain("mg-sr-table");
  });

  it("reports an explicit horizontal-scroll boundary state instead of fading data", () => {
    expect(
      stackScrollState({ clientWidth: 240, scrollWidth: 600, scrollLeft: 0 }),
    ).toEqual({ overflow: true, atStart: true, atEnd: false });
    expect(
      stackScrollState({ clientWidth: 240, scrollWidth: 600, scrollLeft: 360 }),
    ).toEqual({ overflow: true, atStart: false, atEnd: true });
    expect(
      stackScrollState({ clientWidth: 240, scrollWidth: 240, scrollLeft: 0 }),
    ).toEqual({ overflow: false, atStart: true, atEnd: true });
  });
});

describe("LineWithWindow", () => {
  const spec = lineSpecimen(90);
  const html = render(
    h(LineWithWindow, {
      ...spec,
      unit: "tokens",
      ariaLabel: "Tokens per day",
      formatValue: (v: number) => `${v}T`,
    }),
  );

  it("reads the window end and its delta in the summary and the end chip", () => {
    const end = spec.points[spec.points.length - 1]!.v;
    expect(html).toContain(`<strong>${end}T</strong>`);
    const chips =
      html.match(/class="mg-line-(delta|end)" data-state="positive"/g) ?? [];
    expect(chips.length).toBe(2);
    expect(html).toMatch(/class="mg-line-delta" data-state="positive">\+\d+%</);
  });

  it("draws the muted history under the accent window, with three markers and no fill", () => {
    expect(html).toContain('class="mg-line-muted" d="M0 ');
    expect(html).toContain('class="mg-line-active" d="M');
    const markers = html.match(/class="mg-line-marker"/g) ?? [];
    expect(markers.length).toBe(3);
    expect(
      (html.match(/class="mg-line-marker" data-window="true"/g) ?? []).length,
    ).toBe(2);
    expect(html).not.toContain("<rect");
    expect(html).not.toContain("fill=");
  });

  it("opts into a replayable path draw while preserving a stable SVG length", () => {
    const animated = render(
      h(LineWithWindow, {
        ...spec,
        unit: "blocks",
        ariaLabel: "Daily blocks",
        animate: true,
        zeroBaseline: true,
      }),
    );
    expect(animated).toContain('data-animate="true"');
    expect(animated.match(/pathLength="1"/g)).toHaveLength(2);
  });

  it("is one mark per point, named by date and value, plus a months row", () => {
    const hits = html.match(/class="mg-line-hit"/g) ?? [];
    expect(hits.length).toBe(spec.points.length);
    expect(html).toContain(`aria-label="APR 24 · ${spec.points[0]!.v}T total"`);
    expect(html).toContain('class="mg-line-months"');
    expect(html).toMatch(/<span style="left:[\d.]+%">MAY<\/span>/);
    expect(html).toContain(
      'aria-label="Tokens: ' + spec.points[spec.points.length - 1]!.v + "T, ",
    );
  });

  it("compact drops the summary and the months row but keeps the marks and the table", () => {
    const compact = render(
      h(LineWithWindow, {
        ...spec,
        unit: "tokens",
        ariaLabel: "Tokens per day",
        compact: true,
      }),
    );
    expect(compact).toContain('data-compact="true"');
    expect(compact).not.toContain("mg-line-summary");
    expect(compact).not.toContain("mg-line-months");
    expect((compact.match(/class="mg-line-hit"/g) ?? []).length).toBe(
      spec.points.length,
    );
    expect(compact).toContain("<caption>Tokens per day</caption>");
  });

  it("an empty window renders no chip and says so in the group name", () => {
    const empty = render(
      h(LineWithWindow, {
        points: spec.points,
        window: { from: 0, to: 1 },
        unit: "tokens",
        ariaLabel: "Tokens per day",
      }),
    );
    expect(empty).toContain('data-state="empty"');
    expect(empty).not.toContain("mg-line-end");
    expect(empty).toContain('aria-label="Tokens: no data in the window"');
    expect(empty).toContain("<strong>—</strong>");
  });

  it("keeps the chart's full geometry while a time series is loading", () => {
    const loading = render(
      h(LineWithWindow, {
        ...spec,
        unit: "tokens",
        ariaLabel: "Tokens per day",
        loading: true,
      }),
    );
    expect(loading).toContain('data-loading="true"');
    expect(loading).toContain('class="mg-line-summary"');
    expect(loading).toContain(
      'class="mg-line-plot" role="group" aria-label="Tokens per day" aria-busy="true"',
    );
    expect(loading).not.toContain("mg-line-hit");
  });
});

describe("momentumAriaLabel", () => {
  it("is the unit, the end value, the delta and the range", () => {
    expect(momentumAriaLabel("tokens", "254T", "+89%", "JUN 28 → AUG 22")).toBe(
      "Tokens: 254T, +89% over JUN 28 → AUG 22",
    );
    expect(momentumAriaLabel("TAO", "1.2k", "—", "")).toBe("TAO: 1.2k, —");
    expect(momentumAriaLabel("tokens", null, "—", "x")).toBe(
      "Tokens: no data in the window",
    );
  });
});

describe("the chart menu", () => {
  const line = lineSpecimen(30);
  const stacked = stackedSpecimen();

  it("puts one options trigger on a full line chart, named by the chart", () => {
    const html = render(
      h(LineWithWindow, { ...line, unit: "TAO", ariaLabel: "Stake over time" }),
    );
    expect(
      html.match(/aria-label="Stake over time options"/g) ?? [],
    ).toHaveLength(1);
    expect(html).toContain('class="mg-chart-menu"');
  });

  it("leaves the compact in-strip line and an opted-out chart without one", () => {
    for (const props of [{ compact: true }, { menu: false }]) {
      const html = render(
        h(LineWithWindow, {
          ...line,
          unit: "TAO",
          ariaLabel: "Stake",
          ...props,
        }),
      );
      expect(html).not.toContain("mg-chart-menu");
      expect(html).not.toContain("Stake options");
    }
  });

  it("puts the stacked chart's trigger beneath the plot, and none while loading", () => {
    const html = render(
      h(StackedColumns, { ...stacked, ariaLabel: "Daily emission by subnet" }),
    );
    expect(html).toContain(
      '<div class="mg-chart-foot"><div class="mg-chart-menu"><button type="button" class="mg-dt-menu-trigger" aria-label="Daily emission by subnet options"',
    );
    const loading = render(
      h(StackedColumns, {
        columns: [],
        seriesOrder: stacked.seriesOrder,
        ariaLabel: "Daily emission by subnet",
        loading: true,
      }),
    );
    expect(loading).not.toContain("mg-chart-menu");
  });
});

describe("Treemap", () => {
  const items = treemapSpecimen();
  const html = render(
    h(Treemap, {
      items,
      formatValue: (v: number) => `${v}τ`,
      valueLabel: "Market cap",
      changeLabel: "1d change",
      ariaLabel: "Market map",
    }),
  );

  it("places one tile per item in percentages, with its tone from the change's sign", () => {
    const tiles = html.match(/class="mg-tree-tile"/g) ?? [];
    expect(tiles).toHaveLength(items.length);
    expect(html).toMatch(/class="mg-tree-tile" data-tone="(up|down)"/);
    expect(html).toContain('data-tone="unknown"');
    expect(html).toMatch(/left:0%;top:0%;width:[\d.]+%;height:[\d.]+%/);
  });

  it("links a tile that has an href and names it by its label and figures", () => {
    const linked = render(
      h(Treemap, {
        items: [
          {
            key: "4",
            label: "Targon",
            value: 10,
            change: 2,
            href: "/subnets/4",
          },
        ],
        formatValue: (v: number) => `${v}τ`,
        valueLabel: "Market cap",
        ariaLabel: "Market map",
      }),
    );
    expect(linked).toMatch(/<a [^>]*href="\/subnets\/4"/);
    expect(linked).toContain("Targon");
    expect(linked).toContain("+2.0%");
  });

  it("carries the numbers in a hidden table and offers the chart menu", () => {
    expect(html).toContain("<caption>Market map</caption>");
    expect(html).toContain('aria-label="Market map options"');
  });

  it("reserves the box while loading, with no tiles and no menu", () => {
    const loading = render(
      h(Treemap, {
        items: [],
        formatValue: String,
        valueLabel: "Market cap",
        ariaLabel: "Market map",
        loading: true,
      }),
    );
    expect(loading).toContain('aria-busy="true"');
    expect(loading).not.toContain("mg-tree-tile");
    expect(loading).not.toContain("mg-chart-menu");
  });
});

describe("Heatmap", () => {
  const spec = heatmapSpecimen();
  const html = render(
    h(Heatmap, { ...spec, rowLabel: "Subnet", ariaLabel: "Price moves" }),
  );

  it("draws one cell per row and column, toned by sign, unknown as a dash", () => {
    const cells = html.match(/class="mg-heat-cell"/g) ?? [];
    expect(cells).toHaveLength(spec.rows.length * spec.columns.length);
    expect(html).toMatch(/class="mg-heat-cell" data-tone="up"/);
    expect(html).toMatch(/class="mg-heat-cell" data-tone="down"/);
    expect(html.match(/data-tone="unknown"/g) ?? []).toHaveLength(1);
    expect(html).toMatch(/data-tone="unknown"[^>]*>—<\/button>/);
  });

  it("scales each column to its own saturation", () => {
    const one = render(
      h(Heatmap, {
        columns: [
          { key: "a", label: "1h", saturateAt: 2 },
          { key: "b", label: "1m", saturateAt: 20 },
        ],
        rows: [{ key: "r", label: "R", cells: [2, 2] }],
        rowLabel: "Subnet",
        ariaLabel: "M",
      }),
    );
    expect(one).toContain("--mg-heat-weight:45%");
    expect(one).toContain("--mg-heat-weight:5%");
  });

  it("links a row's label and carries the matrix in a hidden table", () => {
    const linked = render(
      h(Heatmap, {
        columns: spec.columns,
        rows: [
          {
            key: "4",
            label: "Targon",
            href: "/subnets/4",
            cells: [1, 2, 3, 4],
          },
        ],
        rowLabel: "Subnet",
        ariaLabel: "Price moves",
      }),
    );
    expect(linked).toContain('<a href="/subnets/4">Targon</a>');
    expect(html).toContain("<caption>Price moves</caption>");
    expect(html).toContain('aria-label="Price moves options"');
  });
});
