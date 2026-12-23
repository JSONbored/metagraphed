import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { FilterInput } from "@jsonbored/ui-kit";
import { apiFetch } from "@/lib/metagraphed/client";
import { WATCHED_SUBNETS_MAX } from "@/lib/metagraphed/queries/watchlist-changes";
import { useWatchlist } from "@/lib/metagraphed/watchlist";

const field = "grid min-w-0 gap-1 text-11 text-ink-muted";
const input = "min-h-11 border-rule!";

/** The ids typed or starred, each once; empty for a list with anything else. */
export function parseSubnetIds(text: string): number[] {
  const parts = text.split(/[\s,]+/).filter(Boolean);
  const ids = [...new Set(parts.map((part) => (/^\d{1,5}$/.test(part) ? Number(part) : -1)))];
  return ids.some((id) => id < 0 || id > 65535) ? [] : ids;
}

/**
 * One alert over a set of subnets. Nothing is sent until the reader submits
 * their own HTTPS address, and every trigger can be paused or deleted below.
 */
export function SubnetChangeAlertForm({
  headers,
  listQueryKey,
  describeError,
}: {
  headers: HeadersInit;
  listQueryKey: unknown[];
  describeError: (error: unknown) => string;
}) {
  const queryClient = useQueryClient();
  const { ids } = useWatchlist("subnet");
  const [problem, setProblem] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: async (body: unknown) =>
      apiFetch("/api/v1/alerts/triggers", {
        init: {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        },
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: listQueryKey }),
  });
  const starred = [...ids].slice(0, WATCHED_SUBNETS_MAX).join(", ");

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const netuids = parseSubnetIds(String(values.get("netuids")));
    if (netuids.length === 0 || netuids.length > WATCHED_SUBNETS_MAX) {
      setProblem(`Name 1 to ${WATCHED_SUBNETS_MAX} subnet numbers, separated by commas.`);
      return;
    }
    setProblem(null);
    create.mutate({
      name: String(values.get("name")) || "Watchlist changes",
      channel: "webhook",
      destination: String(values.get("destination")).trim(),
      condition: {
        metric: "subnet_change",
        netuids,
        min_flow_tao: Number(values.get("min_flow_tao")),
        min_move_tao: Number(values.get("min_move_tao")),
        min_change_pct: Number(values.get("min_change_pct")),
      },
    });
  };
  const error = problem ?? (create.isError ? describeError(create.error) : null);

  return (
    <details className="border-b border-rule pb-3">
      <summary className="mg-focus-ring min-h-11 cursor-pointer py-2 text-13">
        New alert for subnet changes
      </summary>
      <form
        aria-label="New alert for subnet changes"
        onSubmit={submit}
        className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-3"
      >
        <label className={field}>
          Subnet numbers
          <FilterInput
            key={starred}
            leadingIcon={false}
            className={input}
            name="netuids"
            defaultValue={starred}
            placeholder="1, 7, 64"
            required
          />
        </label>
        <label className={field}>
          Webhook URL
          <FilterInput
            leadingIcon={false}
            className={input}
            name="destination"
            type="url"
            placeholder="https://example.com/hook"
            required
          />
        </label>
        <label className={field}>
          Name
          <FilterInput leadingIcon={false} className={input} name="name" maxLength={128} />
        </label>
        {(
          [
            ["min_flow_tao", "Net flow of at least, TAO a day", 100, 0],
            ["min_move_tao", "One movement of at least, TAO", 100, 10],
            ["min_change_pct", "Liquidity or emission change, % a day", 10, 0],
          ] as const
        ).map(([name, label, value, min]) => (
          <label key={name} className={field}>
            {label}
            <FilterInput
              leadingIcon={false}
              className={input}
              name={name}
              type="number"
              min={min}
              step="any"
              defaultValue={value}
              required
            />
          </label>
        ))}
        <div className="col-span-full flex flex-wrap items-center gap-3 text-13">
          <button
            type="submit"
            disabled={create.isPending}
            className="mg-focus-ring min-h-11 rounded border border-rule-strong px-4 hover:bg-layer disabled:opacity-50"
          >
            {create.isPending ? "Creating…" : "Create alert"}
          </button>
          {error ? <p role="alert">{error}</p> : null}
          {create.isSuccess && !error ? <p role="status">Alert created.</p> : null}
        </div>
      </form>
    </details>
  );
}
