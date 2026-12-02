import type { RpcUsageEvent } from "./rpc-usage-capture.ts";

/** How often the writer watchdog (src/rpc-usage-staleness-watchdog.ts) judges
 * the writer in the process that serves: the hourly tick it ran on as a
 * maintenance-cron lane, so the lane's recorded cadence does not move. */
export const RPC_USAGE_WATCHDOG_INTERVAL_MS = 60 * 60 * 1000;

/** The writer's own counters, cumulative from zero since this process built
 * the store. `record` is called once per served request and lands in exactly
 * one of `accepted` or `rejected`, so their sum is the requests served. */
export interface RpcUsageWriterStats {
  accepted: number;
  persisted: number;
  rejected: number;
  failures: number;
  pending: number;
  pendingBytes: number;
}

/** Explicit native selection; no operation falls back to Analytics Engine. */
export interface RpcUsageStore {
  record(event: RpcUsageEvent): boolean;
  load(window: string, now: number): Promise<Record<string, unknown> | null>;
  /** This process's writer counters -- the writer watchdog's read. */
  stats(): RpcUsageWriterStats;
}
