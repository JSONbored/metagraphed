import type { CSSProperties } from "react";
import { formatNumber } from "@/lib/metagraphed/format";
import type { SubnetWeightMatrix } from "@/lib/metagraphed/types";
import {
  weightMatrixHeatmap,
  weightMatrixNote,
  type WeightMatrixCell,
} from "./weight-matrix-logic";

function cellState(cell: WeightMatrixCell): string {
  if (cell.share === null) return "unknown";
  return cell.share === 0 ? "zero" : "share";
}

/**
 * A subnet's weight matrix as a heatmap: validators down the side, receiving
 * UIDs across the top (most weight received first), each cell shaded by the
 * validator's share of its weight on that UID relative to the darkest cell.
 * Takes the weight-matrix query's data and fetches nothing; renders nothing on
 * the decline or with nothing to draw.
 */
export function WeightMatrixHeatmap({ matrix }: { matrix: SubnetWeightMatrix | null | undefined }) {
  const heatmap = weightMatrixHeatmap(matrix);
  if (!heatmap) return null;
  const grid = { "--mg-wm-cols": heatmap.uids.length } as CSSProperties;
  return (
    <figure className="flex flex-col gap-2">
      <div className="overflow-x-auto">
        <div
          role="table"
          aria-label={heatmap.ariaLabel}
          style={grid}
          className="mg-wm-grid text-10"
        >
          <div role="row" className="contents">
            <span role="columnheader" className="text-ink-muted">
              Validator
            </span>
            {heatmap.uids.map((uid) => (
              <span
                key={uid}
                role="columnheader"
                aria-label={`UID ${formatNumber(uid)}`}
                className="text-center text-ink-muted"
              >
                {formatNumber(uid)}
              </span>
            ))}
          </div>
          {heatmap.rows.map((row) => (
            <div key={row.uid} role="row" className="contents">
              <span role="rowheader" className="pr-2 text-ink-muted">
                {formatNumber(row.uid)}
              </span>
              {row.cells.map((cell) => (
                <span
                  key={cell.key}
                  role="cell"
                  aria-label={cell.label}
                  title={cell.label}
                  data-weight-state={cellState(cell)}
                  className="mg-wm-cell relative block min-h-3 overflow-hidden border border-rule"
                >
                  {cell.level ? (
                    <span
                      aria-hidden="true"
                      className="mg-wm-fill absolute inset-0 block"
                      style={{ "--mg-wm-level": cell.level } as CSSProperties}
                    />
                  ) : null}
                </span>
              ))}
            </div>
          ))}
        </div>
      </div>
      <figcaption className="text-11 text-ink-muted">{weightMatrixNote(heatmap)}</figcaption>
    </figure>
  );
}
