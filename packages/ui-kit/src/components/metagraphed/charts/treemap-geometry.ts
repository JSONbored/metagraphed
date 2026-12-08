/**
 * The squarified treemap layout (Bruls, Huizing and van Wijk, 2000): items
 * largest first, laid in rows along the shorter side of what is left, a row
 * closed as soon as adding the next item would make its worst aspect ratio
 * worse. Every tile's area is its value's share of the whole, exactly; the
 * squarifying only decides the tiles' shapes.
 *
 * Positions come back as fractions of the container (0..1 on each axis), so
 * the chart places tiles with percentages and the browser keeps them exact
 * at every width. `width` and `height` are the container's aspect, in any
 * unit, so the shapes are squared for the box they will be drawn in.
 */
export interface TreemapInput {
  key: string;
  value: number;
}

export interface TreemapTile {
  key: string;
  /** Left edge, as a fraction of the container's width. */
  x: number;
  /** Top edge, as a fraction of the container's height. */
  y: number;
  /** Width, as a fraction of the container's width. */
  w: number;
  /** Height, as a fraction of the container's height. */
  h: number;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Sized {
  key: string;
  area: number;
}

function worst(row: readonly Sized[], side: number): number {
  let sum = 0;
  let max = 0;
  let min = Infinity;
  for (const item of row) {
    sum += item.area;
    if (item.area > max) max = item.area;
    if (item.area < min) min = item.area;
  }
  const side2 = side * side;
  const sum2 = sum * sum;
  return Math.max((side2 * max) / sum2, sum2 / (side2 * min));
}

function layRow(row: readonly Sized[], rect: Rect, out: TreemapTile[]): Rect {
  const sum = row.reduce((total, item) => total + item.area, 0);
  if (rect.w >= rect.h) {
    // A column against the left edge, items stacked top to bottom.
    const columnWidth = sum / rect.h;
    let y = rect.y;
    for (const item of row) {
      const h = item.area / columnWidth;
      out.push({ key: item.key, x: rect.x, y, w: columnWidth, h });
      y += h;
    }
    return {
      x: rect.x + columnWidth,
      y: rect.y,
      w: rect.w - columnWidth,
      h: rect.h,
    };
  }
  // A row against the top edge, items left to right.
  const rowHeight = sum / rect.w;
  let x = rect.x;
  for (const item of row) {
    const w = item.area / rowHeight;
    out.push({ key: item.key, x, y: rect.y, w, h: rowHeight });
    x += w;
  }
  return { x: rect.x, y: rect.y + rowHeight, w: rect.w, h: rect.h - rowHeight };
}

export function squarify(
  items: readonly TreemapInput[],
  width: number,
  height: number,
): TreemapTile[] {
  const positive = items
    .filter((item) => Number.isFinite(item.value) && item.value > 0)
    .sort((a, b) => b.value - a.value || a.key.localeCompare(b.key));
  const total = positive.reduce((sum, item) => sum + item.value, 0);
  if (total <= 0 || !(width > 0) || !(height > 0)) return [];
  const scale = (width * height) / total;
  const sized = positive.map((item) => ({
    key: item.key,
    area: item.value * scale,
  }));

  const out: TreemapTile[] = [];
  let rect: Rect = { x: 0, y: 0, w: width, h: height };
  let row: Sized[] = [];
  for (const item of sized) {
    const side = Math.min(rect.w, rect.h);
    if (row.length === 0 || worst([...row, item], side) <= worst(row, side)) {
      row.push(item);
    } else {
      rect = layRow(row, rect, out);
      row = [item];
    }
  }
  if (row.length > 0) layRow(row, rect, out);
  return out.map((tile) => ({
    key: tile.key,
    x: tile.x / width,
    y: tile.y / height,
    w: tile.w / width,
    h: tile.h / height,
  }));
}

/**
 * A signed change as a colour weight in 0..1: zero at no change, one at
 * `saturateAt` or beyond, so a handful of extreme movers cannot wash the
 * ordinary ones out to grey. Null when the change is unknown, which the chart
 * draws as neutral rather than as "unchanged".
 */
export function changeWeight(
  change: number | null | undefined,
  saturateAt: number,
): number | null {
  if (change == null || !Number.isFinite(change)) return null;
  if (!(saturateAt > 0)) return 0;
  return Math.min(Math.abs(change) / saturateAt, 1);
}
