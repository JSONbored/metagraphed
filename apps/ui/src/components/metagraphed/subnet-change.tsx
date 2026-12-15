import { Link } from "@tanstack/react-router";
import { FilterSelect } from "@jsonbored/ui-kit";
import { formatAbsoluteTime, formatNumber } from "@/lib/metagraphed/format";
import type { SubnetTimelineEntry } from "@/lib/metagraphed/types";

const labels: Record<string, string> = {
  registered: "Registration",
  deregistered: "Deregistration",
  owner_changed: "Owner",
  token_changed: "Token",
  identity_changed: "Identity",
};

const fields: Record<string, string> = {
  subnet_name: "Name",
  description: "Description",
  github_repo: "Repository",
  subnet_url: "Site",
  discord: "Discord",
  logo_url: "Logo",
};

export function ChangeKind({
  value,
  onChange,
}: {
  value: string;
  onChange: (kind: string) => void;
}) {
  return (
    <FilterSelect
      aria-label="Change type"
      className="min-h-11 appearance-auto! border-rule!"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value="">All changes</option>
      {Object.entries(labels).map(([kind, label]) => (
        <option key={kind} value={kind}>
          {label}
        </option>
      ))}
    </FilterSelect>
  );
}

export function Account({ ss58 }: { ss58: string }) {
  return (
    <Link className="break-all underline underline-offset-2" to="/accounts/$ss58" params={{ ss58 }}>
      {ss58}
    </Link>
  );
}

export function Block({ height }: { height: number }) {
  return (
    <Link
      className="underline underline-offset-2"
      to="/blocks/$ref"
      params={{ ref: String(height) }}
    >
      Block {formatNumber(height)}
    </Link>
  );
}

function ChangeBody({ entry }: { entry: SubnetTimelineEntry }) {
  switch (entry.kind) {
    case "registered":
      return (
        <p>
          Registered
          {entry.owner_coldkey ? (
            <>
              {" by "}
              <Account ss58={entry.owner_coldkey} />
            </>
          ) : null}
          {entry.token_symbol ? ` · token ${entry.token_symbol}` : null}
        </p>
      );
    case "deregistered":
      return <p>Deregistered</p>;
    case "owner_changed":
      return (
        <>
          <p>
            {entry.cause === "registration"
              ? "Owner at registration"
              : entry.event_method === "ColdkeySwapped"
                ? "Owner coldkey swapped"
                : entry.event_method === "SubnetOwnerChanged"
                  ? "Subnet ownership transferred"
                  : "Owner keys changed"}
          </p>
          {[
            ["Coldkey", entry.previous_owner_coldkey, entry.owner_coldkey],
            ["Hotkey", entry.previous_owner_hotkey, entry.owner_hotkey],
          ].map(([label, previous, current]) =>
            previous !== current ? (
              <p key={label}>
                {label} {previous ? <Account ss58={previous} /> : "unknown"} →{" "}
                {current ? <Account ss58={current} /> : "unknown"}
              </p>
            ) : null,
          )}
        </>
      );
    case "token_changed":
      return (
        <p>
          Token {entry.previous_token_symbol ?? "none"} → {entry.token_symbol ?? "none"}
        </p>
      );
    default:
      return (
        <dl className="grid gap-1">
          {entry.changes.map((change) => (
            <div key={change.field} className="grid gap-1 sm:grid-cols-[8rem_minmax(0,1fr)]">
              <dt className="text-ink-muted">{fields[change.field] ?? change.field}</dt>
              <dd>
                {change.from === null ? "Unset" : <del>{change.from}</del>} →{" "}
                {change.to ?? "Removed"}
              </dd>
            </div>
          ))}
        </dl>
      );
  }
}

export function SubnetChange({ entry }: { entry: SubnetTimelineEntry }) {
  return (
    <div className="min-w-0 space-y-2 text-13 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <strong>{labels[entry.kind] ?? entry.kind}</strong>
        <Block height={entry.block_number} />
        {!entry.block_exact ? <span>First observed · exact block unknown</span> : null}
        {entry.observed_at ? (
          <time className="text-ink-muted" dateTime={entry.observed_at}>
            {formatAbsoluteTime(entry.observed_at)}
          </time>
        ) : null}
      </div>
      <ChangeBody entry={entry} />
      {entry.event_method && entry.event_index !== null ? (
        <p className="text-11 text-ink-muted">
          {entry.event_method} · event {entry.event_index}
          {entry.first_observed_block !== null
            ? ` · first observed at block ${formatNumber(entry.first_observed_block)}`
            : ""}
        </p>
      ) : null}
      {entry.registered_at_block !== null && entry.registered_at_block !== entry.block_number ? (
        <p className="text-11 text-ink-muted">
          Registration · <Block height={entry.registered_at_block} />
        </p>
      ) : null}
      {entry.predates_capture ? <p>Before the complete record</p> : null}
    </div>
  );
}
