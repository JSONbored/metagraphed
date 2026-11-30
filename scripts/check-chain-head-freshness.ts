import { fileURLToPath } from "node:url";
import { formatDuration } from "./check-publish-freshness.ts";

// Scheduled staleness alarm for the chain core's head.
//
// Every block, extrinsic, event and account read now answers from the chain
// core in PostgreSQL, and the lakehouse archive that the retired table and lane
// checks watched receives nothing new. What can still go quietly stale is the
// chain core itself: if its producer stops, every history route keeps
// answering 200 from a frozen head, exactly the shape the lakehouse check was
// written for (#11048).
//
// This reads the same signal a visitor sees -- the newest block on the live
// public block feed -- so it cannot pass while the public surface is stale,
// and it needs no secrets.

const DEFAULT_API_BASE = "https://api.metagraph.sh";
// Subtensor produces a block every 12s, so 30 minutes is ~150 missed blocks:
// far past a producer restart or a deploy, so a red run means the head stopped.
const DEFAULT_MAX_AGE_MINUTES = 30;
const FETCH_ATTEMPTS = 3;
const RETRY_DELAY_MS = 30_000;

export type HeadFreshnessVerdict =
  | { status: "fresh"; ageMs: number; blockNumber: number; observedAt: string }
  | {
      status: "stale";
      ageMs: number;
      blockNumber: number;
      observedAt: string;
      maxAgeMs: number;
    }
  | { status: "unknown"; reason: string };

/**
 * The newest block of a `/api/v1/blocks?limit=1` body, or why there is none.
 * An empty page is not a fresh head: a degraded feed answers a schema-stable
 * empty card, which must read as unknown, never as healthy.
 */
export function newestBlock(
  body: unknown,
): { blockNumber: unknown; observedAt: unknown } | { reason: string } {
  const blocks = (body as { data?: { blocks?: unknown } } | null)?.data?.blocks;
  if (!Array.isArray(blocks)) {
    return { reason: "the block feed carries no blocks array" };
  }
  const head = blocks[0] as
    { block_number?: unknown; observed_at?: unknown } | undefined;
  if (!head || typeof head !== "object") {
    return { reason: "the block feed is empty" };
  }
  return { blockNumber: head.block_number, observedAt: head.observed_at };
}

/**
 * Pure threshold decision, split out from any I/O so the boundary is directly
 * testable. Age exactly at the threshold is FRESH.
 */
export function evaluateHeadFreshness({
  blockNumber,
  observedAt,
  now,
  maxAgeMs,
}: {
  blockNumber: unknown;
  observedAt: unknown;
  now: number;
  maxAgeMs: number;
}): HeadFreshnessVerdict {
  if (!Number.isSafeInteger(blockNumber) || (blockNumber as number) < 0) {
    return { status: "unknown", reason: "the newest block has no number" };
  }
  if (typeof observedAt !== "string" || !observedAt.trim()) {
    return { status: "unknown", reason: "the newest block has no observed_at" };
  }
  const observedMs = Date.parse(observedAt);
  if (!Number.isFinite(observedMs)) {
    return {
      status: "unknown",
      reason: `unparseable observed_at: ${observedAt}`,
    };
  }
  // A block from the future is a clock or decode fault, not freshness.
  if (observedMs > now + 60_000) {
    return {
      status: "unknown",
      reason: `observed_at is in the future: ${observedAt}`,
    };
  }
  const ageMs = Math.max(0, now - observedMs);
  const head = { ageMs, blockNumber: blockNumber as number, observedAt };
  return ageMs > maxAgeMs
    ? { status: "stale", ...head, maxAgeMs }
    : { status: "fresh", ...head };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A transient fetch failure is not staleness: retry before reporting. */
async function readFeed(
  url: string,
): Promise<{ body: unknown } | { error: string }> {
  let lastError = "unknown error";
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: { "user-agent": "metagraphed-chain-head-check" },
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) return { body: await res.json() };
      lastError = `HTTP ${res.status}`;
    } catch (error) {
      lastError = String((error as Error)?.message || error).slice(0, 200);
    }
    if (attempt < FETCH_ATTEMPTS) {
      console.error(
        `chain head check: attempt ${attempt}/${FETCH_ATTEMPTS} failed (${lastError}) — retrying`,
      );
      await sleep(RETRY_DELAY_MS);
    }
  }
  return { error: lastError };
}

async function main(): Promise<void> {
  const apiBase = process.env.METAGRAPH_API_BASE || DEFAULT_API_BASE;
  const maxAgeMinutes =
    Number(process.env.METAGRAPH_MAX_HEAD_AGE_MINUTES) ||
    DEFAULT_MAX_AGE_MINUTES;
  const maxAgeMs = maxAgeMinutes * 60_000;
  const url = `${apiBase}/api/v1/blocks?limit=1`;

  const read = await readFeed(url);
  if ("error" in read) {
    console.error(
      `::error::Could not read the chain head from ${url} after ${FETCH_ATTEMPTS} attempts: ${read.error}`,
    );
    process.exit(1);
  }
  const head = newestBlock(read.body);
  const verdict =
    "reason" in head
      ? ({ status: "unknown", reason: head.reason } as const)
      : evaluateHeadFreshness({ ...head, now: Date.now(), maxAgeMs });

  if (verdict.status === "fresh") {
    console.log(
      `Chain head is fresh: block ${verdict.blockNumber} at ${verdict.observedAt}, ${formatDuration(verdict.ageMs)} old (threshold ${maxAgeMinutes}m).`,
    );
    return;
  }
  if (verdict.status === "unknown") {
    console.error(
      `::error::Chain head freshness is unknown — ${verdict.reason}.`,
    );
    process.exit(1);
  }
  console.error(
    `::error::Chain head is STALE: block ${verdict.blockNumber} at ${verdict.observedAt} is ` +
      `${formatDuration(verdict.ageMs)} old, past the ${maxAgeMinutes}m threshold. ` +
      `The chain core's producer has stopped writing new blocks; every history route is answering from a frozen head.`,
  );
  process.exit(1);
}

// Run only as a script, so tests can import the pure helpers above.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
