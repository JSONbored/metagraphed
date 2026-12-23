import { AsyncResource } from "node:async_hooks";

export interface NativeWorkOptions {
  name: string;
  executionTimeoutMillis: number;
  drainTimeoutMillis: number;
}
export interface NativeWorkScope {
  invoke<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    onAbort?: () => void,
  ): Promise<T>;
}

/** Shared bounded lifetime for native queue/scheduled work; never owns a pool. */
export function createNativeWorkGroup(options: NativeWorkOptions) {
  for (const value of [
    options.executionTimeoutMillis,
    options.drainTimeoutMillis,
  ])
    if (!Number.isSafeInteger(value) || value <= 0 || value > 3600000)
      throw new RangeError(
        "Native work deadlines must be positive bounded milliseconds",
      );
  let open = true;
  let drained = false;
  let draining: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let drainReason: Error | undefined;
  const active = new Set<Promise<unknown>>();
  const consumers = new Set<Promise<void>>();
  const controllers = new Set<AbortController>();
  const counts = new Map<string, number>();
  // Work waiting for a place, by key, in the order it came.
  const waiting = new Map<string, (() => void)[]>();
  const track = <T>(operation: () => Promise<T>): Promise<T> => {
    if (!open)
      return Promise.reject(new Error(`${options.name} transport is closed`));
    const task = Promise.resolve().then(operation);
    active.add(task);
    void task.finally(() => active.delete(task)).catch(() => {});
    return task;
  };
  const group = {
    track,
    get state(): "ready" | "closing" | "closed" {
      return open ? "ready" : drained ? "closed" : "closing";
    },
    run<T>(
      key: string,
      maxConcurrent: number,
      atCapacity: () => T,
      operation: (scope: NativeWorkScope) => Promise<T>,
    ): Promise<T> {
      if (!open)
        return Promise.reject(new Error(`${options.name} transport is closed`));
      if (
        !Number.isSafeInteger(maxConcurrent) ||
        maxConcurrent <= 0 ||
        maxConcurrent > 100
      )
        return Promise.reject(
          new RangeError("Native work concurrency is invalid"),
        );
      if ((counts.get(key) ?? 0) >= maxConcurrent)
        return Promise.resolve(atCapacity());
      counts.set(key, (counts.get(key) ?? 0) + 1);
      let operationDone = false;
      let consumerPending = false;
      let invoked = false;
      let released = false;
      const release = () => {
        if (operationDone && !consumerPending && !released) {
          released = true;
          counts.set(key, counts.get(key)! - 1);
          // Begun here, so nothing that comes later takes the place first.
          waiting.get(key)?.shift()?.();
        }
      };
      return track(async () => {
        try {
          return await operation({
            async invoke<T>(
              consume: (signal: AbortSignal) => Promise<T>,
              onAbort?: () => void,
            ): Promise<T> {
              if (invoked || operationDone)
                throw new Error("Native work scope is closed");
              invoked = true;
              consumerPending = true;
              const controller = new AbortController();
              controllers.add(controller);
              if (drainReason) controller.abort(drainReason);
              const pending = Promise.resolve().then(() => {
                if (controller.signal.aborted) throw controller.signal.reason;
                return consume(controller.signal);
              });
              const finished = pending
                .then(
                  () => undefined,
                  () => undefined,
                )
                .finally(() => {
                  controllers.delete(controller);
                  consumers.delete(finished);
                  consumerPending = false;
                  release();
                });
              consumers.add(finished);
              let onSignal!: () => void;
              const aborted = new Promise<never>((_resolve, reject) => {
                onSignal = () => {
                  try {
                    onAbort?.();
                  } finally {
                    reject(controller.signal.reason);
                  }
                };
                if (controller.signal.aborted) onSignal();
                else
                  controller.signal.addEventListener("abort", onSignal, {
                    once: true,
                  });
              });
              const timer = setTimeout(
                () =>
                  controller.abort(
                    new Error(`${options.name} execution deadline exceeded`),
                  ),
                options.executionTimeoutMillis,
              );
              try {
                return await Promise.race([pending, aborted]);
              } finally {
                clearTimeout(timer);
                controller.signal.removeEventListener("abort", onSignal);
              }
            },
          });
        } finally {
          operationDone = true;
          release();
        }
      });
    },
    /** `run`, but where every place is taken it waits its turn until `signal`
     * aborts, and is then refused without having begun. */
    runInTurn<T>(
      key: string,
      maxConcurrent: number,
      signal: AbortSignal,
      operation: (scope: NativeWorkScope) => Promise<T>,
    ): Promise<T> {
      if (signal.aborted) return Promise.reject(signal.reason);
      const begin = () =>
        group.run<T>(
          key,
          maxConcurrent,
          () => {
            throw new Error(`${options.name} place was taken`);
          },
          operation,
        );
      const queue = waiting.get(key) ?? [];
      waiting.set(key, queue);
      if ((counts.get(key) ?? 0) < maxConcurrent) return begin();
      return new Promise<T>((resolve, reject) => {
        // The work that gives its place up begins this, so it is bound to its
        // own async context and not to theirs.
        const turn = AsyncResource.bind(() => {
          signal.removeEventListener("abort", refuse);
          resolve(begin());
        });
        const refuse = () => {
          queue.splice(queue.indexOf(turn), 1);
          reject(signal.reason);
        };
        queue.push(turn);
        signal.addEventListener("abort", refuse, { once: true });
      });
    },
    close(): Promise<void> {
      if (closing) return closing;
      open = false;
      // Each is refused by `run` as anything that comes after it is.
      for (const queue of waiting.values())
        for (const turn of queue.splice(0)) turn();
      draining ??= (async () => {
        while (active.size || consumers.size)
          await Promise.allSettled([...active, ...consumers]);
        drained = true;
      })();
      let timer: ReturnType<typeof setTimeout>;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          drainReason = new Error(
            `${options.name} drain deadline exceeded; unfinished operations remain`,
          );
          for (const controller of controllers) controller.abort(drainReason);
          reject(drainReason);
        }, options.drainTimeoutMillis);
      });
      closing = Promise.race([draining, deadline]).finally(() =>
        clearTimeout(timer),
      );
      void closing.catch(() => {
        closing = undefined;
      });
      return closing;
    },
  };
  return group;
}
