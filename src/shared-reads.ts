// One expensive read shared by everyone asking for the same thing, and a
// ceiling on how many different ones run at once.
//
// A rate limit counts requests, but one request can ask several times: a
// GraphQL document aliases a field, an MCP body carries a batch. This bounds
// the work itself, wherever it was asked from:
//
// - callers with the same key share the read in flight, and its answer for a
//   short time after it;
// - at most `running` reads run together and `waiting` more queue behind them.
//   A read past both is refused, undefined, before it touches a store.
//
// An answer `keep` turns down, and a read that throws, is never reused.

export interface SharedReads<T> {
  read(key: string, load: () => Promise<T>): Promise<T | undefined>;
}

export function createSharedReads<T>({
  ttlMs,
  entries: cap,
  running: maxRunning,
  waiting: maxWaiting,
  keep,
  now = Date.now,
}: {
  ttlMs: number;
  entries: number;
  running: number;
  waiting: number;
  keep: (value: T) => boolean;
  now?: () => number;
}): SharedReads<T> {
  const held = new Map<string, { until: number; value: Promise<T> }>();
  const queue: (() => void)[] = [];
  let running = 0;

  const slot = async (load: () => Promise<T>): Promise<T> => {
    if (running >= maxRunning)
      await new Promise<void>((resolve) => queue.push(resolve));
    else running++;
    try {
      return await load();
    } finally {
      // The slot passes to the next in line, or is given back.
      const next = queue.shift();
      if (next) next();
      else running--;
    }
  };

  return {
    async read(key, load) {
      const found = held.get(key);
      if (found && now() < found.until) return found.value;
      if (running >= maxRunning && queue.length >= maxWaiting) return undefined;
      const entry = { until: Infinity, value: slot(load) };
      held.delete(key);
      held.set(key, entry);
      // The oldest answer goes first; at most running + waiting are in flight.
      if (held.size > cap) held.delete(held.keys().next().value!);
      let kept = false;
      try {
        const value = await entry.value;
        kept = keep(value);
        return value;
      } finally {
        if (kept) entry.until = now() + ttlMs;
        else if (held.get(key) === entry) held.delete(key);
      }
    },
  };
}
