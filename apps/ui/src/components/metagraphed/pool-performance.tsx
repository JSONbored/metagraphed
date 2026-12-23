import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { poolPerformanceQuery, subnetSwapQuoteQuery } from "@/lib/metagraphed/queries";
import { earlyStart } from "@/lib/metagraphed/delegation-window";
import type { ApiSchema } from "@/lib/metagraphed/types";
import { alphaToRawAlpha, asRao, parseUnsignedDecimal, raoToTao } from "@/lib/metagraphed/units";
import {
  formatAbsoluteTime,
  formatDecimal,
  formatNumber,
  formatSignedPct,
} from "@/lib/metagraphed/format";

type Sample = ApiSchema<"PoolPerformanceSample">;
type Performance = ApiSchema<"PoolPerformance">;
type Subject = {
  hotkey: string;
  netuid: number;
  block: number | null;
  /** An earlier registration of the netuid. Null reads the newest. */
  registration?: number | null;
  /** The subnet no longer exists, so nothing can be sold on it. */
  gone?: boolean;
};
const control =
  "mg-focus-ring min-h-11 rounded border border-rule-strong px-3 text-13 hover:bg-layer";
export const reasons: Record<string, string> = {
  missing_start: "No observation near the start of this period.",
  registration_unconfirmed: "The two observations may belong to different subnet registrations.",
  empty_or_absent_pool: "The pool was absent or empty at a sampled observation.",
  generation_unknown: "The pool reset counter could not be verified.",
  generation_changed: "The pool reset during this period.",
  spot_unavailable: "A usable alpha spot price is missing.",
  usd_unavailable: "A recent TAO/USD reading with sufficient sources is missing.",
  daily_marks_not_read: "Risk is measured when one subnet is compared.",
  insufficient_daily_marks: "Risk needs at least two daily returns and every daily price.",
};

function value(label: string, change: number | null) {
  return (
    <div key={label} className="min-w-0">
      <dt className="text-11 text-ink-muted">{label}</dt>
      <dd className="font-medium tabular-nums">{formatSignedPct(change, 3, "Unavailable")}</dd>
    </div>
  );
}

function Observation({ label, sample }: { label: string; sample: Sample }) {
  return (
    <div className="min-w-0 space-y-1 break-words border-t border-rule py-2 text-11">
      <strong>
        {label} · Block {formatNumber(sample.block_number)}
      </strong>
      <p>{formatAbsoluteTime(sample.captured_at)}</p>
      <p className="break-all">
        {sample.alpha ?? "Unknown"} atomic α · {sample.shares ?? "Unknown"} shares
      </p>
      <p>
        Pool generation {sample.generation ?? "unknown"} · Epoch {formatNumber(sample.epoch_block)}
      </p>
      <p>
        {sample.rao_per_alpha === null
          ? "Alpha price unavailable"
          : `${sample.rao_per_alpha} rao per α at block ${sample.spot_block}`}
        {sample.spot_at ? ` · ${formatAbsoluteTime(sample.spot_at)}` : null}
      </p>
      <p>
        {sample.usd_per_tao === null ? "USD price unavailable" : `$${sample.usd_per_tao} per TAO`}
        {sample.eth_block !== null ? ` · Ethereum block ${sample.eth_block}` : null}
        {sample.usd_at ? ` · ${formatAbsoluteTime(sample.usd_at)}` : null}
      </p>
    </div>
  );
}

function Breakdown({ data }: { data: Performance }) {
  const [days, setDays] = useState(7);
  const period = data.windows.find((row) => row.days === days) ?? data.windows[0]!;
  const end = data.samples[0]!;
  const start = data.samples.find((row) => row.block_number === period.start_block);
  const risk = period.daily_tao_risk;
  const coverage = `${period.samples_observed} of ${period.days + 1} daily observations`;
  return (
    <div className="grid min-w-0 gap-3">
      <div role="group" aria-label="Return period" className="flex flex-wrap gap-2">
        {data.windows.map((row) => (
          <button
            key={row.days}
            type="button"
            className={`${control} aria-pressed:bg-layer aria-pressed:font-semibold`}
            aria-pressed={row.days === period.days}
            onClick={() => setDays(row.days)}
          >
            {row.days}d
          </button>
        ))}
      </div>
      <div aria-live="polite" className="grid gap-3">
        <p className="text-11 text-ink-muted">
          {start ? `${formatAbsoluteTime(start.captured_at)} to ` : "Through "}
          {formatAbsoluteTime(end.captured_at)} · {coverage}
          {earlyStart(period.start_early_hours, period.days)}
        </p>
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {value("Alpha per share", period.alpha_return)}
          {value("Value in TAO", period.tao_return)}
          {value("Value in USD", period.usd_return)}
          {value("Alpha price in TAO", period.alpha_price_return)}
          {value("TAO price in USD", period.tao_usd_return)}
          <div>
            <dt className="text-11 text-ink-muted">USD vs holding TAO</dt>
            <dd className="font-medium tabular-nums">
              {period.excess_usd_return == null
                ? "Unavailable"
                : `${formatDecimal(period.excess_usd_return * 100, 3)} pp`}
            </dd>
          </div>
        </dl>
        {risk ? (
          <dl className="grid grid-cols-2 gap-3 border-t border-rule pt-3 sm:grid-cols-3">
            {value("TAO drawdown", risk.max_drawdown)}
            {value("Daily volatility", risk.volatility)}
            {value("Daily downside", risk.downside_deviation)}
          </dl>
        ) : null}
        {period.reasons.length ? (
          <ul className="space-y-1 text-11 text-ink-muted">
            {period.reasons.map((reason) => (
              <li key={reason}>{reasons[reason] ?? "Some measurements are unavailable."}</li>
            ))}
          </ul>
        ) : null}
      </div>
      <details>
        <summary className="mg-focus-ring min-h-11 cursor-pointer py-3">
          Observations and method
        </summary>
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          {start ? <Observation label="Start" sample={start} /> : null}
          <Observation label="End" sample={end} />
        </div>
        <p className="text-11 text-ink-muted">
          A constant pool share reflects rewards after validator take. We compound its change with
          spot prices in TAO and USD. The difference from holding TAO is in percentage points. Daily
          observations may precede their target by up to eight hours, or by less than a day where a
          subnet&apos;s epochs are that far apart. Prices can be up to two hours older. TAO risk
          uses the largest sampled decline from a peak, the standard deviation of daily returns and
          the root mean square of their negative parts.
        </p>
      </details>
    </div>
  );
}

function CurrentExit({ netuid }: { netuid: number }) {
  const [amount, setAmount] = useState("");
  const [invalid, setInvalid] = useState(false);
  const query = useQuery({
    ...subnetSwapQuoteQuery(netuid, "alpha_for_tao", amount),
    enabled: !!amount,
    retry: 0,
  });
  const result = query.data?.data;
  const quote = result?.quote;
  return (
    <div className="space-y-2 border-t border-rule pt-3">
      <strong>Current exit estimate</strong>
      <p className="text-11 text-ink-muted">
        Read-only runtime swap at the current block. Historical values exclude fees and slippage.
      </p>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const input = String(new FormData(event.currentTarget).get("alpha")).trim();
          const raw = /^\d{1,11}(\.\d{1,9})?$/.test(input)
            ? parseUnsignedDecimal(String(alphaToRawAlpha(input)))
            : null;
          setInvalid(!raw);
          if (!raw) return;
          if (String(raw) === amount) void query.refetch();
          else setAmount(String(raw));
        }}
      >
        <label className="grid min-w-0 flex-1 gap-1 text-11">
          Exit amount in alpha
          <input
            name="alpha"
            inputMode="decimal"
            maxLength={21}
            className={`${control} min-w-0`}
            aria-invalid={invalid}
            onChange={() => {
              setInvalid(false);
              setAmount("");
            }}
          />
        </label>
        <button type="submit" className={control}>
          Get estimate
        </button>
      </form>
      {invalid ? (
        <p role="alert">Enter a positive alpha amount with up to nine decimal places.</p>
      ) : null}
      {amount ? (
        <div role="status" className="break-words text-11">
          {query.isFetching ? (
            "Getting the current quote…"
          ) : query.isError || !quote || result?.block_number == null ? (
            "No current runtime quote. Try again."
          ) : (
            <>
              <p>Estimated output {raoToTao(asRao(BigInt(quote.tao_amount)))} TAO</p>
              <p>
                {quote.tao_amount} rao · Block {formatNumber(result.block_number)}
              </p>
              <p>
                Swap fee {quote.tao_fee} rao and {quote.alpha_fee} atomic α
              </p>
              <p>
                Slippage {quote.tao_slippage} rao and {quote.alpha_slippage} atomic α
              </p>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

function Returns({ netuid, hotkey, block, registration = null, gone = false }: Subject) {
  const result = useQuery(poolPerformanceQuery(netuid, hotkey, block, registration));
  return (
    <section
      aria-label={`SN${netuid} delegation returns`}
      className="grid min-w-0 gap-3 rounded border border-rule p-3 text-13"
    >
      <div>
        <strong>SN{netuid} · Delegation returns</strong>
        <p className="text-11 text-ink-muted">
          Spot value of a fixed number of shares. Realized wallet gains are unknown.
        </p>
      </div>
      {result.isPending ? (
        <p role="status">Reading pool observations…</p>
      ) : result.isError || !result.data ? (
        <p role="alert">
          Returns unavailable.{" "}
          <button type="button" className={control} onClick={() => void result.refetch()}>
            Retry
          </button>
        </p>
      ) : (
        <Breakdown data={result.data} />
      )}
      {gone ? null : <CurrentExit netuid={netuid} />}
    </section>
  );
}

export function PoolPerformance(props: Subject) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        className={`${control} justify-self-start`}
        onClick={() => setOpen(!open)}
      >
        {open ? "Hide returns" : "Compare delegation returns"}
      </button>
      {open ? <Returns {...props} /> : null}
    </>
  );
}

export function ValidatorPerformance({ hotkey, netuids }: { hotkey: string; netuids: number[] }) {
  const choices = [...new Set(netuids.filter((n) => n > 0))];
  const [netuid, setNetuid] = useState(0);
  if (!choices.length) return null;
  return (
    <div className="grid min-w-0 gap-2">
      <label className="flex flex-wrap items-center gap-2 text-13">
        Delegation returns by subnet
        <select
          className={control}
          value={netuid}
          onChange={(event) => setNetuid(Number(event.target.value))}
        >
          <option value={0}>Choose a subnet</option>
          {choices.map((n) => (
            <option key={n} value={n}>
              SN{n}
            </option>
          ))}
        </select>
      </label>
      {choices.includes(netuid) ? (
        <Returns key={netuid} netuid={netuid} hotkey={hotkey} block={null} />
      ) : null}
    </div>
  );
}
