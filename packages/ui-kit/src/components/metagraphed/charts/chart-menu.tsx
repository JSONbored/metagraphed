import { useEffect, useState, type RefObject } from "react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { chartFilename, saveChartImage, saveFile } from "./chart-export";

/**
 * The one chart menu (E6), the table menu's counterpart: the plotted numbers
 * as a CSV, the chart as a picture, and the chart alone on the screen. It is
 * the same "⋯" trigger and popover a table carries, so every chart and every
 * table on a page answers "can I take this with me?" in one place.
 *
 * Fullscreen is the chart's own element, so its marks, tooltip and keyboard
 * walk keep working at the larger size. The popover renders in a portal
 * outside that element, which the browser hides while it is fullscreen, so
 * the trigger becomes a plain "Exit fullscreen" button for as long as it is.
 */
export function ChartMenu({
  label,
  csv,
  target,
}: {
  /** The chart's accessible name; names the trigger and the downloads. */
  label: string;
  /** The plotted numbers; omit for a chart with nothing tabular to give. */
  csv?: () => string;
  /** The chart's root element: what is pictured and what goes fullscreen. */
  target: RefObject<HTMLElement | null>;
}) {
  const [open, setOpen] = useState(false);
  const [canFullscreen, setCanFullscreen] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    setCanFullscreen(Boolean(document.fullscreenEnabled));
    const sync = () =>
      setFullscreen(
        Boolean(target.current) &&
          document.fullscreenElement === target.current,
      );
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, [target]);

  if (fullscreen) {
    return (
      <div className="mg-chart-menu">
        <button
          type="button"
          className="mg-dt-menu-trigger mg-chart-menu-exit"
          aria-label="Exit fullscreen"
          onClick={() => void document.exitFullscreen()}
        >
          <span aria-hidden="true">✕</span>
        </button>
      </div>
    );
  }

  const downloadCsv = () => {
    if (!csv) return;
    saveFile(
      new Blob([csv()], { type: "text/csv;charset=utf-8" }),
      chartFilename(label, "csv"),
    );
    setOpen(false);
  };
  const downloadImage = () => {
    const node = target.current;
    setOpen(false);
    if (node) void saveChartImage(node, label);
  };
  const enterFullscreen = () => {
    const node = target.current;
    setOpen(false);
    if (node) void node.requestFullscreen().catch(() => undefined);
  };

  return (
    <div className="mg-chart-menu">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="mg-dt-menu-trigger"
            aria-label={`${label} options`}
          >
            <span aria-hidden="true">⋯</span>
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="mg-dt-menu">
          <p className="mg-dt-menu-heading">Chart</p>
          <div className="mg-dt-menu-actions mg-chart-menu-actions">
            {csv ? (
              <button type="button" onClick={downloadCsv}>
                Download CSV
              </button>
            ) : null}
            <button type="button" onClick={downloadImage}>
              Download image
            </button>
            {canFullscreen ? (
              <button type="button" onClick={enterFullscreen}>
                View fullscreen
              </button>
            ) : null}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
