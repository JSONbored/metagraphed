import { useMemo, useRef, type CSSProperties } from "react";
import {
  ChartMenu,
  ChartTooltip,
  Skeleton,
  candleCsv,
  markAriaLabel,
  useActiveEntity,
  useEntityMark,
} from "@jsonbored/ui-kit";
import { CANDLE_VIEWBOX, placeCandles, type Candle, type PlacedCandle } from "./candle-geometry";

/**
 * Price candles over a volume strip: each bucket's open-to-close body, its
 * high-to-low wick, rising in the accent and falling muted, the TAO it traded
 * as a bar beneath. Every candle is an entity mark, so hovering or arrowing
 * along the plot shows its time, its four prices and its volume. The page's
 * own Candles table carries every number.
 */
export function CandleChart({
  id,
  candles,
  formatPrice,
  formatVolume,
  formatTime,
  ariaLabel,
  source,
  loading = false,
}: {
  id?: string;
  candles: readonly Candle[];
  formatPrice: (value: number) => string;
  formatVolume: (value: number | null) => string;
  formatTime: (t: number) => string;
  ariaLabel: string;
  source: string;
  loading?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const placed = useMemo(() => placeCandles(candles), [candles]);
  const { active } = useActiveEntity();
  const keyOf = (c: Candle) => `${source}:${c.t}`;
  const activeCandle = active ? placed.find((c) => keyOf(c) === active.key) : undefined;

  if (loading) {
    return (
      <div id={id} className="mg-candles" data-loading="true">
        <div className="mg-candles-plot" role="group" aria-label={ariaLabel} aria-busy="true">
          <span className="sr-only">Loading {ariaLabel}</span>
          <Skeleton className="h-full w-full" />
        </div>
      </div>
    );
  }

  const { width, height, volume } = CANDLE_VIEWBOX;
  const gap = 10;
  const total = height + gap + volume;
  const pct = (n: number) => `${(n / width) * 100}%`;

  return (
    <div ref={rootRef} id={id} className="mg-candles" data-mg-candles="">
      <div className="mg-candles-plot" role="group" aria-label={ariaLabel} data-marks>
        <ChartTooltip top={24} />
        <svg
          viewBox={`0 0 ${width} ${total}`}
          preserveAspectRatio="none"
          aria-hidden="true"
          focusable="false"
        >
          {placed.map((c) => (
            <g key={c.t} className="mg-candle" data-rising={c.rising ? "true" : "false"}>
              <line className="mg-candle-wick" x1={c.x} x2={c.x} y1={c.yHigh} y2={c.yLow} />
              <rect
                className="mg-candle-body"
                x={c.x - c.width / 2}
                width={c.width}
                y={c.yTop}
                // A candle that closed at its open is a hairline, not nothing.
                height={Math.max(c.yBottom - c.yTop, 1)}
              />
              {c.volumeHeight > 0 ? (
                <rect
                  className="mg-candle-volume"
                  x={c.x - c.width / 2}
                  width={c.width}
                  y={total - c.volumeHeight}
                  height={c.volumeHeight}
                />
              ) : null}
            </g>
          ))}
          {activeCandle ? (
            <line
              className="mg-candles-cursor"
              x1={activeCandle.x}
              x2={activeCandle.x}
              y1={0}
              y2={total}
            />
          ) : null}
        </svg>
        <div className="mg-candles-hits">
          {placed.map((c, i) => {
            const left = i === 0 ? 0 : (placed[i - 1]!.x + c.x) / 2;
            const right = i === placed.length - 1 ? width : (c.x + placed[i + 1]!.x) / 2;
            return (
              <CandleHit
                key={c.t}
                entityKey={keyOf(c)}
                label={formatTime(c.t)}
                value={describe(c, formatPrice, formatVolume)}
                source={source}
                left={pct(left)}
                width={pct(right - left)}
              />
            );
          })}
        </div>
      </div>
      <div className="mg-chart-foot">
        <ChartMenu label={ariaLabel} csv={() => candleCsv(candles)} target={rootRef} />
      </div>
    </div>
  );
}

function describe(
  c: PlacedCandle,
  formatPrice: (value: number) => string,
  formatVolume: (value: number | null) => string,
) {
  return `O ${formatPrice(c.open)} · H ${formatPrice(c.high)} · L ${formatPrice(c.low)} · C ${formatPrice(c.close)} · vol ${formatVolume(c.volume)}`;
}

function CandleHit({
  entityKey,
  label,
  value,
  source,
  left,
  width,
}: {
  entityKey: string;
  label: string;
  value: string;
  source: string;
  left: string;
  width: string;
}) {
  const elRef = useRef<HTMLButtonElement>(null);
  const mark = useEntityMark(entityKey, {
    source,
    label: markAriaLabel(label, value),
    data: { title: label, total: value },
  });
  return (
    <button
      type="button"
      {...mark}
      ref={(el) => {
        elRef.current = el;
        mark.ref(el);
      }}
      className="mg-candles-hit"
      style={{ "--mg-candle-left": left, "--mg-candle-width": width } as CSSProperties}
    />
  );
}
