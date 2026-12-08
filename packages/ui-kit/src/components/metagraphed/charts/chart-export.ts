import { csvField, type CellValue } from "../data-table/data-table-logic";

/**
 * What a chart hands its menu (E6): the numbers it plots as a CSV, and a
 * file name derived from the chart's own accessible name. Every value is the
 * raw series value, never the formatted label, and every time is an ISO-8601
 * UTC instant, so a download reads back into a spreadsheet as numbers and
 * dates instead of a compact "1.2K" and an "AUG 22".
 */

/** "Daily emission by subnet" -> "daily-emission-by-subnet.csv". */
export function chartFilename(label: string, extension: string): string {
  const stem = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `${stem || "chart"}.${extension}`;
}

export function csvTable(
  header: readonly CellValue[],
  rows: ReadonlyArray<readonly CellValue[]>,
): string {
  return [header, ...rows].map((r) => r.map(csvField).join(",")).join("\n");
}

const isoTime = (t: number) =>
  Number.isFinite(t) ? new Date(t).toISOString() : "";

/** One row per point: its UTC instant and its value, in the series' unit. */
export function lineCsv(
  points: ReadonlyArray<{ t: number; v: number }>,
  unit: string,
): string {
  return csvTable(
    ["time", unit],
    points.map((p) => [isoTime(p.t), p.v]),
  );
}

/**
 * One row per period: its label, its total and every series' value. The
 * chart collapses the long tail into "Other" to keep its colours apart; the
 * download does not, so every series the source answered is its own column,
 * in the order the periods first name them.
 */
export function stackedCsv(
  columns: ReadonlyArray<{
    label: string;
    total: number;
    segments: ReadonlyArray<{ key: string; label: string; value: number }>;
  }>,
): string {
  const series = new Map<string, string>();
  for (const column of columns)
    for (const segment of column.segments)
      if (!series.has(segment.key)) series.set(segment.key, segment.label);
  const keys = [...series.keys()];
  return csvTable(
    ["period", "total", ...keys.map((k) => series.get(k) ?? k)],
    columns.map((column) => {
      const values = new Map(column.segments.map((s) => [s.key, s.value]));
      return [
        column.label,
        column.total,
        ...keys.map((k) => values.get(k) ?? 0),
      ];
    }),
  );
}

/** One row per bucket: its instant, open, high, low, close and volume. */
export function candleCsv(
  candles: ReadonlyArray<{
    t: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number | null;
  }>,
): string {
  return csvTable(
    ["time", "open", "high", "low", "close", "volume"],
    candles.map((c) => [
      isoTime(c.t),
      c.open,
      c.high,
      c.low,
      c.close,
      c.volume,
    ]),
  );
}

/** Save `body` as a file named `filename`, entirely in the page. */
export function saveFile(body: Blob, filename: string): void {
  const url = URL.createObjectURL(body);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // A synchronous revoke can cancel the download in Safari and Firefox.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** Elements a picture of the chart leaves out: its menu, tooltip and hidden table. */
const SKIP = ".mg-chart-menu, .mg-chart-tooltip, .mg-sr-table, .sr-only";

/**
 * The chart as it is painted, as a standalone SVG: every element cloned with
 * its computed style inlined and wrapped in a `<foreignObject>`, so HTML
 * marks (the stacked columns, the line's markers) come along with SVG ones.
 * A horizontally scrolled plot is drawn at its full scroll width, so the
 * picture holds every period and not only the visible ones.
 */
function chartSvg(node: HTMLElement): {
  svg: string;
  width: number;
  height: number;
} {
  const rect = node.getBoundingClientRect();
  let width = Math.ceil(rect.width);
  const clone = node.cloneNode(true) as HTMLElement;
  const walk = (source: Element, target: Element) => {
    const computed = getComputedStyle(source);
    const style = (target as HTMLElement | SVGElement).style;
    if (style) {
      for (let i = 0; i < computed.length; i++) {
        const prop = computed.item(i);
        style.setProperty(prop, computed.getPropertyValue(prop));
      }
      if (
        source instanceof HTMLElement &&
        source.scrollWidth > source.clientWidth + 1 &&
        /(auto|scroll)/.test(computed.overflowX)
      ) {
        style.setProperty("overflow", "visible");
        style.setProperty("width", `${source.scrollWidth}px`);
        const left = source.getBoundingClientRect().left - rect.left;
        width = Math.max(width, Math.ceil(left + source.scrollWidth));
      }
    }
    const sourceChildren = Array.from(source.children);
    const targetChildren = Array.from(target.children);
    sourceChildren.forEach((child, i) => {
      const twin = targetChildren[i];
      if (!twin) return;
      if (child.matches(SKIP)) twin.remove();
      else walk(child, twin);
    });
  };
  walk(node, clone);
  const height = Math.ceil(rect.height);
  const background = getComputedStyle(document.body).backgroundColor || "white";
  clone.style.setProperty("margin", "0");
  clone.style.setProperty("width", `${width}px`);
  clone.style.setProperty("background", background);
  clone.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
  const body = new XMLSerializer().serializeToString(clone);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" ` +
    `viewBox="0 0 ${width} ${height}"><foreignObject x="0" y="0" width="100%" ` +
    `height="100%">${body}</foreignObject></svg>`;
  return { svg, width, height };
}

/**
 * Save the chart as a PNG at twice its painted size, or as the SVG itself
 * where the browser will not rasterise a `<foreignObject>` into a canvas.
 */
export async function saveChartImage(
  node: HTMLElement,
  label: string,
): Promise<void> {
  const { svg, width, height } = chartSvg(node);
  const svgBlob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
  try {
    const image = new Image();
    image.decoding = "async";
    const loaded = new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("image did not load"));
    });
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    await loaded;
    const scale = 2;
    const canvas = document.createElement("canvas");
    canvas.width = width * scale;
    canvas.height = height * scale;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("no 2d context");
    context.scale(scale, scale);
    context.drawImage(image, 0, 0, width, height);
    const png = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error("no blob"))),
        "image/png",
      ),
    );
    saveFile(png, chartFilename(label, "png"));
  } catch {
    saveFile(svgBlob, chartFilename(label, "svg"));
  }
}
