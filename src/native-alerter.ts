import { AsyncLocalStorage } from "node:async_hooks";
import { isIP } from "node:net";
import {
  AlerterHub,
  createAccountEventQueue,
  deliverAlertMatch,
  type AccountEventQueue,
  type AlerterHubEnv,
} from "../workers/alerter-hub.ts";
import { AlertNotSentError, AlertUnresolvedError } from "./alert-delivery.ts";
import { createNativeWorkGroup } from "./native-work-group.ts";
import { bufferNativeRequest } from "./native-request.ts";
import { bufferNativeResponse } from "./native-buffered-response.ts";
import {
  createPgAlerterOwner,
  type AlerterOwnerLease,
} from "./pg-alerter-owner.ts";
import { resolveUrlSafety, type ResolvedAddress } from "./native-url-safety.ts";
import type { PgStoreRuntime } from "./pg-store-runtime.ts";
import type { SubnetStatusService } from "./subnet-status-service.ts";
import {
  NativeLeaseHeldError,
  STANDBY_RETRY_MAX_MILLIS,
} from "./native-lease-held.ts";

export interface NativeAlertOutbound {
  resolve(hostname: string, signal: AbortSignal): Promise<ResolvedAddress[]>;
  /** Connect only to these vetted addresses, retaining the URL's TLS/Host
   * identity; never resolve again or follow a redirect. The process owns this
   * transport and its connection resources. */
  send(
    request: Request,
    addresses: readonly ResolvedAddress[],
    beforeSend: () => void,
  ): Promise<Response>;
}
export interface NativeAlerterOptions {
  dataApi: SubnetStatusService;
  outbound: NativeAlertOutbound;
  secrets: Pick<
    AlerterHubEnv,
    | "ALERT_TRIGGERS_INTERNAL_TOKEN"
    | "TELEGRAM_BOT_TOKEN"
    | "RESEND_API_KEY"
    | "RESEND_FROM_ADDRESS"
    | "VAPID_PUBLIC_KEY"
    | "VAPID_PRIVATE_KEY"
    | "VAPID_SUBJECT"
  >;
  maxConcurrentEvaluations: number;
  maxConcurrentInternal: number;
  maxConcurrentOutbound: number;
  maxRequestBytes: number;
  maxInternalResponseBytes: number;
  maxOutboundRequestBytes: number;
  maxOutboundResponseBytes: number;
  leaseMilliseconds: number;
  renewIntervalMillis: number;
  executionTimeoutMillis: number;
  drainTimeoutMillis: number;
  /** How long one name's lookup is waited for. */
  lookupTimeoutMillis?: number;
  /** Deliveries the data tier has not recorded, kept across a lost lease. */
  unrecorded?: string[];
  /** The account-event alerts claimed and not yet sent, kept the same way. */
  accountEvents?: AccountEventQueue;
  onBackgroundError(error: unknown): void;
}
interface EvaluationContext {
  signal: AbortSignal;
  addresses: Map<string, Promise<ResolvedAddress[]>>;
}

const LOOKUP_TIMEOUT_MILLIS = 3000;
/** The longest wait between two tries when the fault is not a held lease. */
const FAULT_RETRY_MAX_MILLIS = 30_000;

const unavailable = () =>
  new Response(JSON.stringify({ error: "alerter unavailable" }), {
    status: 503,
    headers: { "content-type": "application/json" },
  });

/** A single leased source evaluator with bounded explicit I/O. Its source
 * caches and optimistic rate reservations remain process-local, just as they
 * are after a Durable Object reconstruction. This opens no listener. */
export async function createNativeAlerter(
  runtime: Pick<PgStoreRuntime, "transaction">,
  requested: NativeAlerterOptions,
  onRetired: () => void = () => {},
) {
  const options = {
    ...requested,
    secrets: {
      ALERT_TRIGGERS_INTERNAL_TOKEN:
        requested.secrets?.ALERT_TRIGGERS_INTERNAL_TOKEN,
      TELEGRAM_BOT_TOKEN: requested.secrets?.TELEGRAM_BOT_TOKEN,
      RESEND_API_KEY: requested.secrets?.RESEND_API_KEY,
      RESEND_FROM_ADDRESS: requested.secrets?.RESEND_FROM_ADDRESS,
      VAPID_PUBLIC_KEY: requested.secrets?.VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY: requested.secrets?.VAPID_PRIVATE_KEY,
      VAPID_SUBJECT: requested.secrets?.VAPID_SUBJECT,
    },
  };
  for (const [name, value, max] of [
    ["maxConcurrentEvaluations", options.maxConcurrentEvaluations, 100],
    ["maxConcurrentInternal", options.maxConcurrentInternal, 100],
    ["maxConcurrentOutbound", options.maxConcurrentOutbound, 100],
    ["maxRequestBytes", options.maxRequestBytes, 1048576],
    ["maxInternalResponseBytes", options.maxInternalResponseBytes, 8388608],
    ["maxOutboundRequestBytes", options.maxOutboundRequestBytes, 2097152],
    ["maxOutboundResponseBytes", options.maxOutboundResponseBytes, 1048576],
    ["renewIntervalMillis", options.renewIntervalMillis, 3600000],
  ] as const)
    if (!Number.isSafeInteger(value) || value < 1 || value > max)
      throw new RangeError(`Invalid native alerter ${name}`);
  // Budget both the source-facing and native transport buffers, including
  // collection/copy headroom, across every independently admitted work group.
  const aggregateBufferBytes =
    4 *
    (options.maxConcurrentEvaluations * options.maxRequestBytes +
      options.maxConcurrentInternal *
        (options.maxOutboundRequestBytes + options.maxInternalResponseBytes) +
      options.maxConcurrentOutbound *
        (options.maxOutboundRequestBytes + options.maxOutboundResponseBytes));
  if (aggregateBufferBytes > 64 * 1024 * 1024)
    throw new RangeError(
      "Native alerter aggregate buffering exceeds its budget",
    );
  if (
    options.renewIntervalMillis * 3 >= options.leaseMilliseconds ||
    options.executionTimeoutMillis >= options.leaseMilliseconds
  )
    throw new RangeError("Native alerter deadlines must leave lease headroom");
  if (
    typeof options.dataApi?.fetch !== "function" ||
    typeof options.outbound?.resolve !== "function" ||
    typeof options.outbound?.send !== "function" ||
    typeof options.onBackgroundError !== "function" ||
    typeof options.secrets.ALERT_TRIGGERS_INTERNAL_TOKEN !== "string" ||
    !options.secrets.ALERT_TRIGGERS_INTERNAL_TOKEN.trim() ||
    Object.values(options.secrets).some(
      (value) => value !== undefined && typeof value !== "string",
    )
  )
    throw new TypeError(
      "Native alerter data, delivery, token and reporting capabilities are required",
    );
  const work = createNativeWorkGroup({
    name: "Native alerter",
    executionTimeoutMillis: options.executionTimeoutMillis,
    drainTimeoutMillis: options.drainTimeoutMillis,
  });
  const store = await createPgAlerterOwner(runtime, options.leaseMilliseconds);
  const started = performance.now(),
    lease = await store.acquire(),
    acquired = performance.now();
  if (!lease)
    throw new NativeLeaseHeldError(
      "Native alerter is owned by another process",
    );
  const context = new AsyncLocalStorage<EvaluationContext>();
  const ownerAbort = new AbortController();
  let state: "ready" | "closing" | "closed" = "ready",
    deadline = 0;
  let expiry: ReturnType<typeof setTimeout> | undefined,
    renewal: ReturnType<typeof setTimeout> | undefined;
  let leaseTail: Promise<unknown> = Promise.resolve(),
    closing: Promise<void> | undefined;
  const background = new Set<Promise<unknown>>();
  const report = (error: unknown) => {
    try {
      options.onBackgroundError(error);
    } catch {
      /* Reporting never owns delivery. */
    }
  };
  // A close, or a claim that never served, is quiet. Any other retirement is
  // handed to the process owner to replace.
  const retire = (reason: unknown, quiet = false) => {
    if (state !== "ready") return;
    state = "closing";
    clearTimeout(expiry);
    clearTimeout(renewal);
    ownerAbort.abort(reason);
    if (!quiet) onRetired();
  };
  const assertOwner = () => {
    if (state !== "ready" || performance.now() >= deadline) {
      const error = new Error("Native alerter ownership is unavailable");
      retire(error);
      throw error;
    }
  };
  const active = () => {
    assertOwner();
    const current = context.getStore();
    if (!current)
      throw new Error("Native alerter operation has no evaluation context");
    current.signal.throwIfAborted();
    return current;
  };
  const arm = (start: number, finish: number, clock: AlerterOwnerLease) => {
    const remaining =
      clock.expiresAtMs - clock.nowMs - Math.max(0, finish - start);
    if (remaining <= 0)
      throw new Error("Native alerter lease arrived after its safe deadline");
    deadline = finish + remaining;
    clearTimeout(expiry);
    expiry = setTimeout(
      () => retire(new Error("Native alerter lease expired")),
      remaining,
    );
  };
  const renew = () => {
    const result = leaseTail.then(async () => {
      assertOwner();
      const start = performance.now(),
        previous = deadline;
      const clock = await store.renew(lease),
        finish = performance.now();
      if (state !== "ready" || finish >= previous)
        throw new Error("Native alerter renewal arrived after expiry");
      arm(start, finish, clock);
    });
    leaseTail = result.catch((error) => {
      retire(error);
      report(error);
    });
    return result;
  };
  const scheduleRenew = () => {
    renewal = setTimeout(() => {
      if (state !== "ready") return;
      void renew()
        .then(scheduleRenew)
        .catch(() => {});
    }, options.renewIntervalMillis);
  };
  const beforeEffect = async () => {
    active();
    await renew();
    active();
  };
  /** The evaluation this is part of, or a refusal: one that has ended begins
   * nothing more. */
  const evaluation = () => {
    try {
      return active();
    } catch (error) {
      throw new AlertNotSentError(error);
    }
  };
  /** One of a kind of work's places, waited for while the evaluation lasts.
   * What stops it before `left` says that something reached the outside is
   * told apart from a failure where the evaluation ended, or its lease did. */
  const inTurn = async <T>(
    key: string,
    places: number,
    current: EvaluationContext,
    operation: (signal: AbortSignal) => Promise<T>,
    left = () => false,
  ): Promise<T> => {
    const waited = AbortSignal.any([current.signal, ownerAbort.signal]);
    try {
      return await work.runInTurn(key, places, waited, (scope) =>
        scope.invoke((execution) =>
          operation(AbortSignal.any([execution, waited])),
        ),
      );
    } catch (error) {
      const ended = waited.aborted || state !== "ready";
      throw ended && !left() && !(error instanceof AlertNotSentError)
        ? new AlertNotSentError(error)
        : error;
    }
  };
  const lookUp = async (hostname: string, current: EvaluationContext) => {
    let late!: (reason: Error) => void;
    const deadline = new Promise<never>((_resolve, reject) => {
      late = reject;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A lookup cannot be stopped. One that hangs keeps its place, but whoever
    // asked is told in time that the name does not answer.
    const records = inTurn(
      "dns",
      options.maxConcurrentOutbound,
      current,
      async (signal) => {
        await beforeEffect();
        timer = setTimeout(
          () => late(new Error("Native alerter lookup deadline exceeded")),
          options.lookupTimeoutMillis ?? LOOKUP_TIMEOUT_MILLIS,
        );
        const rows = await options.outbound.resolve(hostname, signal);
        if (
          !Array.isArray(rows) ||
          rows.length > 64 ||
          rows.some(
            (row) =>
              !row ||
              ![4, 6].includes(row.family) ||
              isIP(row.address) !== row.family,
          )
        )
          throw new Error("Invalid native alerter DNS result");
        return rows.map((row) =>
          Object.freeze({ address: row.address, family: row.family }),
        );
      },
    );
    try {
      return await Promise.race([records, deadline]);
    } finally {
      clearTimeout(timer);
    }
  };
  const addresses = async (hostname: string) => {
    const current = evaluation(),
      key = hostname.toLowerCase();
    let pending = current.addresses.get(key);
    if (!pending) {
      pending = lookUp(hostname, current);
      current.addresses.set(key, pending);
    }
    return pending;
  };
  const internal = async (input: string | Request, init?: RequestInit) => {
    const current = evaluation(),
      request = new Request(input, init);
    return inTurn(
      "internal",
      options.maxConcurrentInternal,
      current,
      async (execution) => {
        const signal = AbortSignal.any([execution, request.signal]);
        const bounded = await bufferNativeRequest(
          request,
          signal,
          options.maxOutboundRequestBytes,
        );
        await beforeEffect();
        const response = await options.dataApi.fetch(bounded);
        const result = await bufferNativeResponse(
          response,
          signal,
          options.maxInternalResponseBytes,
        );
        active();
        return result;
      },
    );
  };
  const outbound: typeof fetch = async (input, init) => {
    const current = evaluation(),
      request = new Request(input, init);
    let left = false;
    return inTurn(
      "outbound",
      options.maxConcurrentOutbound,
      current,
      async (execution) => {
        const signal = AbortSignal.any([execution, request.signal]);
        const bounded = await bufferNativeRequest(
          request,
          signal,
          options.maxOutboundRequestBytes,
        );
        let refused: AlertNotSentError | undefined;
        const resolution = await resolveUrlSafety(bounded.url, (host) =>
          addresses(host).catch((error: unknown) => {
            if (error instanceof AlertNotSentError) refused = error;
            throw error;
          }),
        );
        if (refused) throw refused;
        if (resolution.failure === "unresolvable")
          throw new AlertUnresolvedError();
        if (resolution.failure !== null)
          throw new Error("Native alerter destination is unavailable");
        await beforeEffect();
        const response = await options.outbound.send(
          bounded,
          resolution.addresses,
          () => {
            active();
            signal.throwIfAborted();
            left = true;
          },
        );
        // The receiver has it: an evaluation that ended since does not make
        // that a failure.
        return bufferNativeResponse(
          response,
          new AbortController().signal,
          options.maxOutboundResponseBytes,
        );
      },
      () => left,
    );
  };
  const hub = new AlerterHub(
    {
      waitUntil(promise) {
        const pending = Promise.resolve(promise).catch(report);
        background.add(pending);
        void pending.finally(() => background.delete(pending));
      },
    },
    { ...options.secrets, DATA_API: { fetch: internal } },
    {
      concurrency: options.maxConcurrentOutbound,
      unrecorded: options.unrecorded,
      accountEvents: options.accountEvents,
      deliver: (trigger, payload, env, _fetch, extra) =>
        deliverAlertMatch(trigger, payload, env, outbound, {
          ...extra,
          // The transport has its own, from when the request leaves: one
          // started here would run out while it waits for a place.
          timeoutMillis: null,
          resolveHostnames: (host) =>
            addresses(host).then((rows) => rows.map((row) => row.address)),
        }),
    },
  );
  try {
    arm(started, acquired, lease);
    scheduleRenew();
  } catch (error) {
    retire(error, true);
    await store.release(lease);
    throw error;
  }
  return {
    get state() {
      return state;
    },
    async fetch(request: Request): Promise<Response> {
      if (state !== "ready") return unavailable();
      try {
        return await work.run(
          "evaluate",
          options.maxConcurrentEvaluations,
          () => unavailable(),
          (scope) =>
            scope.invoke(async (signal) => {
              const combined = AbortSignal.any([
                signal,
                request.signal,
                ownerAbort.signal,
              ]);
              return context.run(
                { signal: combined, addresses: new Map() },
                async () => {
                  let bounded: Request;
                  try {
                    bounded = await bufferNativeRequest(
                      request,
                      combined,
                      options.maxRequestBytes,
                    );
                  } catch (error) {
                    if (error instanceof RangeError)
                      return new Response(
                        JSON.stringify({ error: "body too large" }),
                        {
                          status: 413,
                          headers: { "content-type": "application/json" },
                        },
                      );
                    throw error;
                  }
                  await beforeEffect();
                  const result = await hub.fetch(bounded);
                  active();
                  return result;
                },
              );
            }),
        );
      } catch (error) {
        report(error);
        return unavailable();
      }
    },
    /** Let a sweep of the account events under way finish what it has begun,
     * and nothing more: said before this is closed. */
    endSweep: () => hub.endSweep(),
    close(): Promise<void> {
      closing ??= (async () => {
        retire(new Error("Native alerter is closing"), true);
        await work.close();
        await leaseTail;
        await Promise.allSettled([...background]);
        await store.release(lease);
        state = "closed";
        context.disable();
      })();
      void closing.catch(() => {
        closing = undefined;
      });
      return closing;
    },
  };
}

type NativeAlerter = Awaited<ReturnType<typeof createNativeAlerter>>;

/**
 * The process's alerter. When another process still holds the lease at start,
 * it stands by: an evaluation is answered 503, as by an alerter that is
 * closing, and the lease is asked for every `retryMillis` until it is free.
 * Any other failure of the first start is thrown.
 */
export async function createNativeAlerterOwner(
  runtime: Pick<PgStoreRuntime, "transaction">,
  options: NativeAlerterOptions,
  retryMillis = STANDBY_RETRY_MAX_MILLIS,
) {
  let current: NativeAlerter | undefined,
    taking: Promise<void> | undefined,
    closing: Promise<void> | undefined;
  let stopped = false,
    timer: ReturnType<typeof setTimeout> | undefined,
    wake: (() => void) | undefined;
  // Of the process, not of one evaluator: the one that replaces another after a
  // lost lease must not send again what that one sent.
  const unrecorded: string[] = [];
  const accountEvents = createAccountEventQueue();
  const start = () =>
    createNativeAlerter(
      runtime,
      { ...options, unrecorded, accountEvents },
      () => {
        console.log(JSON.stringify({ event: "native-alerter-retired" }));
        taking = takeOver("native-alerter-replaced");
      },
    );
  const takeOver = async (event: string) => {
    for (let wait = retryMillis; ;) {
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(resolve, wait);
      });
      if (stopped) return;
      try {
        // A retired evaluator drains and gives its lease back before the next
        // claim. If its release fails, each try asks again, and the lease it
        // could not give back lapses on its own.
        await current?.close();
        current = await start();
        console.log(JSON.stringify({ event }));
        return;
      } catch (error) {
        if (error instanceof NativeLeaseHeldError) {
          wait = retryMillis;
          continue;
        }
        wait = Math.min(wait * 2, FAULT_RETRY_MAX_MILLIS);
        try {
          options.onBackgroundError(error);
        } catch {
          /* Reporting never owns the lease. */
        }
      }
    }
  };
  try {
    current = await start();
  } catch (error) {
    if (!(error instanceof NativeLeaseHeldError)) throw error;
    console.log(JSON.stringify({ event: "native-alerter-standby" }));
    taking = takeOver("native-alerter-taken-over");
  }
  return {
    get state(): NativeAlerter["state"] {
      // A retired evaluator is being replaced: this owner is not closed.
      if (current && (stopped || current.state === "ready"))
        return current.state;
      return stopped ? "closed" : "closing";
    },
    fetch: async (request: Request): Promise<Response> =>
      current ? current.fetch(request) : unavailable(),
    endSweep: () => current?.endSweep(),
    close(): Promise<void> {
      stopped = true;
      clearTimeout(timer);
      wake?.();
      // A lease taken while the close was on its way is released with the rest.
      closing ??= (async () => {
        await taking;
        await current?.close();
      })();
      void closing.catch(() => {
        closing = undefined;
      });
      return closing;
    },
  };
}
