import { boundedInternalJson, internalJson } from "./internal-json.ts";
// The authenticated internal export entrance: the native export and its sibling
// basket, native-history and dead-letter routes.
import { z } from "zod";
import { timingSafeEqual } from "./webhooks.ts";
import { handleNativeHistoryExport } from "./native-history-export.ts";
import { handleRootBasketExport } from "./root-basket-export.ts";
import { handleSyncDeadLetterExport } from "./sync-dead-letter-export.ts";
import { selectedNativeStateExport } from "./native-state-export.ts";
import { D1_EXPORT_TABLES } from "./d1-export-tables.ts";
import { ISO_DAY } from "./iso-date-window.ts";
const scalar = z.union([z.string().max(2048), z.number().safe()]);
export const RequestSchema = z
  .object({
    table: z.string(),
    kind: z.enum(["schema", "revision", "days", "rows"]),
    columns: z.array(z.string()).min(1).max(64).optional(),
    day: z.string().regex(ISO_DAY).optional(),
    watermark: z.array(z.string()).min(1).max(4).optional(),
    since: z.array(scalar).min(1).max(4).optional(),
    cursor: z.array(scalar).min(1).max(4).optional(),
    revision: z.number().int().nonnegative().safe().optional(),
    revision_scope: z.literal("day").optional(),
    encoding: z.literal("lossless-v1").optional(),
  })
  .strict();
const BOOLEANS = new Set(
  "active validator_permit is_immunity_period found is_set predates_capture enabled previous_enabled registration_allowed commit_reveal_enabled liquid_alpha_enabled subnet_is_active transfers_enabled bonds_reset_enabled user_liquidity_enabled owner_cut_enabled owner_cut_auto_lock_enabled probe_eligible public_safe emission_enabled subtoken_enabled".split(
    " ",
  ),
);
const INTEGER_FIELDS = new Set(
  "netuid uid captured_at updated_at block_number registered_at_block".split(
    " ",
  ),
);
const FLOAT_FIELDS = new Set(
  "rank trust validator_trust consensus incentive dividends emission_tao stake_tao take".split(
    " ",
  ),
);
interface ExportEnv {
  STATE_EXPORT_SECRET?: string;
  ROOT_BASKET_STORE?: unknown;
  NATIVE_STATE_EXPORT?: unknown;
  METAGRAPH_CONTROL?: Pick<KVNamespace, "get" | "list">;
}
export function logicalType(table: string, name: string, type: string): string {
  if (BOOLEANS.has(name)) return "bool";
  // SQLite cannot infer column types for JSON-extract views. Retained rows
  // can contain either numeric JSON strings or numbers, so Arrow needs the
  // same explicit logical types as the original neuron row contract.
  if (["neurons", "neuron_daily", "account_position_daily"].includes(table)) {
    if (INTEGER_FIELDS.has(name)) return "int8";
    if (FLOAT_FIELDS.has(name)) return "float8";
  }
  if (
    table === "compute_declarations" &&
    ["miner", "validator", "unscoped"].includes(name)
  )
    return "jsonb";
  if (name === "shares") return "numeric";
  if (name === "weights_version" || name === "bonds_moving_avg_raw")
    return "int8";
  if (table === "self_health_daily" && name === "day") return "date";
  return type === "INTEGER" ? "int8" : type === "REAL" ? "float8" : "text";
}
export async function handleD1StateExport(
  request: Request,
  env: ExportEnv,
): Promise<Response> {
  const fail = (status: number, error: string) =>
    internalJson({ error }, status);
  if (!env.STATE_EXPORT_SECRET)
    return fail(503, "state export is not provisioned");
  if (
    !timingSafeEqual(
      request.headers.get("x-state-export-token"),
      env.STATE_EXPORT_SECRET,
    )
  )
    return fail(401, "invalid state export credential");
  if (request.method !== "POST") return fail(405, "state export requires POST");
  const inputBody = await boundedInternalJson(request, 8192).catch(() => null);
  if (inputBody && typeof inputBody === "object") {
    const kind = (inputBody as { kind?: unknown }).kind;
    if (kind === "basket") return handleRootBasketExport(inputBody, env);
    if (kind === "native-history")
      return handleNativeHistoryExport(inputBody, env);
    if (kind === "dead-letter")
      return handleSyncDeadLetterExport(inputBody, env);
  }
  try {
    const native = selectedNativeStateExport(env);
    if (native) return await native.export(inputBody);
  } catch {
    return fail(503, "native export unavailable; no snapshot was acknowledged");
  }
  // A malformed request is the caller's error whatever is bound; a valid one
  // has no source but the native export since the D1 export retired.
  const parsed = RequestSchema.safeParse(inputBody);
  if (!parsed.success || !Object.hasOwn(D1_EXPORT_TABLES, parsed.data.table))
    return fail(400, "invalid export request");
  return fail(503, "state export requires the native store");
}
