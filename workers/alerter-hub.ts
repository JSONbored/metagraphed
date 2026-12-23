// AlerterHub -- the #4984 evaluator + delivery dispatcher: a singleton
// Durable Object (idFromName("global")) that ChainFirehoseHub pings on
// every broadcast() (see that class's own ALERTER_HUB ping, mirroring the
// #4983 MCP-notify loop's shape -- but unconditional/global rather than
// per-session, since there is exactly one evaluator, not one per
// subscriber).
//
// Caches active trigger definitions (refreshed from Postgres via the
// DATA_API service binding's internal-only active-list route, #4984 Part 1)
// rather than querying Postgres per chain event -- evaluation must stay
// fast enough to never become the bottleneck in ChainFirehoseHub's
// broadcast() fan-out, which every OTHER consumer (SSE/WS/GraphQL/MCP)
// shares the same request with. A stale cache degrades gracefully (a
// brand-new trigger takes up to ALERTER_HUB_TRIGGER_CACHE_TTL_MS to start
// matching; a deleted one keeps matching for the same window) rather than
// adding a synchronous Postgres round-trip to every single chain event.
//
// Delivery (#4984 Part 3) is deliberately factored into src/alert-delivery.ts
// (pure request-building, no I/O) + deliverAlertMatch below (the thin I/O
// shell that actually calls fetch) -- this class only decides WHICH
// triggers matched AND whether a match should actually be delivered right
// now (burst rate-limiting), never how each channel's request is shaped.
import {
  ALERT_DELIVERY_RESPONSE_SNIPPET_MAX_BYTES,
  isSubnetChangeCondition,
  takesAccountEvents,
  triggerMatchesEvent,
  type AlertConditionInput,
} from "../src/alert-triggers.ts";
import { subnetChangePayload } from "../src/alert-change-payload.ts";
import { accountEventsPayload } from "../src/alert-event-payload.ts";
import {
  recordExceptionEvent,
  recordUsageEvent,
  type TelemetryEnv,
} from "../src/usage-telemetry.ts";
import { buildDeregRiskSnapshot } from "../src/dereg-risk.ts";
import {
  mapBounded,
  resolvedWebhookUrlStatus,
  resolveWebhookHostnamesWithDoh,
} from "../src/webhooks.ts";
import {
  buildPushRequest,
  isExpiredSubscriptionStatus,
  type PushSubscriptionKeys,
} from "../src/web-push.ts";
import { buildPushNotificationPayload } from "../src/web-push-payload.ts";
import { AlertChangesDueResponseSchema } from "../schemas-src/alert-change-wire.ts";
import { AlertEventsDueResponseSchema } from "../schemas-src/alert-event-wire.ts";
import {
  AlertTriggerRowSchema,
  AlertTriggersActiveResponseSchema,
  AlerterDeregRiskSnapshotResponseSchema,
  AlerterPushSubscriptionResponseSchema,
} from "../schemas-src/internal-wire.ts";
import {
  buildDiscordDeliveryRequest,
  buildEmailDeliveryRequest,
  buildTelegramDeliveryRequest,
  buildWebhookDeliveryRequest,
  AlertNotSentError,
  AlertUnresolvedError,
  isDeliveryRateLimited,
  type AlertTrigger,
} from "../src/alert-delivery.ts";
import { z } from "zod";

export interface AlerterHubState {
  waitUntil(promise: Promise<unknown>): void;
}
export interface AlerterHubEnv extends TelemetryEnv {
  DATA_API?: {
    fetch(input: string | Request, init?: RequestInit): Promise<Response>;
  };
  ALERT_TRIGGERS_INTERNAL_TOKEN?: string;
  TELEGRAM_BOT_TOKEN?: string;
  RESEND_API_KEY?: string;
  RESEND_FROM_ADDRESS?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
}

// #6746/#6747: the empty snapshot every AlerterHub starts with and falls
// back to whenever a metric refresh is skipped/fails -- both of
// triggerMatchesEvent's own metric lookups already treat a missing map
// entry as "does not match" (fails closed), so an empty snapshot is a
// genuinely safe default, not a placeholder that needs special-casing.
/**
 * An active trigger, as the schema that parses it defines it.
 *
 * Derived rather than restated (#11339). This used to be a hand-written
 * interface with an index signature, so every field the parse establishes --
 * `tableFilter`, `netuid`, `eventKind` -- resolved through that signature as
 * `unknown`, and the evaluator call site asserted the whole object back into
 * shape. `z.infer` keeps the two in step, and `.catchall(z.unknown())` in the
 * schema preserves the per-channel fields this type must not enumerate.
 */
export type Trigger = z.infer<typeof AlertTriggerRowSchema>;

export interface MetricSnapshot {
  subnetAlphaPriceRank: Map<unknown, unknown>;
  neuronImmunityCountdownBlocks: Map<unknown, unknown>;
}

function emptyMetricSnapshot(): MetricSnapshot {
  return {
    subnetAlphaPriceRank: new Map(),
    neuronImmunityCountdownBlocks: new Map(),
  };
}

export const ALERTER_HUB_TRIGGER_CACHE_TTL_MS = 5 * 60 * 1000;

// Found by adversarial review: this Worker-to-Worker call is on the SAME
// synchronous path every single firehose event blocks on (via
// ChainFirehoseHub.broadcast()'s ALERTER_HUB ping) -- an internal
// Cloudflare-to-Cloudflare Hyperdrive round trip, so a much tighter bound
// than the per-channel delivery timeout below is appropriate; a Postgres
// query that's still running after this long is not going to finish in
// time to matter anyway.
const ALERT_TRIGGER_REFRESH_TIMEOUT_MS = 4000;

// Found by adversarial review: a single chain event can match many DISTINCT
// triggers (the per-trigger burst rate-limiter only throttles repeats of
// the SAME trigger, not how many different triggers fire on one event) --
// an unbounded Promise.all could open one outbound fetch per match,
// exhausting this Durable Object invocation's concurrent-subrequest budget
// under a large, broad-condition trigger set. The number came from
// src/webhooks.ts's own fan-out default, which has since been deleted along
// with that fan-out (metagraphed-infra#354) -- so this is now the only place it
// is stated, rather than a copy of a live constant.
//
// The default: an evaluator that may send fewer at once says so (the native
// one's maxConcurrentOutbound), and what is past that limit waits there.
const ALERT_DELIVERY_CONCURRENCY = 8;

// AlerterHub.evaluate() is awaited by ChainFirehoseHub.broadcast() (see that
// class's ALERTER_HUB ping), which every OTHER consumer (SSE/WS/GraphQL/MCP)
// shares the same broadcast() call with -- unlike those consumers'
// same-Cloudflare-network DO-to-DO calls, a delivery fetch here can hit an
// arbitrary user-supplied webhook or a slow third-party API. Without a
// bound, ONE slow/hanging delivery target would add its own latency to
// EVERY firehose consumer's next event, not just this trigger's owner.
// Matches src/webhooks.ts's own deliverChangeEvent timeout convention
// (same 8s default).
const ALERT_DELIVERY_TIMEOUT_MS = 8000;

// #5022: the internal write-back that reports EVERY matched trigger id (not
// just the ones that clear the burst rate-limit -- match_count means "this
// trigger's conditions were satisfied", independent of delivery) so
// workers/data-api.ts can persist chain_alert_triggers.match_count/
// last_matched_at. Deliberately much tighter than ALERT_DELIVERY_TIMEOUT_MS:
// this is a same-Cloudflare-network Worker-to-Worker call (like
// ALERT_TRIGGER_REFRESH_TIMEOUT_MS above), not a fetch to an arbitrary
// user-supplied endpoint, AND it runs CONCURRENTLY with the delivery
// fan-out (see evaluate() below) rather than adding to its latency, so a
// generous bound here would only cost something on the failure path.
export const ALERT_TRIGGER_MATCH_WRITEBACK_TIMEOUT_MS = 3000;

// The subnet-change watch: how often the evaluator asks what each
// `subnet_change` trigger is owed, and how long that read may take. The read
// and the deliveries ride on different block pings, because one ping is
// abandoned after 15 s (ALERTER_HUB_EVALUATE_TIMEOUT_MS) and an outcome that
// is never recorded would be sent twice.
export const SUBNET_CHANGE_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
export const SUBNET_CHANGE_READ_TIMEOUT_MS = 12_000;
/** When a ping stops starting deliveries, from its own start. The last one
 * begun may take 3 s to look its name up and ALERT_DELIVERY_TIMEOUT_MS to send
 * before the ping is abandoned at 15 s. The rest go out on the pings after. */
export const SUBNET_CHANGE_DELIVERY_BUDGET_MS = 2000;
/** The most times a delivery waits for what it needs to be read before it
 * counts as an attempt. */
export const SUBNET_CHANGE_LOOKUPS_MAX = 3;

// Account-event alerts (src/alert-events.ts): claimed once a minute. A sweep is
// its own request (/account-events), which the native application's own loop
// makes (src/native-background-loops.ts): no block waits for it.
export const ACCOUNT_EVENT_SWEEP_INTERVAL_MS = 60 * 1000;
/** Longer than a claim may take from its arrival (ALERT_EVENT_CLAIM_MAX_MS),
 * so none is saved after this stopped waiting for it. */
export const ACCOUNT_EVENT_READ_TIMEOUT_MS = 12_000;
/** The most tries at an alert that was refused or never left. */
export const ACCOUNT_EVENT_ATTEMPTS = 3;
/** The most alerts owed before a sweep claims no more until some are gone. */
export const ACCOUNT_EVENT_OWED_MAX = 1000;
/** The most alerts owed to a receiver that does not answer: its newest. */
export const ACCOUNT_EVENT_SILENT_OWED_MAX = 3;
/** An alert owed for longer is given up: another process may have held the
 * lease for hours meanwhile. */
export const ACCOUNT_EVENT_OWED_MAX_AGE_MS = 30 * 60_000;
/** How long a receiver that did not answer is not tried, by how many times in a
 * row that was; the last from then on. Each try holds one of the evaluator's
 * few places until it times out. */
export const ACCOUNT_EVENT_SILENT_WAITS_MS = [
  60_000,
  5 * 60_000,
  15 * 60_000,
] as const;

/** What the account-event sweeps carry from one to the next. The process owns
 * it, not one evaluator: a claim is final, so what the evaluator before a lost
 * lease had claimed is sent by the one after it. */
export interface AccountEventQueue {
  owed: {
    trigger: Trigger;
    payload: Record<string, unknown>;
    attempts: number;
    claimedAt: number;
  }[];
  /** The receivers that did not answer: how many times in a row, and when each
   * is next tried. */
  silent: Map<string, { times: number; until: number }>;
}
export const createAccountEventQueue = (): AccountEventQueue => ({
  owed: [],
  silent: new Map(),
});
/** Where an alert goes: several may share a receiver, and one may be given
 * another. */
const receiverOf = ({ channel, destination }: Trigger) =>
  `${String(channel)} ${String(destination)}`;
/** When a sweep stops starting deliveries. The last one begun may take 3 s to
 * look its name up, ALERT_DELIVERY_TIMEOUT_MS to send and
 * ALERT_TRIGGER_MATCH_WRITEBACK_TIMEOUT_MS to record, and the sweep has
 * ACCOUNT_EVENT_SWEEP_TIMEOUT_MS. */
export const ACCOUNT_EVENT_DELIVERY_BUDGET_MS = 10_000;
/** How long a sweep sends before it records what it has sent so far. */
export const ACCOUNT_EVENT_RECORD_INTERVAL_MS = 2_000;
/** When a sweep is abandoned: under the native evaluator's own limit of 30 s
 * (executionTimeoutMillis). */
export const ACCOUNT_EVENT_SWEEP_TIMEOUT_MS = 25_000;
/** The most bytes of delivery records one write carries, under what the data
 * tier accepts (ALERT_TRIGGER_MAX_BODY_BYTES, 8 KiB). */
const DELIVERY_LOG_BYTES = 8_000;

// The I/O shell around src/alert-delivery.ts's pure request builders --
// constructor-injectable (see AlerterHub below) rather than a hardcoded
// call inside evaluate(), so tests can substitute a spy/failing stub
// without needing a real network, and so a future channel doesn't require
// restructuring evaluate() itself. Telegram/email degrade to a silent
// no-op when their secret isn't provisioned, matching every other optional
// integration's convention in this codebase (never throw for a
// deployment-config gap the caller can't do anything about).
//
// #8375: the Alert Center's per-delivery history record -- what
// writeBackDeliveryLog persists to chain_alert_deliveries. `statusCode` is
// null for every path that never reached a real HTTP response (an
// unrecognized channel, a builder refusing the request, a failed SSRF
// re-check, an unconfigured telegram/email secret); `responseSnippet` is
// only ever populated on a non-2xx response, truncated to
// ALERT_DELIVERY_RESPONSE_SNIPPET_MAX_BYTES.
export interface AlertDeliveryOutcome {
  success: boolean;
  statusCode: number | null;
  responseSnippet: string | null;
  /** Nothing was sent: what the delivery needs could not be read just now. */
  unread?: true;
  /** Nothing was sent: the receiver's name could not be resolved just now. */
  unresolved?: true;
}

// #5023 contract: resolves `true` on a CONFIRMED 2xx delivery, `false` in
// every other resolved case (non-2xx response, a builder returning null,
// an unrecognized channel, or a telegram/email no-op from an unset
// secret). A thrown/rejected fetch (network error, the AbortSignal timeout
// below) is NOT swallowed here -- it propagates as a rejection so
// evaluate()'s own wrapping can distinguish "delivery definitely did not
// succeed" (this function's `false`) from "delivery attempt itself
// failed" (a rejection), though both are treated identically for the
// rate-limit rollback decision.
//
// `onOutcome` (#8375) is an ADDITIVE, optional side channel -- the return
// type stays a plain boolean so every pre-existing caller/test (the #5023
// contract above, evaluate()'s `=== true` rollback check) is byte-for-byte
// unaffected; only evaluate()'s new delivery-log write-back passes it, to
// capture the richer AlertDeliveryOutcome without a second fetch. Never
// called on the rejected-fetch path -- that path never resolves this
// function at all, so evaluate()'s own catch block records that outcome
// instead (see below).
// #8385: resolve a webpush trigger's destination (a push-service endpoint)
// to the crypto material needed to encrypt for that device. Reads through
// the SAME internal service-binding + token pattern refreshTriggers() uses,
// rather than giving this Worker its own database handle.
//
// Returns null where there is none to send to (unprovisioned, pruned device,
// bad shape) and "unread" where the read itself failed and may work later, so
// the caller records a delivery failure instead of throwing into
// ChainFirehoseHub's ingest path.
async function loadPushSubscription(
  env: AlerterHubEnv,
  endpoint: string,
): Promise<PushSubscriptionKeys | null | "unread"> {
  if (!env.DATA_API || !env.ALERT_TRIGGERS_INTERNAL_TOKEN) return null;
  try {
    const upstream = await env.DATA_API.fetch(
      `https://data-api.internal/api/v1/internal/push-subscription?endpoint=${encodeURIComponent(endpoint)}`,
      {
        headers: {
          "x-alert-triggers-internal-token": env.ALERT_TRIGGERS_INTERNAL_TOKEN,
        },
        signal: AbortSignal.timeout(ALERT_TRIGGER_REFRESH_TIMEOUT_MS),
      },
    );
    if (!upstream.ok) return "unread";
    // PARSED, NOT CAST (#11194). The three-field truthiness check this
    // replaced enforced the same rule the schema now declares, but stated it
    // here rather than where the shape is owned -- and it could not tell a
    // response that is not JSON at all (a proxy, an error page) from one
    // carrying no subscription. Both are `null` to this function, which is
    // right, but only one of them was ever intended.
    const parsed = AlerterPushSubscriptionResponseSchema.safeParse(
      await upstream.json().catch(() => null),
    );
    return parsed.success ? (parsed.data.subscription ?? null) : null;
  } catch (error) {
    if (error instanceof AlertNotSentError) throw error;
    return "unread";
  }
}

// #8385 requirement 4: a 404/410 from the push service means the browser
// unsubscribed or the endpoint was purged -- terminal, so the row is pruned
// rather than retried forever (the classic web-push storage leak). Fire and
// forget: pruning is bookkeeping, and its failure must never turn a
// already-recorded delivery outcome into a thrown error.
async function prunePushSubscription(
  env: AlerterHubEnv,
  endpoint: string,
): Promise<void> {
  // Asserted, not guarded. Prune only ever runs after a SUCCESSFUL
  // subscription lookup (loadPushSubscription), which already required both
  // bindings -- so a runtime check here would be an unreachable branch rather
  // than defense. If either were somehow absent, the call below throws and is
  // swallowed by the same catch that already makes this fire-and-forget.
  const internalToken = env.ALERT_TRIGGERS_INTERNAL_TOKEN as string;
  try {
    await env.DATA_API!.fetch(
      "https://data-api.internal/api/v1/internal/push-subscription",
      {
        method: "DELETE",
        headers: {
          "x-alert-triggers-internal-token": internalToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({ endpoint }),
      },
    );
  } catch {
    /* best effort */
  }
}

export async function deliverAlertMatch(
  trigger: Trigger,
  payload: unknown,
  env: AlerterHubEnv,
  fetchFn: typeof fetch = fetch,
  {
    resolveHostnames,
    onOutcome,
    timeoutMillis = ALERT_DELIVERY_TIMEOUT_MS,
  }: {
    resolveHostnames?: (host: string) => Promise<string[]>;
    /** Null where the transport bounds each send itself. */
    timeoutMillis?: number | null;
    onOutcome?: (outcome: AlertDeliveryOutcome) => void;
  } = {},
): Promise<boolean> {
  let request: { url: string; init?: RequestInit } | null | undefined;
  // Trigger's `destination` lives behind its index signature (the shape varies
  // by channel) while every delivery builder below takes it as a concrete
  // string, so this used to be asserted: `trigger as unknown as AlertTrigger`.
  //
  // Checking it changes no OUTCOME -- each builder already guards its own
  // destination (`isPublicWebhookUrl` and its siblings) and returns null, so a
  // trigger without one already declined. What changes is that the type is now
  // true: the cast claimed a string was present, and nothing had established
  // that (#11339). The early return keeps the one decline shape the channels
  // below already use.
  const destination = trigger.destination;
  if (typeof destination !== "string" || destination === "") {
    onOutcome?.({ success: false, statusCode: null, responseSnippet: null });
    return false;
  }
  const alertTrigger: AlertTrigger = {
    id: trigger.id,
    name: trigger.name,
    destination,
  };
  const alertPayload = payload as Record<string, unknown> | null | undefined;
  switch (trigger.channel) {
    case "webhook":
      request = buildWebhookDeliveryRequest(
        alertTrigger,
        alertPayload,
        Date.now(),
      );
      break;
    case "discord":
      request = buildDiscordDeliveryRequest(alertTrigger, alertPayload);
      break;
    case "telegram":
      if (!env.TELEGRAM_BOT_TOKEN) {
        onOutcome?.({
          success: false,
          statusCode: null,
          responseSnippet: null,
        });
        return false;
      }
      request = buildTelegramDeliveryRequest(
        alertTrigger,
        alertPayload,
        env.TELEGRAM_BOT_TOKEN,
      );
      break;
    case "email":
      if (!env.RESEND_API_KEY || !env.RESEND_FROM_ADDRESS) {
        onOutcome?.({
          success: false,
          statusCode: null,
          responseSnippet: null,
        });
        return false;
      }
      request = buildEmailDeliveryRequest(alertTrigger, alertPayload, {
        resendKey: env.RESEND_API_KEY,
        fromAddress: env.RESEND_FROM_ADDRESS,
      });
      break;
    // #8385: the destination is the push-service endpoint; the crypto
    // material lives in watch_push_subscriptions, and the VAPID keypair in
    // Worker secrets. Unprovisioned deploys degrade exactly like telegram/
    // email above (a recorded failure, never a throw).
    case "webpush": {
      if (
        !env.VAPID_PUBLIC_KEY ||
        !env.VAPID_PRIVATE_KEY ||
        !env.VAPID_SUBJECT
      ) {
        onOutcome?.({
          success: false,
          statusCode: null,
          responseSnippet: "webpush is not provisioned on this deployment",
        });
        return false;
      }
      // Goes through the DATA_API service binding, not the injectable
      // fetchFn -- that override exists for the outbound delivery request,
      // which is what tests stub.
      const subscription = await loadPushSubscription(
        env,
        alertTrigger.destination,
      );
      if (subscription === "unread") {
        onOutcome?.({
          success: false,
          statusCode: null,
          responseSnippet: "the device could not be looked up",
          unread: true,
        });
        return false;
      }
      if (!subscription) {
        // The device was pruned (or never existed) -- a terminal state for
        // this trigger, recorded so the Alert Center can show why.
        onOutcome?.({
          success: false,
          statusCode: null,
          responseSnippet: "device expired",
        });
        return false;
      }
      const pushRequest = await buildPushRequest(
        JSON.stringify(
          buildPushNotificationPayload(alertTrigger, alertPayload, Date.now()),
        ),
        subscription,
        {
          publicKey: env.VAPID_PUBLIC_KEY,
          signingKey: env.VAPID_PRIVATE_KEY,
          subject: env.VAPID_SUBJECT,
        },
      );
      request = pushRequest
        ? {
            url: pushRequest.url,
            init: {
              method: "POST",
              headers: pushRequest.headers,
              body: pushRequest.body,
            },
          }
        : null;
      break;
    }
    default:
      onOutcome?.({ success: false, statusCode: null, responseSnippet: null });
      return false;
  }
  // A null request means the builder itself refused (e.g.
  // buildWebhookDeliveryRequest's defense-in-depth URL re-check) --
  // nothing to send.
  if (!request) {
    onOutcome?.({ success: false, statusCode: null, responseSnippet: null });
    return false;
  }
  if (trigger.channel === "webhook") {
    const resolve =
      resolveHostnames ||
      ((host: string) =>
        resolveWebhookHostnamesWithDoh(host, { fetchImpl: fetchFn }));
    let refused: AlertNotSentError | undefined;
    const urlStatus = await resolvedWebhookUrlStatus(request.url, (host) =>
      resolve(host).catch((error: unknown) => {
        if (error instanceof AlertNotSentError) refused = error;
        throw error;
      }),
    );
    // A lookup this process had no place for says nothing about the name.
    if (refused) throw refused;
    if (urlStatus !== "ok") {
      onOutcome?.({
        success: false,
        statusCode: null,
        responseSnippet: null,
        ...(urlStatus === "resolve-error" ? { unresolved: true } : {}),
      });
      return false;
    }
  }

  // The timeout signal is applied HERE, not baked into the pure builders in
  // src/alert-delivery.ts -- AbortSignal.timeout() starts a real wall-clock
  // timer the moment it's constructed, which that module's own header
  // comment promises never happens (no I/O, no timers, fully deterministic
  // for tests).
  const response = await fetchFn(request.url, {
    ...request.init,
    redirect: "manual",
    ...(timeoutMillis === null
      ? {}
      : { signal: AbortSignal.timeout(timeoutMillis) }),
  });
  if (!response.ok) {
    // Never throw for a non-2xx response -- evaluate()'s own wrapping only
    // needs to catch a REJECTED fetch (network/timeout); an HTTP-level
    // failure resolves normally, so it's logged here instead, server-side
    // only, matching this codebase's "log internals, never leak them"
    // convention.
    console.error(
      `alert delivery failed (channel=${trigger.channel}, trigger=${trigger.id}): HTTP ${response.status}`,
    );
    let responseSnippet: string | null = null;
    try {
      responseSnippet = (await response.text()).slice(
        0,
        ALERT_DELIVERY_RESPONSE_SNIPPET_MAX_BYTES,
      );
    } catch {
      // Best-effort -- an unreadable body (already consumed, a stream
      // error) just means no snippet, never a thrown deliverAlertMatch.
    }
    // #8385 requirement 4: 404/410 from a push service is terminal -- the
    // browser unsubscribed or the endpoint was purged. Prune the device and
    // say so in the history, rather than retrying a dead endpoint forever.
    if (
      trigger.channel === "webpush" &&
      isExpiredSubscriptionStatus(response.status)
    ) {
      await prunePushSubscription(env, alertTrigger.destination);
      onOutcome?.({
        success: false,
        statusCode: response.status,
        responseSnippet: "device expired",
      });
      return false;
    }
    onOutcome?.({
      success: false,
      statusCode: response.status,
      responseSnippet,
    });
    return false;
  }
  onOutcome?.({
    success: true,
    statusCode: response.status,
    responseSnippet: null,
  });
  return true;
}

export class AlerterHub implements DurableObject {
  state: AlerterHubState;
  env: AlerterHubEnv;
  deliver: typeof deliverAlertMatch;
  triggers: Trigger[];
  triggersLoadedAt: number;
  metricSnapshot: MetricSnapshot;
  loadingPromise: Promise<void> | null;
  lastDeliveredAt: Map<string, number>;
  changesReadAt: number;
  owedChanges: {
    trigger: Trigger;
    payload: Record<string, unknown>;
    lookups?: number;
  }[];
  sendingChanges: boolean;
  /** Triggers whose delivery the data tier has not recorded yet. */
  unrecorded: string[];
  concurrency: number;
  eventsReadAt: number;
  sweepingEvents: boolean;
  endingSweep: boolean;
  accountEvents: AccountEventQueue;

  constructor(
    state: AlerterHubState,
    env: AlerterHubEnv,
    {
      deliver = deliverAlertMatch,
      concurrency = ALERT_DELIVERY_CONCURRENCY,
      unrecorded = [],
      accountEvents = createAccountEventQueue(),
    }: {
      deliver?: typeof deliverAlertMatch;
      concurrency?: number;
      unrecorded?: string[];
      accountEvents?: AccountEventQueue;
    } = {},
  ) {
    this.state = state;
    this.env = env;
    this.deliver = deliver;
    this.triggers = [];
    this.triggersLoadedAt = 0;
    // #6746/#6747: the cached snapshot condition-type triggers are matched
    // against -- refreshed ALONGSIDE the trigger list (same TTL/timeout
    // budget), never fetched per-event. Starts empty (fails closed: a
    // condition trigger simply never matches until the first successful
    // refresh populates real data), matching triggersLoadedAt's own
    // cold-start convention.
    this.metricSnapshot = emptyMetricSnapshot();
    // Coalesces concurrent evaluate() calls that all find the cache stale
    // into ONE refresh request rather than one per call -- broadcast()
    // fires one /evaluate POST per chain event, and events can arrive
    // faster than a single refresh round-trip completes.
    this.loadingPromise = null;
    // Per-trigger burst rate-limit state (#4984 Part 3's "a burst of
    // matching events... doesn't spam a single subscriber" deliverable).
    // In-memory, not persisted -- a DO reconstruction (hibernation wake,
    // redeploy) resets it, which just means the next match after a
    // reconstruction is never wrongly rate-limited; the opposite failure
    // (permanently under-limiting) would be the unsafe direction here.
    this.lastDeliveredAt = new Map();
    this.changesReadAt = 0;
    this.owedChanges = [];
    this.sendingChanges = false;
    this.unrecorded = unrecorded;
    this.concurrency = concurrency;
    this.eventsReadAt = 0;
    this.sweepingEvents = false;
    this.endingSweep = false;
    this.accountEvents = accountEvents;
  }

  isTriggerCacheStale(): boolean {
    return (
      Date.now() - this.triggersLoadedAt > ALERTER_HUB_TRIGGER_CACHE_TTL_MS
    );
  }

  async ensureTriggersLoaded(): Promise<void> {
    if (!this.isTriggerCacheStale()) return;
    if (!this.loadingPromise) {
      this.loadingPromise = this.refreshTriggers().finally(() => {
        this.loadingPromise = null;
      });
    }
    return this.loadingPromise;
  }

  async refreshTriggers(): Promise<void> {
    if (!this.env.DATA_API || !this.env.ALERT_TRIGGERS_INTERNAL_TOKEN) {
      // Not provisioned on this deployment -- keep whatever was cached
      // before (possibly still empty). Never throw: a cold/unconfigured
      // evaluator must not block ChainFirehoseHub's ingest path, which
      // awaits this indirectly via evaluate().
      return;
    }
    const refreshStartedAt = Date.now();
    try {
      const upstream = await this.env.DATA_API.fetch(
        "https://data-api.internal/api/v1/internal/alert-triggers-active",
        {
          headers: {
            "x-alert-triggers-internal-token":
              this.env.ALERT_TRIGGERS_INTERNAL_TOKEN,
          },
          signal: AbortSignal.timeout(ALERT_TRIGGER_REFRESH_TIMEOUT_MS),
        },
      );
      // #9440: the same silent-stale-cache failure as the catch below, through
      // a different door -- a 500 from DATA_API left the cache untouched and
      // said nothing. Reported identically, since from the hub's side the two
      // are the same event: the refresh did not happen.
      if (!upstream.ok) {
        this.emitTelemetry({
          route: "alerter-hub:trigger-refresh",
          ok: false,
          durationMs: Date.now() - refreshStartedAt,
        });
        return;
      }
      // PARSED, NOT CAST (#11194). `Array.isArray` checked the envelope and
      // nothing checked the ROWS -- so a trigger without an `id` reached the
      // rate-limit map keyed on `undefined`, where it shares one bucket with
      // every other id-less trigger and rate-limits them against each other.
      // Per row, so one malformed trigger costs that trigger rather than the
      // whole refresh.
      const body = AlertTriggersActiveResponseSchema.safeParse(
        await upstream.json(),
      );
      if (body.success) {
        this.triggers = body.data.triggers.flatMap((row) => {
          const parsed = AlertTriggerRowSchema.safeParse(row);
          return parsed.success ? [parsed.data] : [];
        });
        this.triggersLoadedAt = Date.now();
        // #5024: prune any lastDeliveredAt entry for a trigger id that is
        // no longer present in the fresh active-trigger list (deleted or
        // deactivated since the last refresh) -- otherwise a Durable
        // Object that lives across many refresh cycles accumulates one
        // permanently-stale Map entry per retired trigger. One pass,
        // O(active triggers); only runs after a SUCCESSFUL refresh (never
        // on a failed/skipped one, since a stale-but-still-valid cache
        // must not have its rate-limit state pruned against a fetch that
        // didn't actually happen).
        const activeTriggerIds = new Set(this.triggers.map((t) => t.id));
        for (const triggerId of this.lastDeliveredAt.keys()) {
          if (!activeTriggerIds.has(triggerId)) {
            this.lastDeliveredAt.delete(triggerId);
          }
        }
        const receivers = new Set(this.triggers.map(receiverOf));
        for (const receiver of this.accountEvents.silent.keys())
          if (!receivers.has(receiver))
            this.accountEvents.silent.delete(receiver);
      }
    } catch {
      // Best-effort refresh -- keep serving the stale cache rather than
      // throwing out of evaluate(). That degradation is correct and stays.
      //
      // #9440: what was NOT correct is that it was silent. A hub whose trigger
      // cache stops refreshing keeps evaluating every chain event against
      // whatever it last loaded, forever, and looks perfectly healthy doing it
      // -- deliveries still fire, so even the failures-only delivery event
      // stays quiet. Triggers created, edited or deactivated after the failure
      // simply never take effect, and nothing anywhere says so.
      //
      // Naturally bounded to one event per ALERTER_HUB_TRIGGER_CACHE_TTL_MS
      // (5 min) per hub, because that TTL is what gates the refresh attempt --
      // so this cannot scale with chain activity the way a per-evaluation
      // event would.
      this.emitTelemetry({
        route: "alerter-hub:trigger-refresh",
        ok: false,
        durationMs: Date.now() - refreshStartedAt,
      });
    }
    // #6746/#6747: only fetch the metric snapshot when at least one ACTIVE
    // trigger actually has a condition -- the overwhelming common case
    // today is zero (this is a brand-new capability), so this keeps every
    // existing/fixed-field-only deployment's refresh cycle exactly as cheap
    // as it already was: one Postgres round trip, not two, unless a
    // predicate trigger genuinely exists to justify the second one.
    if (
      this.triggers.some(
        (trigger) =>
          trigger.condition && !isSubnetChangeCondition(trigger.condition),
      )
    ) {
      await this.refreshMetricSnapshot();
    }
  }

  async refreshMetricSnapshot(): Promise<void> {
    if (!this.env.DATA_API || !this.env.ALERT_TRIGGERS_INTERNAL_TOKEN) {
      return;
    }
    const refreshStartedAt = Date.now();
    try {
      const upstream = await this.env.DATA_API.fetch(
        "https://data-api.internal/api/v1/internal/alert-triggers-dereg-risk-snapshot",
        {
          headers: {
            "x-alert-triggers-internal-token":
              this.env.ALERT_TRIGGERS_INTERNAL_TOKEN,
          },
          signal: AbortSignal.timeout(ALERT_TRIGGER_REFRESH_TIMEOUT_MS),
        },
      );
      // #9440's lesson, applied to this refresh too. Its sibling
      // (refreshTriggers) reports a non-ok upstream because a refresh that
      // silently does not happen looks exactly like one that had nothing to
      // do. THIS one said nothing at all -- and it is the refresh that is
      // currently failing every time: the route's chain-table reads ran on the
      // box's Postgres and went with it (#9193), so it answers 503 and
      // `metricSnapshot` has been empty since. Every condition trigger has
      // been evaluating against an empty snapshot, fail-closed and silent.
      //
      // Bounded by the same gate the call itself is behind: this only runs
      // when at least one ACTIVE trigger has a condition, so it cannot emit
      // for the (overwhelmingly common) zero-condition deployment.
      if (!upstream.ok) {
        this.emitTelemetry({
          route: "alerter-hub:metric-snapshot-refresh",
          ok: false,
          durationMs: Date.now() - refreshStartedAt,
        });
        return;
      }
      // PARSED, NOT CAST (#11194). Not because the casts were unsafe --
      // buildDeregRiskSnapshot re-validates every field it is handed, so a
      // wrong-typed one already yielded an empty snapshot -- but because
      // "the producer sent nothing" and "the producer sent something this hub
      // could not read" were the same silent empty. They are different faults
      // and only one of them is ours.
      const parsed = AlerterDeregRiskSnapshotResponseSchema.safeParse(
        await upstream.json(),
      );
      if (!parsed.success) {
        this.emitTelemetry({
          route: "alerter-hub:metric-snapshot-refresh",
          ok: false,
          durationMs: Date.now() - refreshStartedAt,
        });
        return;
      }
      this.metricSnapshot = buildDeregRiskSnapshot({
        economicsRows: parsed.data.subnets,
        neuronRows: parsed.data.immune_neurons,
        currentBlock: parsed.data.current_block ?? undefined,
      });
    } catch {
      // Best-effort -- keep serving the stale (or empty) snapshot rather
      // than throwing out of evaluate(); a condition trigger just keeps
      // failing closed against stale data until the next successful
      // refresh, never against a thrown error.
      this.emitTelemetry({
        route: "alerter-hub:metric-snapshot-refresh",
        ok: false,
        durationMs: Date.now() - refreshStartedAt,
      });
    }
  }

  // Pure decision given the CURRENT cache -- exported behavior is really
  // triggerMatchesEvent (src/alert-triggers.ts, already unit-tested);
  // this just applies it across every cached trigger.
  matchingTriggers(payload: unknown): Trigger[] {
    return this.triggers.filter((trigger) =>
      // The parse establishes the evaluator's fields now, rather than this
      // call site asserting them -- AlertTriggerRowSchema names what
      // `evaluatorAlertTriggerView` emits (#11339).
      triggerMatchesEvent(
        {
          ...trigger,
          name: trigger.name,
          tableFilter: trigger.tableFilter ?? null,
          netuid: trigger.netuid ?? null,
          eventKind: trigger.eventKind ?? null,
          account: trigger.account ?? null,
          minAmountTao: trigger.minAmountTao ?? null,
          condition: (trigger.condition ?? null) as AlertConditionInput | null,
          destination: trigger.destination,
        },
        payload as Record<string, unknown> | null | undefined,
        this.metricSnapshot,
      ),
    );
  }

  // #5022: best-effort write-back reporting EVERY matched trigger id (the
  // FULL matched list, not just the ones that clear the burst rate-limit)
  // to workers/data-api.ts's internal match-count route, so
  // chain_alert_triggers.match_count/last_matched_at reflect real values.
  // No-op when DATA_API/ALERT_TRIGGERS_INTERNAL_TOKEN isn't provisioned,
  // matching refreshTriggers()'s own optional-integration convention.
  // Never throws -- called from evaluate() alongside the delivery fan-out
  // via Promise.allSettled, and a write-back failure must never affect
  // evaluate()'s response or reject out of that call.
  async writeBackMatchCounts(triggerIds: string[]): Promise<void> {
    if (
      !this.env.DATA_API ||
      !this.env.ALERT_TRIGGERS_INTERNAL_TOKEN ||
      triggerIds.length === 0
    ) {
      return;
    }
    try {
      const response = await this.env.DATA_API.fetch(
        "https://data-api.internal/api/v1/internal/alert-triggers/matched",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-alert-triggers-internal-token":
              this.env.ALERT_TRIGGERS_INTERNAL_TOKEN,
          },
          body: JSON.stringify({ trigger_ids: triggerIds }),
          signal: AbortSignal.timeout(ALERT_TRIGGER_MATCH_WRITEBACK_TIMEOUT_MS),
        },
      );
      if (!response.ok) {
        console.error(
          `alert match-count write-back failed: HTTP ${response.status}`,
        );
      }
    } catch {
      // Best-effort -- match_count is an analytics aid, not something
      // delivery or rate-limiting logic depends on; losing an increment
      // here (a slow/unreachable DATA_API, a timeout) is fine, an
      // exception propagating out of evaluate() is not.
    }
  }

  // #8375: one write-back call per delivery ATTEMPT (not per match) --
  // records for triggers that never cleared the burst rate-limit are never
  // pushed, matching writeBackMatchCounts' distinction between "matched" and
  // "delivered" above. Same best-effort/never-throws posture as
  // writeBackMatchCounts: delivery history is an observability aid for the
  // Alert Center, not something delivery or rate-limiting logic depends on.
  async writeBackDeliveryLog(
    records: Array<{
      triggerId: string;
      deliveredAt: number;
      success: boolean;
      statusCode: number | null;
      responseSnippet: string | null;
    }>,
  ): Promise<void> {
    if (
      !this.env.DATA_API ||
      !this.env.ALERT_TRIGGERS_INTERNAL_TOKEN ||
      records.length === 0
    ) {
      return;
    }
    const encoder = new TextEncoder();
    let body: string[] = [];
    let bytes = 0;
    const flush = async () => {
      const rows = body;
      body = [];
      bytes = 0;
      await this.postDeliveryLog(`{"records":[${rows.join()}]}`);
    };
    for (const r of records) {
      const row = JSON.stringify({
        trigger_id: r.triggerId,
        delivered_at: r.deliveredAt,
        success: r.success,
        status_code: r.statusCode,
        response_snippet: r.responseSnippet,
      });
      const size = encoder.encode(row).length + 1;
      if (body.length > 0 && bytes + size > DELIVERY_LOG_BYTES) await flush();
      body.push(row);
      bytes += size;
    }
    await flush();
  }

  private async postDeliveryLog(body: string): Promise<void> {
    try {
      const response = await this.env.DATA_API!.fetch(
        "https://data-api.internal/api/v1/internal/alert-triggers/deliveries",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-alert-triggers-internal-token": this.env
              .ALERT_TRIGGERS_INTERNAL_TOKEN as string,
          },
          body,
          signal: AbortSignal.timeout(ALERT_TRIGGER_MATCH_WRITEBACK_TIMEOUT_MS),
        },
      );
      if (!response.ok) {
        console.error(
          `alert delivery-log write-back failed: HTTP ${response.status}`,
        );
      }
    } catch (error) {
      // Best-effort -- see writeBackDeliveryLog's header comment.
      console.error("alert delivery-log write-back failed:", error);
    }
  }

  async evaluate(payload: unknown): Promise<{
    matched: number;
    trigger_ids?: string[];
    delivered?: number;
    rate_limited?: number;
  }> {
    await this.ensureTriggersLoaded();
    const matched = this.matchingTriggers(payload);
    if (matched.length === 0) return { matched: 0 };

    // Every match counts toward the response (an owner querying "did this
    // fire?" wants the true answer), but only NOT-rate-limited matches
    // actually attempt delivery -- coalescing a burst into one delivery
    // per window rather than dropping the burst's own visibility.
    const now = Date.now();
    const toDeliver: Trigger[] = [];
    // #5023: the value each rate-limited-clearing trigger's lastDeliveredAt
    // entry held BEFORE this call's optimistic set below (undefined if it
    // had none) -- kept so a failed delivery can be rolled back to exactly
    // that prior state instead of just guessing "delete it".
    const priorLastDeliveredAt = new Map<string, number | undefined>();
    let rateLimited = 0;
    for (const trigger of matched) {
      const prior = this.lastDeliveredAt.get(trigger.id);
      if (isDeliveryRateLimited(prior, now)) {
        rateLimited += 1;
        continue;
      }
      // Optimistic set BEFORE delivery is attempted -- this protects
      // against a burst of near-simultaneous matches for the SAME trigger
      // (within one evaluate() call, or racing across two evaluate() calls)
      // both queueing a duplicate concurrent delivery attempt. Do NOT
      // remove this: it is rolled back below (not left in place) when the
      // delivery attempt does not actually succeed.
      priorLastDeliveredAt.set(trigger.id, prior);
      this.lastDeliveredAt.set(trigger.id, now);
      toDeliver.push(trigger);
    }

    // #8375: one record per delivery ATTEMPT, appended by the onOutcome
    // callback deliverAlertMatch invokes just before it resolves -- pushed
    // here rather than derived from `succeeded` below so a non-2xx response's
    // status code/snippet survive into the Alert Center's delivery history,
    // not just the boolean rollback decision.
    const deliveryRecords: Array<{
      triggerId: string;
      deliveredAt: number;
      success: boolean;
      statusCode: number | null;
      responseSnippet: string | null;
    }> = [];

    // #5022: the delivery fan-out and the match-count write-back run
    // CONCURRENTLY (Promise.allSettled), never sequentially -- sequencing
    // them would ADD the two latencies together, pushing evaluate()'s own
    // worst case toward ChainFirehoseHub.broadcast()'s
    // ALERTER_HUB_EVALUATE_TIMEOUT_MS ceiling (15s) that wraps this whole
    // call. Neither promise here can reject (each swallows its own
    // failures internally), so allSettled is defensive, not load-bearing.
    const deliveryPromise = mapBounded(
      toDeliver,
      this.concurrency,
      async (trigger: Trigger) => {
        // #5023: capture success/failure instead of relying on the old
        // implicit "resolved == succeeded" convention -- a REJECTED
        // deliver() (network error, delivery timeout) is treated
        // identically to an explicit `false` return for the rollback
        // decision below; either way, a single misbehaving delivery
        // integration must never fail the evaluation response
        // ChainFirehoseHub's broadcast() awaits.
        let succeeded;
        try {
          succeeded =
            (await this.deliver(trigger, payload, this.env, undefined, {
              onOutcome: (outcome) => {
                deliveryRecords.push({
                  triggerId: trigger.id,
                  deliveredAt: now,
                  success: outcome.success,
                  statusCode: outcome.statusCode,
                  responseSnippet: outcome.responseSnippet,
                });
              },
            })) === true;
        } catch {
          succeeded = false;
          // A rejected deliver() (network error, timeout) never reaches
          // deliverAlertMatch's own onOutcome call -- record the same
          // "attempted, no HTTP response" shape here instead, so a
          // hard-failing endpoint still shows up in delivery history.
          deliveryRecords.push({
            triggerId: trigger.id,
            deliveredAt: now,
            success: false,
            statusCode: null,
            responseSnippet: null,
          });
        }
        // #8997: a delivery hub that silently stops delivering is the classic
        // Durable Object failure -- and this class had no telemetry at all.
        //
        // FAILURES ONLY, deliberately. evaluate() runs once per chain event, so
        // a per-evaluation or even per-delivery event would scale with chain
        // activity on a project already ~33x over its PostHog free tier
        // (#9004). A failed delivery is bounded by how often an endpoint is
        // actually broken, which is the thing worth paying to see.
        //
        // Per-delivery outcomes ARE already recorded -- into
        // chain_alert_deliveries on the self-hosted Postgres. That box is
        // decommissioned 2026-08-03, at which point this becomes the only
        // signal rather than a duplicate one.
        if (!succeeded) {
          this.emitTelemetry({
            route: "alerter-hub:deliver",
            ok: false,
            durationMs: Date.now() - now,
          });
        }
        if (succeeded) return;
        // Roll back the optimistic set above: a delivery that did NOT
        // succeed must not consume the rate-limit window, so the VERY NEXT
        // matching event for this trigger retries immediately rather than
        // waiting out the full window.
        const prior = priorLastDeliveredAt.get(trigger.id);
        if (prior === undefined) {
          this.lastDeliveredAt.delete(trigger.id);
        } else {
          this.lastDeliveredAt.set(trigger.id, prior);
        }
      },
    );
    const writebackPromise = this.writeBackMatchCounts(
      matched.map((t) => t.id),
    );
    // Chained onto deliveryPromise (not started concurrently with it, unlike
    // writebackPromise above) -- deliveryRecords is only fully populated
    // once every delivery attempt in the mapBounded fan-out has resolved.
    const deliveryLogPromise = deliveryPromise.then(() =>
      this.writeBackDeliveryLog(deliveryRecords),
    );
    await Promise.allSettled([
      deliveryPromise,
      writebackPromise,
      deliveryLogPromise,
    ]);

    return {
      matched: matched.length,
      trigger_ids: matched.map((t) => t.id),
      delivered: toDeliver.length,
      rate_limited: rateLimited,
    };
  }

  // One step of the subnet-change watch, driven by the block pings: read what
  // is owed, then on the next ping send it. What was sent is remembered by the
  // data tier (src/alert-changes.ts), never here, so a restart between the two
  // steps only reads again.
  async sweepSubnetChanges(
    payload: unknown,
    startedAt = Date.now(),
  ): Promise<void> {
    const table = (payload as { table?: unknown } | null)?.table;
    if (
      table !== "blocks" ||
      !this.env.DATA_API ||
      !this.env.ALERT_TRIGGERS_INTERNAL_TOKEN
    )
      return;
    // One ping sends at a time: a read in the middle of it would find the
    // changes being sent still owed. Nor does it send beside a sweep of the
    // account events, whose places it would only wait for: what is owed goes
    // out with the next block.
    if (this.sendingChanges || this.sweepingEvents) return;
    if (this.owedChanges.length > 0 || this.unrecorded.length > 0) {
      this.sendingChanges = true;
      try {
        await this.deliverSubnetChanges(startedAt);
      } finally {
        this.sendingChanges = false;
      }
      return;
    }
    if (
      Date.now() - this.changesReadAt < SUBNET_CHANGE_SWEEP_INTERVAL_MS ||
      !this.triggers.some((trigger) =>
        isSubnetChangeCondition(trigger.condition),
      )
    )
      return;
    this.changesReadAt = Date.now();
    try {
      const response = await this.env.DATA_API.fetch(
        "https://data-api.internal/api/v1/internal/alert-triggers/changes",
        {
          headers: {
            "x-alert-triggers-internal-token":
              this.env.ALERT_TRIGGERS_INTERNAL_TOKEN,
          },
          signal: AbortSignal.timeout(SUBNET_CHANGE_READ_TIMEOUT_MS),
        },
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const { due } = AlertChangesDueResponseSchema.parse(
        await response.json(),
      );
      // A trigger paused since the list was cached is not in it.
      this.owedChanges = due.flatMap((row) => {
        const trigger = this.triggers.find((one) => one.id === row.trigger_id);
        return trigger ? [{ trigger, payload: subnetChangePayload(row) }] : [];
      });
    } catch (error) {
      console.error("subnet-change watch read failed:", error);
      this.emitTelemetry({
        route: "alerter-hub:subnet-changes",
        ok: false,
        durationMs: Date.now() - this.changesReadAt,
      });
    }
  }

  // The account-event alerts: once a minute claim what is owed, and send it.
  // The claim is final (src/alert-events.ts): what this process still holds
  // when it stops is lost, and never sent twice. What a sweep had no time for
  // waits for the next one. New alerts are claimed all the same, or a slow
  // hour would leave them too old to send.
  async sweepAccountEvents(): Promise<void> {
    if (this.sweepingEvents || this.sendingChanges || this.endingSweep) return;
    this.sweepingEvents = true;
    try {
      const startedAt = Date.now();
      const { owed } = this.accountEvents;
      await this.ensureTriggersLoaded();
      if (!this.endingSweep && owed.length < ACCOUNT_EVENT_OWED_MAX)
        await this.claimAccountEvents();
      if (owed.length > 0) await this.deliverAccountEvents(startedAt);
    } finally {
      this.sweepingEvents = false;
      if (this.endingSweep) this.dropOwedEvents();
    }
  }

  /** The process is stopping: a sweep under way finishes the deliveries it has
   * begun and records them, and begins no more. */
  endSweep(): void {
    this.endingSweep = true;
    if (!this.sweepingEvents) this.dropOwedEvents();
  }

  private dropOwedEvents(): void {
    const alerts = this.accountEvents.owed.splice(0).length;
    if (alerts > 0)
      console.warn(
        JSON.stringify({ event: "account-event-alerts-dropped", alerts }),
      );
  }

  private async claimAccountEvents(): Promise<void> {
    if (
      !this.env.DATA_API ||
      !this.env.ALERT_TRIGGERS_INTERNAL_TOKEN ||
      Date.now() - this.eventsReadAt < ACCOUNT_EVENT_SWEEP_INTERVAL_MS ||
      !this.triggers.some((trigger) =>
        takesAccountEvents({
          condition: trigger.condition,
          tableFilter: trigger.tableFilter ?? null,
          netuid: trigger.netuid ?? null,
          eventKind: trigger.eventKind ?? null,
          account: trigger.account ?? null,
          minAmountTao: trigger.minAmountTao ?? null,
        }),
      )
    )
      return;
    this.eventsReadAt = Date.now();
    try {
      const response = await this.env.DATA_API.fetch(
        "https://data-api.internal/api/v1/internal/alert-triggers/events",
        {
          method: "POST",
          headers: {
            "x-alert-triggers-internal-token":
              this.env.ALERT_TRIGGERS_INTERNAL_TOKEN,
          },
          signal: AbortSignal.timeout(ACCOUNT_EVENT_READ_TIMEOUT_MS),
        },
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const { due } = AlertEventsDueResponseSchema.parse(await response.json());
      const { owed, silent } = this.accountEvents;
      for (const one of due) {
        const receiver = receiverOf(one.trigger);
        // Known to the data tier from before this process: tried, but last.
        if (one.unanswered && !silent.has(receiver))
          silent.set(receiver, { times: 1, until: 0 });
        owed.push({
          trigger: one.trigger,
          payload: accountEventsPayload(one),
          attempts: 0,
          claimedAt: Date.now(),
        });
      }
    } catch (error) {
      console.error("account-event alerts read failed:", error);
      this.emitTelemetry({
        route: "alerter-hub:account-events",
        ok: false,
        durationMs: Date.now() - this.eventsReadAt,
      });
    }
  }

  private async deliverAccountEvents(startedAt: number): Promise<void> {
    const { owed, silent } = this.accountEvents;
    const again: AccountEventQueue["owed"] = [];
    const records: ({
      triggerId: string;
      deliveredAt: number;
    } & AlertDeliveryOutcome)[] = [];
    const matched: string[] = [];
    // Given up, and counted as matched where no try of it was.
    let skipped = 0;
    const skip = ({ trigger, attempts }: AccountEventQueue["owed"][number]) => {
      skipped += 1;
      if (attempts === 0) matched.push(trigger.id);
    };
    /** Not to be tried yet. */
    const waiting = (receiver: string) =>
      Date.now() < (silent.get(receiver)?.until ?? 0);
    // Receivers that answer come first. The others keep a few alerts each, so
    // that what they are owed does not fill the queue and stop the claims.
    const first: AccountEventQueue["owed"] = [];
    const last: AccountEventQueue["owed"] = [];
    const kept = new Map<string, number>();
    for (const one of owed.splice(0).reverse()) {
      const receiver = receiverOf(one.trigger);
      const held = kept.get(receiver) ?? 0;
      if (startedAt - one.claimedAt > ACCOUNT_EVENT_OWED_MAX_AGE_MS) skip(one);
      else if (!silent.has(receiver)) first.unshift(one);
      else if (waiting(receiver) || held >= ACCOUNT_EVENT_SILENT_OWED_MAX)
        skip(one);
      else {
        kept.set(receiver, held + 1);
        last.unshift(one);
      }
    }
    owed.push(...first, ...last);
    // One place stays free for the alerts of the blocks, where there are two.
    const places = Math.max(1, this.concurrency - 1);
    const record = () =>
      Promise.all([
        this.writeBackDeliveryLog(records.splice(0)),
        this.writeBackMatchCounts(matched.splice(0)),
      ]);
    let recordedAt = startedAt;
    // What this process itself did not let begin would not begin next either.
    let refused = false;
    while (
      owed.length > 0 &&
      !refused &&
      !this.endingSweep &&
      Date.now() - startedAt < ACCOUNT_EVENT_DELIVERY_BUDGET_MS
    ) {
      const batch = owed.splice(0, places);
      await mapBounded(batch, places, async (one) => {
        const { trigger, payload } = one;
        // It did not answer the alert before this one.
        if (waiting(receiverOf(trigger))) {
          skip(one);
          return;
        }
        let outcome: AlertDeliveryOutcome = {
          success: false,
          statusCode: null,
          responseSnippet: null,
        };
        let silence = false;
        try {
          await this.deliver(trigger, payload, this.env, undefined, {
            onOutcome: (result) => {
              outcome = result;
            },
          });
        } catch (error) {
          if (error instanceof AlertNotSentError) {
            // No attempt: it stays owed as it was.
            refused = true;
            again.push(one);
            return;
          }
          if (error instanceof AlertUnresolvedError)
            outcome = { ...outcome, unresolved: true };
          else silence = true;
        }
        const attempts = one.attempts + 1;
        // Only what cannot have arrived is sent again: a refusal (429), or what
        // could not be looked up. A 5xx may come from in front of a receiver
        // that took it, and no answer says nothing.
        const receiver = receiverOf(trigger);
        if (
          (outcome.unread ||
            outcome.unresolved ||
            outcome.statusCode === 429) &&
          attempts < ACCOUNT_EVENT_ATTEMPTS
        )
          again.push({ ...one, attempts });
        else if (silence || outcome.unresolved) {
          const times = silent.get(receiver)?.times ?? 0;
          silent.set(receiver, {
            times: times + 1,
            until:
              Date.now() +
              (ACCOUNT_EVENT_SILENT_WAITS_MS[times] ??
                ACCOUNT_EVENT_SILENT_WAITS_MS.at(-1)!),
          });
        }
        if (outcome.statusCode !== null) silent.delete(receiver);
        if (one.attempts === 0) matched.push(trigger.id);
        records.push({
          triggerId: trigger.id,
          deliveredAt: Date.now(),
          ...outcome,
        });
      });
      if (Date.now() - recordedAt >= ACCOUNT_EVENT_RECORD_INTERVAL_MS) {
        await record();
        recordedAt = Date.now();
      }
    }
    owed.push(...again);
    if (skipped > 0)
      console.warn(
        JSON.stringify({
          event: "account-event-alerts-skipped",
          alerts: skipped,
        }),
      );
    await record();
  }

  /** Record what is not recorded yet, then send what is owed, in turn and no
   * more at once than the evaluator may. What this ping has no time for, and
   * what this process did not send, stays owed as it was: only a delivery that
   * left is an attempt. */
  private async deliverSubnetChanges(startedAt: number): Promise<void> {
    await mapBounded(
      this.unrecorded.splice(0),
      this.concurrency,
      (triggerId: string) => this.settleSubnetChange(triggerId, true),
    );
    const records: ({
      triggerId: string;
      deliveredAt: number;
    } & AlertDeliveryOutcome)[] = [];
    const kept: AlerterHub["owedChanges"] = [];
    // One that is kept, or not recorded, ends the ping: what stopped it would
    // stop the next as well, and more sent without a record could all repeat.
    while (
      this.owedChanges.length > 0 &&
      kept.length === 0 &&
      this.unrecorded.length === 0 &&
      Date.now() - startedAt < SUBNET_CHANGE_DELIVERY_BUDGET_MS
    ) {
      const batch = this.owedChanges.splice(0, this.concurrency);
      await mapBounded(batch, this.concurrency, async (owed) => {
        const { trigger, payload, lookups = 0 } = owed;
        let outcome: AlertDeliveryOutcome = {
          success: false,
          statusCode: null,
          responseSnippet: null,
        };
        try {
          await this.deliver(trigger, payload, this.env, undefined, {
            onOutcome: (result) => {
              outcome = result;
            },
          });
        } catch (error) {
          if (error instanceof AlertNotSentError) {
            kept.push(owed);
            return;
          }
          // No response arrived: the outcome above, and another attempt later.
        }
        if (outcome.unread && lookups + 1 < SUBNET_CHANGE_LOOKUPS_MAX) {
          kept.push({ ...owed, lookups: lookups + 1 });
          return;
        }
        await this.settleSubnetChange(trigger.id, outcome.success);
        records.push({
          triggerId: trigger.id,
          deliveredAt: Date.now(),
          ...outcome,
        });
      });
    }
    this.owedChanges.unshift(...kept);
    await Promise.all([
      this.writeBackDeliveryLog(records),
      this.writeBackMatchCounts(
        records.filter((row) => row.success).map((row) => row.triggerId),
      ),
    ]);
  }

  /** Tell the data tier what became of one delivery. Until it is told, the
   * change is owed there. One that was sent is told again before anything else
   * is read or sent, or it would be sent twice; telling it twice changes
   * nothing. One that failed is not: each telling is an attempt, and left
   * untold it is only owed again. */
  private async settleSubnetChange(
    triggerId: string,
    delivered: boolean,
  ): Promise<void> {
    let failure: unknown;
    let final = false;
    try {
      const response = await this.env.DATA_API!.fetch(
        "https://data-api.internal/api/v1/internal/alert-triggers/changes",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-alert-triggers-internal-token": this.env
              .ALERT_TRIGGERS_INTERNAL_TOKEN as string,
          },
          body: JSON.stringify({ trigger_id: triggerId, delivered }),
          signal: AbortSignal.timeout(ALERT_TRIGGER_MATCH_WRITEBACK_TIMEOUT_MS),
        },
      );
      if (response.ok) return;
      failure = new Error(`HTTP ${response.status}`);
      // The data tier will never take this one, and it must not hold the rest.
      final = response.status === 400;
    } catch (error) {
      failure = error;
    }
    if (delivered && !final) this.unrecorded.push(triggerId);
    console.error("subnet-change outcome not recorded:", failure);
  }

  /**
   * Fire-and-forget telemetry. A Durable Object has no ExecutionContext, so
   * this uses DurableObjectState.waitUntil where the runtime provides it and
   * otherwise lets the promise run detached -- never awaited, and never able
   * to fail the evaluation ChainFirehoseHub's broadcast() is waiting on.
   */
  private emitTelemetry(event: {
    route: string;
    ok: boolean;
    durationMs: number;
  }): void {
    try {
      const pending = Promise.resolve(recordUsageEvent(this.env, event)).catch(
        () => false,
      );
      this.state.waitUntil(pending);
    } catch {
      // Telemetry must never surface into the alerting path.
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/evaluate" && request.method === "POST") {
      const startedAt = Date.now();
      let payload: unknown;
      try {
        payload = await request.json();
      } catch {
        return new Response(JSON.stringify({ error: "invalid JSON body" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      // #9440: evaluate() throwing was, until now, entirely unrecorded on
      // BOTH sides of this boundary -- this class imported no exception
      // capture at all, and ChainFirehoseHub's ping swallowed the rejection
      // (workers/chain-firehose-hub.ts). So a hub failing before it reached
      // any delivery produced nothing: not a delivery-failure event (none was
      // attempted), not an exception, nothing. Alerting stopped silently.
      //
      // Rethrown after capture: the caller's own timeout/catch still decides
      // what the firehose does about it, which must not change.
      try {
        const result = await this.evaluate(payload);
        await this.sweepSubnetChanges(payload, startedAt);
        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      } catch (error) {
        await recordExceptionEvent(this.env, {
          error,
          route: "alerter-hub:evaluate",
          errorCode: "internal_error",
        }).catch(() => false);
        throw error;
      }
    }
    if (url.pathname === "/account-events" && request.method === "POST") {
      await this.sweepAccountEvents();
      return new Response(null, { status: 204 });
    }
    return new Response("not found", { status: 404 });
  }
}
