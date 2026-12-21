// POST /api/v1/internal/market-sync/{family}: the write path for a producer's
// market samples at a past block (schemas-src/market-sync.ts): each subnet's
// pool, the chain-wide sample and every validator's basket fund; and
// GET /api/v1/internal/market-sync/{pool-samples,basket-samples}: the sampled
// range, so the producer knows where each of its walks continues. The
// private poller walks an archive node backward from the oldest sample; the
// gamma capture writes the head. The route authenticates with the producer's
// state-snapshot token.
import {
  MARKET_SYNC_FAMILIES,
  MarketSyncSchema,
  type MarketSyncFamily,
} from "../schemas-src/market-sync.ts";
import { selectedMarketStore } from "./market-store.ts";
import { decodeSs58 } from "./ss58.ts";
import { timingSafeEqual } from "./webhooks.ts";

/** A whole sample of about 130 subnets is about 250 KB; room to spare. */
export const MARKET_SYNC_MAX_BYTES = 4_000_000;
const TOKEN_HEADER = "x-state-snapshot-sync-token";
const PATH = /^\/api\/v1\/internal\/market-sync\/([a-z-]+)$/;

interface SyncEnv {
  STATE_SNAPSHOT_SYNC_SECRET?: string;
  MARKET_STORE?: unknown;
}

/** The family a path names, or null when it is not this route's. */
export function marketSyncFamily(pathname: string): string | null {
  return PATH.exec(pathname)?.[1] ?? null;
}

function isFamily(value: string): value is MarketSyncFamily {
  return (MARKET_SYNC_FAMILIES as readonly string[]).includes(value);
}

export async function handleMarketSync(
  request: Request,
  env: SyncEnv,
  family: string,
  deps: { onError?: (error: unknown) => Promise<unknown> } = {},
): Promise<Response> {
  const fail = (status: number, error: string) =>
    Response.json({ error }, { status });
  if (!isFamily(family)) return fail(404, "unknown market sync family");
  if (!env.STATE_SNAPSHOT_SYNC_SECRET)
    return fail(503, "market sync is not provisioned");
  if (
    !timingSafeEqual(
      request.headers.get(TOKEN_HEADER),
      env.STATE_SNAPSHOT_SYNC_SECRET,
    )
  )
    return fail(401, `provide a valid ${TOKEN_HEADER} header`);
  let store;
  try {
    store = selectedMarketStore(env);
  } catch (error) {
    await deps.onError?.(error).catch(() => {});
    return fail(503, "market store is misconfigured");
  }
  if (!store) return fail(503, "market store is unavailable");
  if (request.method === "GET") {
    try {
      if (family === "chain-samples")
        return Response.json({
          ok: true,
          missing: await store.missingChainMarks(),
        });
      return Response.json({
        ok: true,
        ...(await store.sampledRange(
          family === "basket-samples" ? "basket_samples" : "pool_samples",
        )),
      });
    } catch (error) {
      await deps.onError?.(error).catch(() => {});
      return fail(503, "the sampled range could not be read");
    }
  }
  if (request.method !== "POST") return fail(405, "POST a sample, or GET");
  const length = request.headers.get("content-length");
  if (
    length !== null &&
    (!/^\d+$/.test(length) || Number(length) > MARKET_SYNC_MAX_BYTES)
  )
    return fail(413, "market sample exceeds the byte limit");
  const text = await request.text().catch(() => null);
  if (text === null) return fail(400, "body must be one market sample");
  if (new TextEncoder().encode(text).byteLength > MARKET_SYNC_MAX_BYTES)
    return fail(413, "market sample exceeds the byte limit");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return fail(400, "body must be JSON");
  }
  const parsed = MarketSyncSchema.safeParse(body);
  if (!parsed.success || parsed.data.family !== family)
    return fail(400, `body must be one ${family} sample`);
  const sample = parsed.data;
  // The pattern admits base58 of the right length; the store keys a fund by
  // its decoded account, so one that does not decode is the request's fault.
  if (
    sample.family === "basket-samples" &&
    sample.rows.some((row) => !decodeSs58(row.hotkey))
  )
    return fail(400, "every basket-samples hotkey must be an SS58 account");
  try {
    if ("fill_missing" in sample) {
      const result = await store.fillChainMarks(sample);
      if (result === "conflict")
        return fail(409, "the archived observation does not match");
      return Response.json(
        result === "filled"
          ? { ok: true, written: 1 }
          : { ok: true, written: 0, already_applied: true },
      );
    }
    const written =
      sample.family === "pool-samples"
        ? await store.writePoolSamples(
            sample.block_number,
            sample.observed_at,
            sample.rows,
          )
        : sample.family === "basket-samples"
          ? await store.writeBasketSamples(
              sample.block_number,
              sample.observed_at,
              sample.rows,
            )
          : Number(
              await store.writeChainSample(
                sample.block_number,
                sample.observed_at,
                { ...sample.sample, block_hash: sample.block_hash },
              ),
            );
    return Response.json({ ok: true, written });
  } catch (error) {
    await deps.onError?.(error).catch(() => {});
    return fail(503, "market sample was not written; retry the same read");
  }
}
