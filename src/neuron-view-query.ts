// The bounds every neuron view store checks before it reads, whichever
// tables it reads from: the documents (src/pg-neuron-view.ts,
// src/pg-neuron-daily-view.ts) or the state schema
// (src/db/state-neuron-stores.ts).

import { COMPARE_VALIDATORS_MAX } from "./analytics-live.ts";
import { NEURON_COLUMNS } from "./metagraph-neurons.ts";
import type { NeuronDailyViewQuery } from "./neuron-daily-view-store.ts";
import type { NeuronViewQuery } from "./neuron-view-store.ts";
import { NEURON_DAILY_COLUMNS } from "../generated/lakehouse/types.ts";

const VIEW_COLUMNS = new Set(["netuid", ...NEURON_COLUMNS.split(", ")]);
const DAILY_COLUMNS = new Set<string>(NEURON_DAILY_COLUMNS);

/** Whether a view query names anything but the view's columns, an order
 * twice, or a malformed flag, hotkey list or limit. */
export function invalidNeuronViewQuery(query: NeuronViewQuery): boolean {
  const order = query.order ?? [];
  return (
    (query.validatorsOnly !== undefined &&
      typeof query.validatorsOnly !== "boolean") ||
    (query.excludeRoot !== undefined &&
      typeof query.excludeRoot !== "boolean") ||
    !query.columns.length ||
    new Set(query.columns).size !== query.columns.length ||
    query.columns.some((name) => !VIEW_COLUMNS.has(name)) ||
    order.some(
      ({ column, descending }) =>
        !VIEW_COLUMNS.has(column) ||
        (descending !== undefined && typeof descending !== "boolean"),
    ) ||
    new Set(order.map(({ column }) => column)).size !== order.length ||
    (query.hotkeys !== undefined &&
      (!Array.isArray(query.hotkeys) ||
        query.hotkeys.length < 1 ||
        query.hotkeys.length > COMPARE_VALIDATORS_MAX ||
        query.hotkeys.some((key) => typeof key !== "string") ||
        query.hotkey !== undefined)) ||
    (query.limit !== undefined &&
      (!Number.isSafeInteger(query.limit) || query.limit < 1))
  );
}

/** Whether a daily view query is unbounded or names anything but the daily
 * columns, a day that is not text, or more than sixteen days. */
export function invalidDailyViewQuery(query: NeuronDailyViewQuery): boolean {
  return (
    !Number.isSafeInteger(query.limit) ||
    query.limit < 1 ||
    query.limit > 1000000 ||
    !query.columns.length ||
    new Set(query.columns).size !== query.columns.length ||
    query.columns.some((name) => !DAILY_COLUMNS.has(name)) ||
    (query.oldestFirst !== undefined &&
      typeof query.oldestFirst !== "boolean") ||
    (query.sameDayOrder !== undefined &&
      query.sameDayOrder !== "uid" &&
      query.sameDayOrder !== "shard") ||
    [query.fromDay, query.beforeDay].some(
      (day) => day != null && typeof day !== "string",
    ) ||
    (query.days !== undefined &&
      (!Array.isArray(query.days) ||
        query.days.length > 16 ||
        query.days.some((day) => typeof day !== "string")))
  );
}
