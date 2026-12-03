// The text a `?::jsonb` parameter carries, for a writer whose rows hold
// strings the chain controls (identities, subnet identities, commitment
// fields, decoded storage values).
//
// PostgreSQL's jsonb input refuses `\u0000` anywhere in the document
// ("unsupported Unicode escape sequence: \u0000 cannot be converted to text"),
// and no text column can hold U+0000 either, so one on-chain string carrying a
// NUL failed the whole statement and every row batched with it (the identities
// upsert on 2026-12-03, a `discord` value opening with one). It refuses a lone
// UTF-16 surrogate escape the same way. So every string crosses with its NULs
// removed and any lone surrogate as U+FFFD: the only forms PostgreSQL can
// store, and the same on every capture, so neither reads as a change. Object
// keys are the writers' own column and type names, never chain text.

const NUL = "\u0000";

const storable = (_key: string, value: unknown): unknown =>
  typeof value === "string" ? value.replaceAll(NUL, "").toWellFormed() : value;

/** `JSON.stringify(value)` with every string's NULs removed and its lone
 * surrogates replaced. */
export function jsonbParam(value: unknown): string {
  return JSON.stringify(value, storable);
}
