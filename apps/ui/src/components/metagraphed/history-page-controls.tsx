import { throughUtcDay } from "@/lib/metagraphed/history-cursor";

const button =
  "mg-focus-ring min-h-11 rounded border border-rule-strong px-4 text-13 hover:bg-layer";

/** The API cursor is exclusive. A date chosen by the reader is inclusive. */
export function HistoryPageControls({
  before,
  next,
  older,
  jump,
}: {
  before: string;
  next: string | null | undefined;
  older: string;
  jump: (cursor: string) => void;
}) {
  return (
    <div className="grid min-w-0 gap-2 text-13">
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const cursor = throughUtcDay(String(new FormData(event.currentTarget).get("day")));
          if (cursor) jump(cursor);
        }}
      >
        <label className="grid min-w-0 gap-1">
          Through date (UTC)
          <input
            key={before}
            type="date"
            name="day"
            required
            min="1970-01-01"
            max="9999-12-30"
            className="mg-focus-ring min-h-11 min-w-0 rounded border border-rule-strong px-2"
          />
        </label>
        <button type="submit" className={button}>
          Go to date
        </button>
        {before ? (
          <button type="button" className={button} onClick={() => jump("")}>
            Latest
          </button>
        ) : null}
        {next && (!before || next < before) ? (
          <button type="button" className={button} onClick={() => jump(next)}>
            {older}
          </button>
        ) : null}
      </form>
      {before ? <p className="break-all text-11 text-ink-muted">Before {before}</p> : null}
    </div>
  );
}
