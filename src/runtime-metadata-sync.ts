// GET and POST /api/v1/internal/runtime-metadata-sync: how each runtime's
// metadata reaches the store (migration 0149). GET names the versions on the
// timeline that have none, oldest first, with the block and hash to read it
// at; POST stores one. The private poller answers both history and each new
// version with the same loop, and authenticates with the state lanes' token.
//
// Nothing the producer says is taken on trust: the block must be the
// timeline's own, the bytes must match their digest and decode, and the
// metadata's own System.Version must name the version posted.
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { RuntimeMetadataSyncSchema } from "../schemas-src/runtime-metadata-sync.ts";
import { loadChainCoreRuntimeHistory } from "./chain-core-runtime.ts";
import {
  compareRuntimes,
  readRuntimeMetadata,
  RUNTIME_COMPARISON_VERSION,
} from "./runtime-metadata.ts";
import {
  selectedRuntimeMetadataStore,
  type RuntimeChangeSummary,
  type RuntimeMetadataStore,
  type RuntimeUpgradeBlock,
} from "./chain-core-runtime-metadata.ts";
import type { RuntimeChange } from "../schemas-src/routes/runtime-versions.ts";
import type { RuntimeMetadataReceiver } from "./runtime-metadata-receiver.ts";
import { timingSafeEqual } from "./webhooks.ts";

/** The newest runtime is under 1 MB raw and compresses about fivefold. */
export const RUNTIME_METADATA_MAX_BODY_BYTES = 4_000_000;
export const RUNTIME_METADATA_MAX_RAW_BYTES = 8_000_000;
/** Comparisons one request finishes: each decodes two runtimes. */
export const RUNTIME_COMPARISONS_PER_REQUEST = 4;
const TOKEN_HEADER = "x-state-snapshot-sync-token";

interface SyncEnv {
  STATE_SNAPSHOT_SYNC_SECRET?: string;
  RUNTIME_METADATA_STORE?: unknown;
  NATIVE_CHAIN_READ_STORE?: unknown;
}

export function summarizeChanges(
  changes: readonly RuntimeChange[],
): RuntimeChangeSummary {
  const counts = { added: 0, removed: 0, changed: 0 };
  for (const { change } of changes) counts[change] += 1;
  const pallets = [...new Set(changes.map((change) => change.pallet))].sort();
  return { counts, pallets };
}

/** Compare every version whose own metadata and whose predecessor's are both
 * stored, and that has no current comparison: a version just stored, the one
 * after it when they arrive out of order, and every one after the comparison
 * itself changes. Returns how many it made, at most `limit`. */
export async function compareStoredRuntimes(
  store: RuntimeMetadataStore,
  upgrades: readonly RuntimeUpgradeBlock[],
  limit = RUNTIME_COMPARISONS_PER_REQUEST,
): Promise<number> {
  const held = new Map(
    (await store.stored()).map((row) => [row.block_number, row]),
  );
  const decode = async (block: number) => {
    const gzip = await store.gzip(block);
    if (!gzip) throw new Error(`runtime metadata of block ${block} is gone`);
    return readRuntimeMetadata(gunzipSync(gzip));
  };
  let made = 0;
  for (let i = 1; i < upgrades.length && made < limit; i += 1) {
    const previous = upgrades[i - 1].block_number;
    const row = held.get(upgrades[i].block_number);
    if (!row || !held.has(previous)) continue;
    if (
      row.compared_block === previous &&
      row.comparison_version === RUNTIME_COMPARISON_VERSION
    )
      continue;
    const changes = compareRuntimes(
      await decode(previous),
      await decode(row.block_number),
    );
    await store.saveComparison(
      row.block_number,
      previous,
      RUNTIME_COMPARISON_VERSION,
      changes,
      summarizeChanges(changes),
    );
    made += 1;
  }
  return made;
}

/** The posted bytes, checked, or the refusal to answer with. */
function admit(text: string):
  | {
      row: ReturnType<typeof RuntimeMetadataSyncSchema.parse>;
      gzip: Buffer;
      bytes: number;
    }
  | [number, string] {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return [400, "body must be JSON"];
  }
  const parsed = RuntimeMetadataSyncSchema.safeParse(body);
  if (!parsed.success) return [400, "body must be one runtime's metadata"];
  const row = parsed.data;
  const gzip = Buffer.from(row.metadata_gzip, "base64");
  let raw: Buffer;
  try {
    raw = gunzipSync(gzip, { maxOutputLength: RUNTIME_METADATA_MAX_RAW_BYTES });
  } catch (error) {
    return error instanceof RangeError
      ? [413, "metadata exceeds the byte limit"]
      : [400, "metadata_gzip must be gzip"];
  }
  if (createHash("sha256").update(raw).digest("hex") !== row.metadata_sha256)
    return [400, "metadata_sha256 does not match the metadata"];
  try {
    const { spec_version } = readRuntimeMetadata(raw);
    if (spec_version !== row.spec_version)
      return [400, `the metadata names spec version ${spec_version}`];
  } catch (error) {
    return [400, `metadata was refused: ${(error as Error).message}`];
  }
  return { row, gzip, bytes: raw.length };
}

export async function handleRuntimeMetadataSync(
  request: Request,
  env: SyncEnv,
  deps: { onError?: (error: unknown) => Promise<unknown> } = {},
): Promise<Response> {
  const fail = (status: number, error: string) =>
    Response.json({ error }, { status });
  const report = async (error: unknown) => {
    await deps.onError?.(error).catch(() => {});
  };
  if (!env.STATE_SNAPSHOT_SYNC_SECRET)
    return fail(503, "runtime metadata sync is not provisioned");
  if (
    !timingSafeEqual(
      request.headers.get(TOKEN_HEADER),
      env.STATE_SNAPSHOT_SYNC_SECRET,
    )
  )
    return fail(401, `provide a valid ${TOKEN_HEADER} header`);
  if (request.method !== "GET" && request.method !== "POST")
    return fail(405, "GET what is missing, or POST one runtime's metadata");
  let store: RuntimeMetadataStore | null;
  try {
    store = selectedRuntimeMetadataStore(env);
  } catch (error) {
    await report(error);
    return fail(503, "runtime metadata store is misconfigured");
  }
  if (!store) return fail(503, "runtime metadata store is unavailable");

  let admitted: Exclude<ReturnType<typeof admit>, [number, string]> | null =
    null;
  if (request.method === "POST") {
    const length = request.headers.get("content-length");
    if (
      length !== null &&
      (!/^\d+$/.test(length) ||
        Number(length) > RUNTIME_METADATA_MAX_BODY_BYTES)
    )
      return fail(413, "body exceeds the byte limit");
    const text = await request.text().catch(() => null);
    if (text === null) return fail(400, "body must be one runtime's metadata");
    if (Buffer.byteLength(text) > RUNTIME_METADATA_MAX_BODY_BYTES)
      return fail(413, "body exceeds the byte limit");
    const result = admit(text);
    if (Array.isArray(result)) return fail(...result);
    admitted = result;
  }

  try {
    const history = await loadChainCoreRuntimeHistory(env);
    if (!history) return fail(503, "the runtime timeline is unavailable");
    const upgrades = await store.upgradeBlocks(history.transitions);
    let answer: Record<string, unknown> | null = null;
    if (admitted) {
      const { row, gzip, bytes } = admitted;
      if (
        !upgrades.some(
          (upgrade) =>
            upgrade.spec_version === row.spec_version &&
            upgrade.block_number === row.block_number &&
            upgrade.block_hash === row.block_hash,
        )
      )
        return fail(409, "that version did not go live at that block");
      const outcome = await store.write(row, gzip, bytes);
      if (outcome === "conflict")
        return fail(409, "other metadata is already stored for that block");
      answer =
        outcome === "written"
          ? { ok: true, written: 1 }
          : { ok: true, written: 0, already_applied: true };
    }
    // A GET finishes what an interrupted POST left, and redoes comparisons
    // made by an older RUNTIME_COMPARISON_VERSION. A failure here costs a
    // comparison until the next request, never the bytes already stored.
    await compareStoredRuntimes(store, upgrades).catch(report);
    if (answer) return Response.json(answer);
    const held = new Set((await store.stored()).map((r) => r.block_number));
    const missing = upgrades.filter((u) => !held.has(u.block_number));
    return Response.json(
      {
        ok: true,
        total: upgrades.length,
        stored: upgrades.length - missing.length,
        missing,
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    await report(error);
    return fail(503, "runtime metadata was not stored or read; retry");
  }
}

/** What the native process binds for the data role's route. */
export const runtimeMetadataReceiver: RuntimeMetadataReceiver = Object.freeze({
  receive: (
    request: Request,
    env: unknown,
    deps: { onError?: (error: unknown) => Promise<unknown> },
  ) => handleRuntimeMetadataSync(request, env as SyncEnv, deps),
});
