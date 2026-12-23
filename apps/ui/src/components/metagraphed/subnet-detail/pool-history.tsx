import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { LineWithWindow } from "@jsonbored/ui-kit";
import { isChecksumValidSs58, isValidSs58 } from "@/lib/metagraphed/accounts";
import { alphaPoolHistoryQuery } from "@/lib/metagraphed/queries";
import {
  formatAbsoluteTime,
  formatAtomicAmount,
  formatDecimal,
  formatNumber,
} from "@/lib/metagraphed/format";
import { ErrorState } from "@/components/metagraphed/states";
import { PoolPerformance } from "@/components/metagraphed/pool-performance";
import { goneNote, historyStart, registrationLabel } from "./subnet-detail-logic";

const button =
  "mg-focus-ring min-h-11 rounded border border-rule-strong px-4 text-13 hover:bg-layer";

export function PoolLookup({ netuid }: { netuid: number }) {
  const [hotkey, setHotkey] = useState("");
  const [invalid, setInvalid] = useState(false);
  return (
    <details className="mb-3 min-w-0">
      <summary className="mg-focus-ring cursor-pointer py-3 text-13">
        Look up history by hotkey
      </summary>
      <p className="text-11 text-ink-muted">
        Includes hotkeys that no longer appear in the current pools.
      </p>
      <form
        className="my-3 flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const value = String(new FormData(event.currentTarget).get("hotkey")).trim();
          const valid = isValidSs58(value) && isChecksumValidSs58(value);
          setInvalid(!valid);
          setHotkey(valid ? value : "");
        }}
      >
        <label className="grid min-w-0 flex-1 gap-1 text-11">
          Pool hotkey
          <input
            name="hotkey"
            autoCapitalize="none"
            spellCheck={false}
            className="mg-focus-ring min-h-11 min-w-0 rounded border border-rule-strong px-2 text-13"
            aria-invalid={invalid}
            onChange={() => {
              setInvalid(false);
              setHotkey("");
            }}
          />
        </label>
        <button type="submit" className={button}>
          Show history
        </button>
      </form>
      {invalid ? <p role="alert">Enter a valid Finney SS58 hotkey.</p> : null}
      {hotkey ? <PoolHistory key={hotkey} netuid={netuid} hotkey={hotkey} /> : null}
    </details>
  );
}

export function PoolHistory({ netuid, hotkey }: { netuid: number; hotkey: string }) {
  const [pages, setPages] = useState<number[]>([]);
  // Null is the newest registration, whichever that is when it is read.
  const [earlier, setEarlier] = useState<number | null>(null);
  const before = pages.at(-1) ?? null;
  const query = useQuery({ ...alphaPoolHistoryQuery(netuid, hotkey, before, earlier), retry: 0 });
  // The first answer lists every registration, and stays while another loads.
  const latestQuery = useQuery({
    ...alphaPoolHistoryQuery(netuid, hotkey, null, null),
    retry: 0,
  });
  const registrations = latestQuery.data?.data.registrations ?? [];
  const newest = registrations[0];
  const shown =
    earlier === null ? newest : registrations.find((row) => row.registered_at_block === earlier);
  const gone = shown && newest ? goneNote(netuid, shown, newest) : null;
  const page = query.data?.data;
  const next = page?.next_before;
  const first = page?.oldest_block;
  const latest = page?.newest_block;
  const historyPoints = (page?.history ?? [])
    .flatMap((point) =>
      point.alpha_per_share === null ? [] : [{ t: point.block_number, v: point.alpha_per_share }],
    )
    .sort((a, b) => a.t - b.t);
  return (
    <section aria-label="Pool epoch history" className="grid min-w-0 gap-2 text-13">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>Pool history</strong>
        <div className="flex flex-wrap gap-2">
          {before !== null ? (
            <button type="button" className={button} onClick={() => setPages([])}>
              Latest
            </button>
          ) : null}
          {pages.length > 1 ? (
            <button type="button" className={button} onClick={() => setPages(pages.slice(0, -1))}>
              Newer epochs
            </button>
          ) : null}
          {page?.epoch_count && next != null ? (
            <button type="button" className={button} onClick={() => setPages([...pages, next])}>
              Older epochs
            </button>
          ) : null}
          {page?.epoch_count && first != null && next != null ? (
            <button
              type="button"
              className={button}
              onClick={() => setPages([...pages, first + 1])}
            >
              First record
            </button>
          ) : null}
        </div>
      </div>
      {newest && registrations.length > 1 ? (
        <label className="grid min-w-0 gap-1 text-11 sm:justify-self-start">
          Subnets that have used netuid {netuid}
          <select
            className="mg-focus-ring min-h-11 min-w-0 rounded border border-rule-strong px-2 text-13"
            value={earlier ?? newest.registered_at_block}
            onChange={(event) => {
              const block = Number(event.target.value);
              setEarlier(block === newest.registered_at_block ? null : block);
              setPages([]);
            }}
          >
            {registrations.map((row) => (
              <option key={row.registered_at_block} value={row.registered_at_block}>
                {registrationLabel(row)}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {gone ? <p className="font-medium">{gone}</p> : null}
      {query.isPending ? (
        <p role="status">Loading recorded epochs…</p>
      ) : query.isError ? (
        <ErrorState
          error={query.error}
          onRetry={() => void query.refetch()}
          context="pool history"
        />
      ) : page?.epoch_count == null ? (
        <div role="alert">
          Pool history is unavailable.{" "}
          <button type="button" className={button} onClick={() => void query.refetch()}>
            Retry
          </button>
        </div>
      ) : page.epoch_count === 0 ? (
        <p role="status">
          {first == null
            ? "No epochs are recorded for this registration."
            : "No recorded epochs in this range."}
        </p>
      ) : (
        <>
          <p role="status" className="text-11 text-ink-muted">
            {first != null && latest != null
              ? `Subnet observations from block ${formatNumber(first)} to ${formatNumber(latest)}. `
              : null}
            Gaps may exist. Each row shows the epoch and the block when the pool was observed.
          </p>
          {netuid > 0 && page.history[0] ? (
            <PoolPerformance
              key={page.history[0].block_number}
              netuid={netuid}
              hotkey={hotkey}
              block={page.history[0].block_number}
              registration={earlier}
              gone={gone !== null}
            />
          ) : null}
          {historyPoints.length > 1 ? (
            <LineWithWindow
              id={`sn-${netuid}-pool-history-${hotkey}`}
              points={historyPoints}
              window={{
                from: historyPoints[0]!.t,
                to: historyPoints[historyPoints.length - 1]!.t,
              }}
              unit="atomic α per share"
              formatValue={(value) => formatDecimal(value, 6)}
              formatDate={(block) => `Block ${formatNumber(block)}`}
              formatRange={(from, to) => `Blocks ${formatNumber(from)} to ${formatNumber(to)}`}
              ariaLabel={`Pool value per share on subnet ${netuid}`}
              source={`sn-${netuid}-pool-history`}
              step
            />
          ) : null}
          <ol className="grid max-h-96 min-w-0 overflow-y-auto" aria-label="Recorded epochs">
            {page.history.map((point) => (
              <li key={point.block_number} className="min-w-0 border-t border-rule py-2">
                <details>
                  <summary className="mg-focus-ring min-h-11 cursor-pointer py-1">
                    Epoch {formatNumber(point.epoch_block)} ·{" "}
                    {point.alpha === null && point.shares === null
                      ? "No pool at this epoch"
                      : point.alpha_per_share === null
                        ? "Value per share unavailable"
                        : `${formatDecimal(point.alpha_per_share, 6)} atomic α per share`}
                    <span className="block text-11 text-ink-muted">
                      Block {formatNumber(point.block_number)} ·{" "}
                      {formatAbsoluteTime(point.captured_at) ?? "Time unavailable"}
                    </span>
                  </summary>
                  <div className="grid gap-1 break-all py-1 text-11">
                    {point.alpha !== null ? (
                      <p>
                        Pool alpha {formatAtomicAmount(point.alpha, "α")} ({point.alpha} atomic α)
                      </p>
                    ) : null}
                    {point.shares !== null ? <p>Pool shares {point.shares}</p> : null}
                    <Link
                      className="mg-focus-ring underline underline-offset-2"
                      to="/blocks/$ref"
                      params={{ ref: String(point.block_number) }}
                    >
                      Open observation block {formatNumber(point.block_number)}
                    </Link>
                  </div>
                </details>
              </li>
            ))}
          </ol>
          {next === null && first != null ? (
            <p className="text-11 text-ink-muted">
              {historyStart(page.registered_at_block, first)}
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}
