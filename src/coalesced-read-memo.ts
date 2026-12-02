interface MemoEntry<T> {
  expiresAt: number;
  promise: Promise<T | null>;
  /** The flight resolved a value. Only such an entry may answer stale. */
  settled: boolean;
  /** One replacement flight at a time while this entry answers stale. */
  refreshing: boolean;
}

/** Completed and pending reads share the existing TTL and environment identity.
 * Null/error results do not stay sticky. A late expired/reset flight cannot
 * delete or replace the newer entry that owns that environment.
 *
 * `staleMs` (0 by default, which keeps expire-then-wait) lets a completed
 * value keep answering for that long past its TTL while ONE background flight
 * replaces it: stale-while-revalidate. The replacement installs only a value,
 * and only over the entry it replaces; a null or failed replacement leaves the
 * stale value answering, retryable by the next read, until the window closes
 * and a read waits for a fresh load as before. The replacement is handed to
 * `background` (an execution context's `waitUntil`), which owns its failure;
 * its rejection is also observed here, so it never surfaces as unhandled. */
export function coalescedReadMemo<E extends object, T>(
  load: (env: E) => Promise<T | null>,
  ttlMs: number,
  { staleMs = 0 }: { staleMs?: number } = {},
) {
  let entries = new WeakMap<E, MemoEntry<T>>();
  const flight = (env: E, now: number): MemoEntry<T> => {
    const entry: MemoEntry<T> = {
      expiresAt: now + ttlMs,
      promise: Promise.resolve(null),
      settled: false,
      refreshing: false,
    };
    entry.promise = Promise.resolve()
      .then(() => load(env))
      .then((value) => {
        if (value !== null) entry.settled = true;
        return value;
      });
    return entry;
  };
  return {
    read(
      env: E,
      now = Date.now(),
      background?: (refresh: Promise<unknown>) => void,
    ): Promise<T | null> {
      const existing = entries.get(env);
      if (existing && now < existing.expiresAt) return existing.promise;
      if (existing?.settled && now < existing.expiresAt + staleMs) {
        if (!existing.refreshing) {
          existing.refreshing = true;
          const next = flight(env, now);
          const refresh = next.promise
            .then((value) => {
              if (value !== null && entries.get(env) === existing)
                entries.set(env, next);
            })
            .finally(() => {
              existing.refreshing = false;
            });
          refresh.catch(() => {});
          background?.(refresh);
        }
        return existing.promise;
      }
      const entry = flight(env, now);
      entry.promise = entry.promise.then(
        (value) => {
          if (value === null && entries.get(env) === entry) entries.delete(env);
          return value;
        },
        (error) => {
          if (entries.get(env) === entry) entries.delete(env);
          throw error;
        },
      );
      entries.set(env, entry);
      return entry.promise;
    },
    reset() {
      entries = new WeakMap();
    },
  };
}
