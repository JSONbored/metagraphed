import { Check, Copy } from "lucide-react";
import { classNames } from "@/lib/format";
import { CopyStatusRegion } from "./copy-status-region";
import { useCopy } from "@/hooks/use-copy";

interface Props {
  value: string;
  label?: string;
  className?: string;
  truncate?: boolean;
  /** Called after the clipboard accepts the value. Never passes its contents. */
  onCopied?: () => void;
}

export function CopyableCode({
  value,
  label,
  className,
  truncate = true,
  onCopied,
}: Props) {
  const { copied, copy } = useCopy({ label: label ?? "value" });

  return (
    <>
      <button
        type="button"
        onClick={async () => {
          if (await copy(value)) onCopied?.();
        }}
        title={value}
        aria-label={copied ? "Copied" : `Copy ${label ?? "value"}`}
        className={classNames(
          // `max-w-full` alongside `min-w-0`, matching KeyChip: without it an
          // `inline-flex` shrink-to-fit box grows to its unwrapped content
          // width whatever the parent is, and a long value -- an MCP install
          // command, a feed URL -- escaped the viewport at 375px while
          // truncating happily at 1280 (#11618). The truncate/wrap choice
          // below only decides HOW the text behaves once the box is bound;
          // this is what binds it.
          "group inline-flex min-w-0 max-w-full items-center gap-1.5 rounded border border-border bg-card px-2 py-1 text-left text-11 text-ink hover:border-ink/30 transition-colors",
          // `truncate={false}` means "wrap instead of truncate," which only
          // makes sense once the box is width-bound -- otherwise `inline-flex`
          // shrink-to-fit sizing lets it grow to its unwrapped content width
          // and overflow the parent instead of wrapping (#8113). Every
          // existing call site already compensated with its own `w-full`/
          // `max-w-full` className; make that the default instead of
          // something each caller has to remember.
          !truncate && "w-full",
          // Matches KeyChip's ring treatment -- this one is a bordered chip like
          // KeyChip (not an icon-only hit area), so the offset ring reads cleanly
          // against the card behind it (#6371).
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:ring-offset-1 focus-visible:ring-offset-card",
          className,
        )}
      >
        {label ? (
          <span className="shrink-0 text-ink-muted text-11">{label}</span>
        ) : null}
        <code
          className={classNames(
            "min-w-0 text-ink-strong",
            truncate ? "truncate" : "whitespace-normal break-all",
          )}
        >
          {value}
        </code>
        <span
          className="relative inline-flex size-3 shrink-0 items-center justify-center"
          aria-hidden
        >
          <Check
            className={classNames(
              "absolute size-3 text-health-ok transition-all duration-150",
              copied ? "scale-100 opacity-100" : "scale-50 opacity-0",
            )}
          />
          <Copy
            className={classNames(
              "absolute size-3 text-ink-muted group-hover:text-ink transition-all duration-150",
              copied ? "scale-50 opacity-0" : "scale-100 opacity-100",
            )}
          />
        </span>
      </button>
      {/* #6372: same live region as every other copy control. */}
      <CopyStatusRegion>
        {copied ? `${label ?? "Value"} copied to clipboard` : ""}
      </CopyStatusRegion>
    </>
  );
}
