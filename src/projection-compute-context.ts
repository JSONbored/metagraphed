import type { ChainNetworkId } from "./chain-network.ts";
import type { HistoricalQueryReader } from "./history-readers.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";

/** Per lakehouse table, the epoch-ms time from which a producer's source is
 * whole, or null where it holds no window. */
export type ProjectionFloors = Readonly<Record<string, number | null>>;

interface ProjectionComputeContext {
  query: HistoricalQueryReader;
  now: number;
  callModule?: string;
  /** Set by a producer whose source keeps a window rather than all history
   * (the chain core): how far back each table is whole, per network. */
  floors?: Readonly<Partial<Record<ChainNetworkId, ProjectionFloors>>>;
}

// A native producer supplies its pinned query engine and one capture time.
// Context is invocation-local; bindings cannot install an executable callback.
let contexts = new WeakMap<Env, ProjectionComputeContext>();
registerModuleStateReset("src/projection-compute-context.ts", () => {
  contexts = new WeakMap();
});

export function projectionComputeEnv(
  env: Env,
  context: ProjectionComputeContext,
): Env {
  if (!Number.isSafeInteger(context.now) || context.now < 0)
    throw new RangeError("Invalid projection capture time");
  const scoped = { ...env };
  contexts.set(scoped, context);
  return scoped;
}

export function projectionQuery(env: Env): HistoricalQueryReader | undefined {
  return contexts.get(env)?.query;
}

export function projectionNow(env: Env): number {
  return contexts.get(env)?.now ?? Date.now();
}

/** Only the native producer supplies this scope; SQL string values are escaped. */
export function projectionModulePredicate(env: Env): string {
  const module = contexts.get(env)?.callModule;
  return module === undefined
    ? ""
    : ` AND call_module = '${module.replace(/'/g, "''")}'`;
}

const DAY_MS = 86_400_000;

/**
 * The time from which `table` is whole on `network`: undefined when the
 * producer keeps all history (no floors at all), null when it names floors but
 * holds no window of this table, else the epoch-ms floor.
 *
 * For a lane that reads a HISTORY rather than a window, which cannot use
 * `projectionWindows`: it reads the stream from this floor and says so.
 */
export function projectionFloor(
  env: Env,
  network: ChainNetworkId,
  table: string,
): number | null | undefined {
  const floors = contexts.get(env)?.floors;
  if (!floors) return undefined;
  const value = floors[network]?.[table];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

/** Whether this computation's producer keeps a window rather than all
 * history, so a lane may come back with fewer windows than it declares. */
export function projectionWindowed(env: Env): boolean {
  return contexts.get(env)?.floors !== undefined;
}

/**
 * The windows a lane computes over `tables`: every one, unless the producer
 * names how far back its source is whole, and then only the windows that
 * begin inside that span. A window left out is absent from the artifact, and
 * its reader declines it (src/projection-store.ts) rather than serve a short
 * window under a whole window's label.
 */
export function projectionWindows(
  env: Env,
  network: ChainNetworkId,
  tables: readonly string[],
  windows: Readonly<Record<string, number>>,
): [string, number][] {
  const entries = Object.entries(windows);
  const floors = contexts.get(env)?.floors;
  if (!floors) return entries;
  let floor = 0;
  for (const table of tables) {
    const value = floors[network]?.[table];
    if (value === null || value === undefined) return [];
    floor = Math.max(floor, value);
  }
  const now = projectionNow(env);
  return entries.filter(([, days]) => now - days * DAY_MS >= floor);
}
