// The archive's account postings (ADR 0032): for each sealed partition, which
// row groups of its account_events parts hold each account, event kind and
// subnet, and each account's totals per kind and subnet. The rows stay in the
// archive's own Parquet, once; a reader range-reads only the row groups a
// selector's postings name, newest first.
//
// A partition's postings are 4,096 shards by the first three hex digits of a
// token's SHA-256, each gzipped JSON, packed into one object whose manifest
// holds every shard's offset and the parts the row groups belong to.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  ArchiveAccountPostingShardSchema,
  type ArchiveAccountPostingTotal,
} from "../schemas-src/artifacts/archive-account-index.ts";

export const POSTING_SHARDS = 4096;
/** Rows a sealed part's row group holds (src/archive-history-sealer.ts). */
export const POSTING_GROUP_ROWS = 512;
/** Row groups a part can hold: 65,536 rows / 512. */
export const POSTING_GROUPS_PER_PART = 128;

/** What a token names: an account as hotkey, as coldkey or as either, an
 * event kind, a subnet; and (version 2) a hotkey's or a coldkey's events of
 * one kind, and one kind's events in one subnet. */
export type PostingSide = "h" | "c" | "a" | "k" | "n" | "H" | "C" | "K";

/** The postings version this build writes, and its path segment. */
export const POSTINGS_VERSION = 2;
export const POSTINGS_PATH = `postings-v${POSTINGS_VERSION}`;

export const postingKey = (side: PostingSide, value: string | number) =>
  createHash("sha256").update(`${side}:${value}`).digest("hex");

export const postingShard = (key: string) =>
  Number.parseInt(key.slice(0, 3), 16);

/** A row group's id within its partition: its part's ordinal, then its group
 * within the part. */
export const postingGroupId = (part: number, group: number) =>
  part * POSTING_GROUPS_PER_PART + group;

/** One account's totals for one (kind, subnet), as the account readers fold
 * them (src/history-account-feed-groups.ts). */
export type PostingTotal = ArchiveAccountPostingTotal;

/** One token's entry: its row groups, ascending, and (accounts only) its
 * totals. */
export interface PostingEntry {
  groups: number[];
  totals: PostingTotal[];
}

type Row = Record<string, unknown>;

const number = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed))
    throw new Error("Account posting value is not a finite number");
  return parsed;
};
const text = (value: unknown): string | null =>
  value === null || value === undefined || value === "" ? null : String(value);

/** Every token of one partition, filled one row group at a time in order. */
export class PartitionPostings {
  private readonly entries = new Map<string, PostingEntry>();
  private readonly totals = new Map<string, Map<string, PostingTotal>>();
  rows = 0;

  /** One row of row group `group`, in file order. */
  add(group: number, row: Row) {
    const block = number(row.block_number);
    const observed = number(row.observed_at);
    if (block === null || observed === null)
      throw new Error("Account posting row has no block or time");
    const kind = text(row.event_kind);
    const netuid = number(row.netuid);
    const hotkey = text(row.hotkey);
    const coldkey = text(row.coldkey);
    const tao = number(row.amount_tao);
    const alpha = number(row.alpha_amount);
    this.rows++;
    const accounts: [PostingSide, string][] = [];
    if (hotkey) accounts.push(["h", hotkey], ["a", hotkey]);
    if (coldkey) {
      accounts.push(["c", coldkey]);
      if (coldkey !== hotkey) accounts.push(["a", coldkey]);
    }
    for (const [side, account] of accounts) {
      const key = postingKey(side, account);
      this.mark(key, group);
      let byKind = this.totals.get(key);
      if (!byKind) this.totals.set(key, (byKind = new Map()));
      const id = `${kind}\u0000${netuid}`;
      const total = byKind.get(id);
      if (!total)
        byKind.set(id, [
          kind,
          netuid,
          1,
          block,
          block,
          observed,
          observed,
          tao,
          alpha,
        ]);
      else {
        total[2]++;
        total[3] = Math.min(total[3], block);
        total[4] = Math.max(total[4], block);
        total[5] = Math.min(total[5], observed);
        total[6] = Math.max(total[6], observed);
        if (tao !== null) total[7] = (total[7] ?? 0) + tao;
        if (alpha !== null) total[8] = (total[8] ?? 0) + alpha;
      }
    }
    if (kind) {
      this.mark(postingKey("k", kind), group);
      if (hotkey) this.mark(postingKey("H", `${hotkey}:${kind}`), group);
      if (coldkey) this.mark(postingKey("C", `${coldkey}:${kind}`), group);
      if (netuid !== null)
        this.mark(postingKey("K", `${kind}:${netuid}`), group);
    }
    if (netuid !== null) this.mark(postingKey("n", netuid), group);
  }

  private mark(key: string, group: number) {
    const entry = this.entries.get(key);
    if (!entry) this.entries.set(key, { groups: [group], totals: [] });
    else if (entry.groups[entry.groups.length - 1] !== group)
      entry.groups.push(group);
  }

  /** Every token, for the partition's Bloom filters. */
  keys(): string[] {
    return [...this.entries.keys()];
  }

  /** The packed shards and each shard's end offset, the first at 0. */
  pack(): { bytes: Uint8Array; offsets: number[] } {
    const shards: [string, PostingEntry][][] = Array.from(
      { length: POSTING_SHARDS },
      () => [],
    );
    for (const [key, entry] of this.entries) {
      const totals = this.totals.get(key);
      shards[postingShard(key)].push([
        key,
        { groups: entry.groups, totals: totals ? [...totals.values()] : [] },
      ]);
    }
    const parts: Buffer[] = [];
    const offsets = [0];
    for (const shard of shards) {
      shard.sort((a, b) => (a[0] < b[0] ? -1 : 1));
      const bytes = gzipSync(
        JSON.stringify(
          shard.map(([key, entry]) => [
            key,
            entry.groups.map((g, i) => (i ? g - entry.groups[i - 1] : g)),
            entry.totals,
          ]),
        ),
        { level: 6 },
      );
      parts.push(bytes);
      offsets.push(offsets[offsets.length - 1] + bytes.byteLength);
    }
    return { bytes: new Uint8Array(Buffer.concat(parts)), offsets };
  }
}

/** A shard's entry for `key`, or null when the shard does not hold it. */
export function postingEntry(
  shard: Uint8Array,
  key: string,
): PostingEntry | null {
  const entries = ArchiveAccountPostingShardSchema.parse(
    JSON.parse(gunzipSync(shard).toString("utf8")),
  );
  let low = 0,
    high = entries.length - 1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    const [token, deltas, totals] = entries[middle];
    if (token === key) {
      const groups: number[] = [];
      for (const delta of deltas)
        groups.push((groups[groups.length - 1] ?? 0) + delta);
      return { groups, totals };
    }
    if (token < key) low = middle + 1;
    else high = middle - 1;
  }
  return null;
}
