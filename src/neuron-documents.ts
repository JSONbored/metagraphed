// Neuron capture documents: rows grouped into per-shard documents and their
// source wire size. The PostgreSQL writer (pg-neuron-capture.ts) stores them.
import { isIsoDay } from "./iso-date-window.ts";

type Row = Record<string, unknown>;
export type NeuronDocumentFamily =
  "neurons" | "neuron_daily" | "account_position_daily";
export type NeuronCaptureDocument = {
  netuid: number;
  day: string;
  shard: number;
  stamp: number;
  payload: Record<string, Row>;
};
const encoder = new TextEncoder();
const MAX_BYTES = 512 * 1024;

/** Source wire size includes the document wrapper and JSON batch separators. */
export function neuronCaptureDocumentSize(doc: NeuronCaptureDocument): number {
  const size = encoder.encode(JSON.stringify(doc)).length + 1;
  if (size + 2 > MAX_BYTES)
    throw new RangeError("Neuron document exceeds 512 KiB");
  return size;
}

function integer(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

export function groupNeuronDocuments(
  family: NeuronDocumentFamily,
  rows: Row[],
  columns: readonly string[],
): NeuronCaptureDocument[] {
  const groups = new Map<string, NeuronCaptureDocument>();
  for (const row of rows) {
    if (
      !integer(row.netuid) ||
      !integer(row.captured_at) ||
      row.captured_at < 1e12
    )
      throw new TypeError("Invalid neuron capture key or timestamp");
    const position = family === "account_position_daily";
    const key = position ? row.account : row.uid;
    if (position ? typeof key !== "string" : !integer(key))
      throw new TypeError("Invalid neuron member key");
    const memberKey = position
      ? "k" +
        [...encoder.encode(String(key))]
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join("")
          .toUpperCase()
      : String(key);
    const day = family === "neurons" ? "" : row.snapshot_date;
    if (typeof day !== "string" || (family !== "neurons" && !isIsoDay(day)))
      throw new TypeError("Invalid neuron snapshot day");
    const shard = position
      ? [...String(key)].reduce(
          (hash, c) => (hash * 31 + c.charCodeAt(0)) >>> 0,
          0,
        ) % 4
      : Math.floor(Number(key) / 256);
    const id = `${row.netuid}/${day}/${shard}`;
    let doc = groups.get(id);
    if (!doc) {
      doc = {
        netuid: row.netuid,
        day,
        shard,
        stamp: row.captured_at,
        payload: {},
      };
      groups.set(id, doc);
    }
    if (Object.hasOwn(doc.payload, memberKey))
      throw new TypeError("Duplicate neuron member in capture");
    const normalized: Row = {};
    for (const column of columns) {
      const value = row[column] ?? null;
      if (
        value !== null &&
        typeof value !== "string" &&
        typeof value !== "boolean" &&
        !(typeof value === "number" && Number.isFinite(value))
      )
        throw new TypeError("Invalid neuron column value");
      normalized[column] = typeof value === "boolean" ? Number(value) : value;
    }
    doc.payload[memberKey] = normalized;
    doc.stamp = Math.max(doc.stamp, row.captured_at);
  }
  return [...groups.values()];
}
