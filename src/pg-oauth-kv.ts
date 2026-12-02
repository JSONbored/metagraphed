// The OAuth provider's KV on typed tables
// (migrations/postgres/0084_webhook_and_oauth_provider_tables.sql).
//
// @cloudflare/workers-oauth-provider keeps its state through a KV binding, in
// three key forms it reads, writes and lists:
//
//   client:<client id>                     app.oauth_provider_clients
//   grant:<user id>:<grant id>             app.oauth_provider_grants
//   token:<user id>:<grant id>:<token id>  app.oauth_provider_tokens
//
// This is that binding over the three tables: the key's parts are the
// columns, the provider's JSON value is stored whole as jsonb, and the expiry
// it asks for is `expires_at`. The provider's crypto, value formats and expiry
// rules stay its own; it cannot tell this binding from the KV it was written
// for, with two differences no provider path depends on: a value reads back
// as jsonb renders it (the same JSON value, not the same bytes), and a list
// walks a family in its primary key's order. Every other key -- the
// provider's replay markers -- stays in the generic namespace (src/pg-kv.ts),
// whose rows both images read.
//
// A key of one of the three forms that no row could hold (an empty part, a
// user id with a colon, which the token format forbids, or a NUL, which text
// cannot hold -- a client id or a token a caller sends may carry one) reads as
// absent and is refused on write. A list whose prefix would span two families
// is refused: the provider lists only within one.
import { Buffer } from "node:buffer";
import type { AppKv } from "./app-kv-types.ts";
import { createPgKv, type PgKvRuntime } from "./pg-kv.ts";

export const OAUTH_PROVIDER_NAMESPACE = "oauth-provider";

type Representation = "text" | "json" | "arrayBuffer" | "stream";

type KeyColumn = "client_id" | "user_id" | "grant_id" | "token_id";

interface Family {
  prefix: string;
  table: string;
  columns: readonly KeyColumn[];
}

/** One listed row: its family's key columns and its expiry in epoch
 * seconds (bigint, a string where it exceeds a safe number). */
type ListedRow = Partial<Record<KeyColumn, string>> & {
  expiration: number | string | null;
};

const FAMILIES: readonly Family[] = [
  {
    prefix: "client:",
    table: "app.oauth_provider_clients",
    columns: ["client_id"],
  },
  {
    prefix: "grant:",
    table: "app.oauth_provider_grants",
    columns: ["user_id", "grant_id"],
  },
  {
    prefix: "token:",
    table: "app.oauth_provider_tokens",
    columns: ["user_id", "grant_id", "token_id"],
  },
];

const MAX_KEY_BYTES = 512;
const MAX_LIST_KEYS = 1000;
const LIVE = "(expires_at IS NULL OR expires_at > to_timestamp(?))";

/** The same key contract as the generic namespace (src/pg-kv.ts). */
function checkedKey(key: string): string {
  if (typeof key !== "string") throw new TypeError("KV key must be text");
  const bytes = Buffer.from(key, "utf8");
  if (
    bytes.length === 0 ||
    bytes.length > MAX_KEY_BYTES ||
    bytes.toString("utf8") !== key
  )
    throw new RangeError("KV key exceeds its UTF-8 contract");
  return key;
}

/** A family's key split into its columns' values. A client id is the whole
 * rest of the key (a metadata-document client id is a URL); a grant's and a
 * token's parts are colon-separated and never empty. */
function partsOf(family: Family, rest: string): string[] | null {
  if (rest.includes("\0")) return null;
  if (family.columns.length === 1) return rest === "" ? null : [rest];
  const parts = rest.split(":");
  return parts.length === family.columns.length && parts.every(Boolean)
    ? parts
    : null;
}

type Located =
  | { kind: "typed"; family: Family; parts: string[] }
  | { kind: "unheld" }
  | { kind: "generic" };

function locate(key: string): Located {
  const family = FAMILIES.find((candidate) => key.startsWith(candidate.prefix));
  if (!family) return { kind: "generic" };
  const parts = partsOf(family, key.slice(family.prefix.length));
  return parts ? { kind: "typed", family, parts } : { kind: "unheld" };
}

const keyWhere = (family: Family) =>
  family.columns.map((column) => `${column} = ?`).join(" AND ");

function representationOf(selected: unknown): Representation {
  const representation =
    typeof selected === "string"
      ? selected
      : ((selected as { type?: string } | undefined)?.type ?? "text");
  if (!["text", "json", "arrayBuffer", "stream"].includes(representation))
    throw new TypeError("Unsupported KV representation");
  return representation as Representation;
}

function represent(text: string, representation: Representation): unknown {
  if (representation === "text") return text;
  if (representation === "json") return JSON.parse(text);
  const bytes = new TextEncoder().encode(text);
  if (representation === "arrayBuffer") return bytes.buffer;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/** The expiry a put asks for, in epoch seconds, on the generic namespace's
 * rules: one of an absolute second or a TTL of at least a minute, and in the
 * future. */
function expiryOf(
  settings: { expiration?: number; expirationTtl?: number },
  current: number,
): number | null {
  if (settings.expiration !== undefined && settings.expirationTtl !== undefined)
    throw new TypeError("KV expiry options are mutually exclusive");
  if (
    settings.expirationTtl !== undefined &&
    (!Number.isSafeInteger(settings.expirationTtl) ||
      settings.expirationTtl < 60)
  )
    throw new RangeError("KV TTL must be at least 60 whole seconds");
  const expiry =
    settings.expiration ??
    (settings.expirationTtl === undefined
      ? null
      : current + settings.expirationTtl);
  if (expiry !== null && (!Number.isSafeInteger(expiry) || expiry <= current))
    throw new RangeError("KV expiry must be a future second");
  return expiry;
}

function encodeCursor(family: Family, prefix: string, last: string[]): string {
  return Buffer.from(JSON.stringify([1, family.prefix, prefix, last])).toString(
    "base64url",
  );
}

function decodeCursor(raw: string, family: Family, prefix: string): string[] {
  if (
    raw.length > 8192 ||
    !/^[A-Za-z0-9_-]+$/.test(raw) ||
    Buffer.from(raw, "base64url").toString("base64url") !== raw
  )
    throw new TypeError("Invalid KV cursor");
  let cursor: unknown;
  try {
    cursor = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new TypeError("Invalid KV cursor");
  }
  if (
    !Array.isArray(cursor) ||
    cursor.length !== 4 ||
    cursor[0] !== 1 ||
    cursor[1] !== family.prefix ||
    cursor[2] !== prefix ||
    !Array.isArray(cursor[3]) ||
    cursor[3].length !== family.columns.length ||
    !cursor[3].every((part) => typeof part === "string")
  )
    throw new TypeError("KV cursor scope differs");
  return cursor[3] as string[];
}

/**
 * A list prefix within one family as a filter on its columns: each whole
 * colon-separated part fixes its column, and the last, partial part is a
 * prefix of the next one. A prefix with more parts than the family has
 * matches nothing.
 */
function prefixFilter(
  family: Family,
  rest: string,
): { where: string[]; values: string[] } | null {
  const parts = family.columns.length === 1 ? [rest] : rest.split(":");
  if (parts.length > family.columns.length || rest.includes("\0")) return null;
  const where: string[] = [];
  const values: string[] = [];
  parts.forEach((part, index) => {
    const column = family.columns[index]!;
    if (index < parts.length - 1) {
      where.push(`${column} = ?`);
      values.push(part);
    } else if (part !== "") {
      where.push(`starts_with(${column}, ?)`);
      values.push(part);
    }
  });
  return { where, values };
}

/** The provider's KV over the typed tables, with every other key on the
 * generic namespace. `runtime` is a pool or one transaction's lease. */
export function createPgOAuthKv(
  runtime: PgKvRuntime,
  options: { now?: () => number } = {},
): AppKv {
  const generic = createPgKv(runtime, OAUTH_PROVIDER_NAMESPACE, {
    ...(options.now ? { now: options.now } : {}),
  });
  const seconds = () => Math.floor((options.now ?? Date.now)() / 1000);
  const db = runtime.producer;

  const get = (async (key: string, selected?: unknown) => {
    const located = locate(checkedKey(key));
    if (located.kind === "generic") return generic.get(key, selected as "text");
    const representation = representationOf(selected);
    if (located.kind === "unheld") return null;
    const { family, parts } = located;
    const row = await db.first<{ value: string }>(
      `SELECT value::text AS value FROM ${family.table} WHERE ${keyWhere(family)} AND ${LIVE}`,
      [...parts, seconds()],
    );
    return row === null ? null : represent(row.value, representation);
  }) as AppKv["get"];

  return {
    get,
    async put(key, value, settings = {}) {
      const located = locate(checkedKey(key));
      if (located.kind === "generic") return generic.put(key, value, settings);
      if (located.kind === "unheld")
        throw new TypeError(
          "OAuth provider key names no client, grant or token a table can hold",
        );
      if (typeof value !== "string")
        throw new TypeError("OAuth provider values are JSON text");
      if (settings.metadata !== undefined)
        throw new TypeError("OAuth provider records carry no metadata");
      const { family, parts } = located;
      const expiry = expiryOf(settings, seconds());
      const placeholders = family.columns.map(() => "?").join(", ");
      await db.run(
        `INSERT INTO ${family.table} (${family.columns.join(", ")}, value, expires_at) ` +
          `VALUES (${placeholders}, ?::jsonb, to_timestamp(?)) ` +
          `ON CONFLICT (${family.columns.join(", ")}) DO UPDATE SET ` +
          "value = excluded.value, expires_at = excluded.expires_at",
        [...parts, value, expiry],
      );
    },
    async delete(key) {
      const located = locate(checkedKey(key));
      if (located.kind === "generic") return generic.delete(key);
      if (located.kind === "unheld") return;
      await db.run(
        `DELETE FROM ${located.family.table} WHERE ${keyWhere(located.family)}`,
        located.parts,
      );
    },
    async consume(key) {
      const located = locate(checkedKey(key));
      if (located.kind === "generic") return generic.consume!(key);
      if (located.kind === "unheld") return null;
      const { family, parts } = located;
      // One statement reads and removes a live row, so two consumers cannot
      // both have it; an expired row is left as it was, as the generic
      // namespace leaves it.
      const row = await db.first<{ value: string }>(
        `DELETE FROM ${family.table} WHERE ${keyWhere(family)} AND ${LIVE} RETURNING value::text AS value`,
        [...parts, seconds()],
      );
      return row?.value ?? null;
    },
    async list(settings = {}) {
      const prefix = settings.prefix ?? "";
      if (typeof prefix !== "string")
        throw new TypeError("KV prefix must be text");
      const family = FAMILIES.find((candidate) =>
        prefix.startsWith(candidate.prefix),
      );
      if (!family) {
        if (FAMILIES.some((candidate) => candidate.prefix.startsWith(prefix)))
          throw new TypeError(
            "OAuth provider list prefix spans more than one key family",
          );
        return generic.list(settings);
      }
      const limit = settings.limit ?? MAX_LIST_KEYS;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_KEYS)
        throw new RangeError("Invalid KV list limit");
      const filter = prefixFilter(family, prefix.slice(family.prefix.length));
      if (!filter) return { keys: [], list_complete: true };
      const where = [...filter.where, LIVE];
      const values: unknown[] = [...filter.values, seconds()];
      if (settings.cursor) {
        const after = decodeCursor(settings.cursor, family, prefix);
        where.push(
          `(${family.columns.join(", ")}) > (${family.columns.map(() => "?").join(", ")})`,
        );
        values.push(...after);
      }
      const rows = await db.query<ListedRow>(
        `SELECT ${family.columns.join(", ")}, extract(epoch FROM expires_at)::bigint AS expiration ` +
          `FROM ${family.table} WHERE ${where.join(" AND ")} ` +
          `ORDER BY ${family.columns.join(", ")} LIMIT ?`,
        [...values, limit + 1],
      );
      const selected = rows.slice(0, limit);
      const complete = rows.length <= limit;
      const partsOfRow = (row: ListedRow) =>
        family.columns.map((column) => String(row[column]));
      return {
        keys: selected.map((row) => ({
          name: family.prefix + partsOfRow(row).join(":"),
          ...(row.expiration === null
            ? {}
            : { expiration: Number(row.expiration) }),
        })),
        list_complete: complete,
        ...(complete
          ? {}
          : {
              cursor: encodeCursor(
                family,
                prefix,
                partsOfRow(selected.at(-1)!),
              ),
            }),
      };
    },
  };
}
