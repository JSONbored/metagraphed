import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  SUBNETS_ALL_LIMIT,
  subnetsQuery,
  validatorOperatorDirectoryQuery,
} from "@/lib/metagraphed/queries";
import { truncateSs58 } from "@/lib/metagraphed/resolve-address";
import { deserializeOperatorRows } from "@/lib/metagraphed/validator-operators";

const button =
  "min-h-11 max-w-full rounded border border-border px-3 text-13 text-ink-strong hover:border-accent break-words";

export function ComparePicker({
  validators,
  selected,
  onChange,
}: {
  validators: boolean;
  selected: string[];
  onChange: (values: string[]) => void;
}) {
  const [active, setActive] = useState(false);
  const [input, setInput] = useState("");
  const subnets = useQuery({
    ...subnetsQuery({ limit: SUBNETS_ALL_LIMIT, fields: "netuid,name" }),
    enabled: active && !validators,
    retry: 0,
  });
  const operators = useQuery({
    ...validatorOperatorDirectoryQuery(),
    enabled: active && validators,
    retry: 0,
  });
  const directory = validators ? operators : subnets;
  const options = useMemo(() => {
    if (!validators) {
      return (subnets.data?.data ?? []).map(({ netuid, name }) => ({
        id: String(netuid),
        label: name ? `SN${netuid} · ${name}` : `SN${netuid}`,
      }));
    }
    return deserializeOperatorRows(operators.data?.data.operators ?? []).flatMap((operator) =>
      operator.keys.map(({ hotkey }) => ({
        id: hotkey,
        label: operator.named
          ? `${operator.name} · ${truncateSs58(hotkey)}`
          : truncateSs58(hotkey),
      })),
    );
  }, [validators, subnets.data, operators.data]);

  const query = input.trim();
  const number = /^(?:sn\s*)?(\d{1,5})$/i.exec(query);
  const direct = validators
    ? /^[1-9A-HJ-NP-Za-km-z]{47,48}$/.test(query)
      ? query
      : null
    : number && Number(number[1]) <= 65535
      ? String(Number(number[1]))
      : null;
  const labelFor = (id: string) => (validators ? truncateSs58(id) : `SN${id}`);
  const alreadySelected = direct !== null && selected.includes(direct);
  const matches = options
    .filter(
      ({ id, label }) =>
        id !== direct &&
        !selected.includes(id) &&
        (id.includes(query) || label.toLowerCase().includes(query.toLowerCase())),
    )
    .slice(0, 5);
  if (direct && !selected.includes(direct)) {
    matches.unshift(
      options.find(({ id }) => id === direct) ?? { id: direct, label: labelFor(direct) },
    );
  }

  return (
    <div className="ph-no-capture flex flex-col gap-2 px-(--mg-section-x) py-3">
      <div className="flex flex-wrap items-center gap-2">
        {selected.map((id) => (
          <button
            key={id}
            className={button}
            type="button"
            title={id}
            aria-label={`Remove ${labelFor(id)}`}
            onClick={() => onChange(selected.filter((value) => value !== id))}
          >
            {labelFor(id)} ×
          </button>
        ))}
        {selected.length < 3 ? (
          <input
            type="search"
            className="min-h-11 min-w-0 flex-1 rounded border border-border bg-card px-3 text-16"
            aria-label={validators ? "Find a validator" : "Find a subnet"}
            placeholder={validators ? "Operator name or hotkey" : "Subnet name or number"}
            value={input}
            onFocus={() => setActive(true)}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") setInput("");
            }}
          />
        ) : (
          <span className="text-13 text-ink-muted">Remove a selection to add another.</span>
        )}
      </div>
      {active && query && selected.length < 3 && (
        <div className="flex flex-wrap gap-2">
          {matches.map(({ id, label }) => (
            <button
              key={id}
              className={button}
              type="button"
              title={id}
              onClick={() => {
                setInput("");
                onChange([...selected, id]);
              }}
            >
              Add {label}
            </button>
          ))}
          {alreadySelected && <span role="status">Already selected.</span>}
          {!alreadySelected && matches.length === 0 && (
            <span role="status" className="text-13 text-ink-muted">
              {directory.isPending
                ? "Searching…"
                : directory.isError
                  ? "Directory unavailable. Enter a subnet number or a full validator hotkey."
                  : "No other matches."}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
