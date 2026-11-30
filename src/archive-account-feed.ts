// The archive tier's account index (ADR 0030): one immutable feed per sealed
// account_events partition, in the packed-tree format the account readers
// traverse (src/history-feed-tree.ts, src/history-account-feed.ts).
//
// Each row yields one entry per equality view a selector can name: its
// hotkey, its coldkey and the all-accounts side, each unfiltered, by its kind,
// by its netuid and by both, and a Transfer's exact pair -- at most 13. A
// token is the view's key, the row's descending (time, block, event) order,
// and its physical identity (source file and row), so equal captures dedupe
// and no two rows collide. Pages hold at most 256 entries, packs 16 MiB of
// pages, directory nodes 64 children, the limits the readers enforce.
import { Buffer } from "node:buffer";
import { promisify } from "node:util";
import { gzip as gzipCallback } from "node:zlib";
import { ACCOUNT_EVENTS_COLUMNS } from "../generated/lakehouse/types.ts";
import { feedOrder } from "./history-feed-tree.ts";
import { historySha256 } from "./history-sha256.ts";
import { archiveEtag, type ArchiveObject } from "./archive-history-sealer.ts";
import type { HistoryFeedNode } from "../schemas-src/artifacts/history-account-feed.ts";
import type { HistoryObject } from "../schemas-src/artifacts/history-generation.ts";

const gzip = promisify(gzipCallback);
const encoder = new TextEncoder();

export const FEED_LEAF_ROWS = 256;
export const FEED_LEAF_BYTES = 256 * 1024;
export const FEED_PACK_BYTES = 16 * 1024 * 1024;
export const FEED_NODE_BYTES = 128 * 1024;
export const FEED_FANOUT = 64;
export const FEED_ENCODING = "jsonl-gzip-v1";

type Row = Record<string, unknown>;
type Descriptor = HistoryObject;
type Page = Extract<HistoryFeedNode, { height: 0 }>;
type PendingPage = Omit<Page, "object">;

const INTEGER_COLUMNS = new Set([
  "block_number",
  "event_index",
  "extrinsic_index",
  "netuid",
  "uid",
  "observed_at",
]);
const NUMBER_COLUMNS = new Set(["amount_tao", "alpha_amount"]);

/** The key a selector names, as src/history-account-feed.ts derives it. */
export function accountFeedKey(
  side: "hotkey" | "coldkey" | "all" | "pair",
  account: string,
  kind: string | null,
  netuid: number | null,
): string {
  return historySha256(JSON.stringify([side, account, kind, netuid]));
}

/** A row's values in ACCOUNT_EVENTS_COLUMNS order, typed as the readers'
 * row schema parses them (the archive's Parquet holds the same values). */
function feedValues(row: Row): unknown[] {
  return ACCOUNT_EVENTS_COLUMNS.map((name) => {
    const value = row[name];
    if (value === null || value === undefined) return null;
    if (INTEGER_COLUMNS.has(name)) {
      const number = Number(value);
      if (!Number.isSafeInteger(number))
        throw new Error(`Account feed ${name} is not an integer`);
      return number;
    }
    if (NUMBER_COLUMNS.has(name)) {
      const number = Number(value);
      if (!Number.isFinite(number))
        throw new Error(`Account feed ${name} is not a finite number`);
      return number;
    }
    return typeof value === "string" ? value : JSON.stringify(value);
  });
}

/** One row's feed lines (`token\t[values]`). `ordinal` is its row in the
 * source file `sourceIdentity` names. */
export function accountFeedLines(
  row: Row,
  sourceIdentity: string,
  ordinal: number,
): string[] {
  if (!/^[0-9a-f]{64}$/.test(sourceIdentity))
    throw new Error("Account feed source identity is invalid");
  if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal > 0xffffffff)
    throw new Error("Account feed row ordinal is out of range");
  const values = feedValues(row);
  const [block, event, , kind, hotkey, coldkey, netuid, , , , observed] =
    values as [
      number | null,
      number | null,
      unknown,
      string | null,
      string | null,
      string | null,
      number | null,
      unknown,
      unknown,
      unknown,
      number | null,
    ];
  if (block === null || event === null || observed === null)
    throw new Error("Account feed row has no block, event or time");
  const tail =
    feedOrder(observed, block, event) +
    sourceIdentity +
    ordinal.toString(16).padStart(8, "0");
  const encoded = "\t" + JSON.stringify(values);
  const lines: string[] = [];
  const sides: ["hotkey" | "coldkey" | "all", string | null][] = [
    ["hotkey", hotkey],
    ["coldkey", coldkey],
    ["all", "*"],
  ];
  for (const [side, account] of sides) {
    if (!account) continue;
    for (const selectedKind of kind ? [null, kind] : [null])
      for (const selectedNetuid of netuid !== null ? [null, netuid] : [null])
        lines.push(
          accountFeedKey(side, account, selectedKind, selectedNetuid) +
            tail +
            encoded,
        );
  }
  if (kind === "Transfer" && hotkey && coldkey)
    lines.push(
      accountFeedKey("pair", `${hotkey}:${coldkey}`, "Transfer", null) +
        tail +
        encoded,
    );
  return lines;
}

const described = (key: string, bytes: Uint8Array): Descriptor => ({
  key,
  etag: archiveEtag(bytes),
  bytes: bytes.byteLength,
});
const blockOf = (token: string) =>
  0xffffffff - Number.parseInt(token.slice(78, 86), 16);

/** One shard's tree (every token starting with its prefix), from lines in
 * ascending token order. Memory holds one page, one pack and at most 64
 * children per level; finish() returns the root and the objects to stage. */
export class AccountFeedShardWriter {
  readonly root: string;
  readonly objects: ArchiveObject[] = [];
  rows = 0;
  private leaf: string[] = [];
  private leafBytes = 0;
  private pack: Uint8Array[] = [];
  private packBytes = 0;
  private pending: PendingPage[] = [];
  private levels: HistoryFeedNode[][] = [];
  private previous: string | null = null;

  /** `root` is `<generation>/accounts/v1/<prefix>`, one hex digit. */
  constructor(root: string) {
    if (!/\/accounts\/v1\/[0-9a-f]$/.test(root))
      throw new Error("Account feed shard root is invalid");
    this.root = root;
  }

  async add(line: string): Promise<void> {
    const token = line.slice(0, 166);
    if (!/^[0-9a-f]{166}$/.test(token) || line[166] !== "\t")
      throw new Error("Account feed line is invalid");
    if (token[0] !== this.root.at(-1))
      throw new Error("Account feed line crosses its shard");
    if (this.previous !== null && token <= this.previous)
      throw new Error("Account feed lines are unsorted or repeat a row");
    const bytes = Buffer.byteLength(line, "utf8") + 1;
    if (bytes > FEED_LEAF_BYTES)
      throw new Error("Account feed line exceeds a page");
    if (
      this.leaf.length === FEED_LEAF_ROWS ||
      this.leafBytes + bytes > FEED_LEAF_BYTES
    )
      await this.flushLeaf();
    this.leaf.push(line);
    this.leafBytes += bytes;
    this.previous = token;
    this.rows += 1;
  }

  private async flushLeaf() {
    if (!this.leaf.length) return;
    const raw = encoder.encode(this.leaf.join("\n") + "\n");
    const compressed = new Uint8Array(await gzip(raw, { level: 1 }));
    if (this.packBytes + compressed.byteLength > FEED_PACK_BYTES)
      this.flushPack();
    const tokens = this.leaf.map((line) => line.slice(0, 166));
    const blocks = tokens.map(blockOf);
    this.pending.push({
      first: tokens[0],
      last: tokens[tokens.length - 1],
      rows: tokens.length,
      minBlock: Math.min(...blocks),
      maxBlock: Math.max(...blocks),
      height: 0,
      offset: this.packBytes,
      length: compressed.byteLength,
      decodedBytes: raw.byteLength,
    });
    this.pack.push(compressed);
    this.packBytes += compressed.byteLength;
    this.leaf = [];
    this.leafBytes = 0;
  }

  private flushPack() {
    if (!this.pending.length) return;
    const data = new Uint8Array(this.packBytes);
    let offset = 0;
    for (const page of this.pack) {
      data.set(page, offset);
      offset += page.byteLength;
    }
    const key = `${this.root}/packs/${historySha256(data)}.bin`;
    this.objects.push({ key, bytes: data });
    const object = described(key, data);
    for (const page of this.pending) this.child(0, { ...page, object });
    this.pack = [];
    this.packBytes = 0;
    this.pending = [];
  }

  private child(level: number, node: HistoryFeedNode) {
    while (this.levels.length <= level) this.levels.push([]);
    this.levels[level].push(node);
    if (this.levels[level].length === FEED_FANOUT) this.node(level);
  }

  private node(level: number) {
    const children = this.levels[level];
    this.levels[level] = [];
    this.child(level + 1, directoryNode(this.root + "/nodes", children, this));
  }

  async finish(): Promise<HistoryFeedNode | null> {
    await this.flushLeaf();
    this.flushPack();
    for (let level = 0; level < this.levels.length; level++) {
      const children = this.levels[level];
      if (!children.length) continue;
      if (
        children.length === 1 &&
        this.levels.slice(level + 1).every((nodes) => !nodes.length)
      ) {
        if (children[0].rows !== this.rows)
          throw new Error("Account feed shard census mismatch");
        return children[0];
      }
      this.node(level);
    }
    return null;
  }
}

/** A directory node over `children` (ascending, disjoint), written under
 * `prefix`; its object joins `sink.objects`. */
function directoryNode(
  prefix: string,
  children: HistoryFeedNode[],
  sink: { objects: ArchiveObject[] },
): HistoryFeedNode {
  for (let i = 1; i < children.length; i++)
    if (children[i - 1].last >= children[i].first)
      throw new Error("Account feed directory children overlap");
  const data = encoder.encode(JSON.stringify({ version: 1, children }));
  if (data.byteLength > FEED_NODE_BYTES)
    throw new Error("Account feed directory exceeds its node budget");
  const key = `${prefix}/${historySha256(data)}.json`;
  sink.objects.push({ key, bytes: data });
  return {
    first: children[0].first,
    last: children[children.length - 1].last,
    rows: children.reduce((sum, child) => sum + child.rows, 0),
    minBlock: Math.min(...children.map((child) => child.minBlock)),
    maxBlock: Math.max(...children.map((child) => child.maxBlock)),
    height: Math.max(...children.map((child) => child.height)) + 1,
    object: described(key, data),
  };
}

/** The shard roots (ascending by prefix) joined under `<base>directory/`. */
export function joinAccountFeedRoots(
  base: string,
  roots: HistoryFeedNode[],
): { root: HistoryFeedNode | null; objects: ArchiveObject[] } {
  const sink = { objects: [] as ArchiveObject[] };
  let level = roots;
  while (level.length > 1) {
    const parents: HistoryFeedNode[] = [];
    for (let at = 0; at < level.length; at += FEED_FANOUT)
      parents.push(
        directoryNode(
          `${base}directory`,
          level.slice(at, at + FEED_FANOUT),
          sink,
        ),
      );
    level = parents;
  }
  return { root: level[0] ?? null, objects: sink.objects };
}

export interface AccountFeedSegment {
  network: "mainnet" | "testnet";
  table: "account_events";
  generation: string;
  firstBlock: number;
  lastBlock: number;
  blockManifest: Descriptor;
  hashManifest?: Descriptor;
}

/** The generation's plan and manifest objects, the manifest last. */
export function accountFeedManifest(
  base: string,
  segment: AccountFeedSegment,
  sourceSnapshot: string,
  rows: number,
  sources: { sourceIdentity: string; rows: number }[],
  root: HistoryFeedNode | null,
): ArchiveObject[] {
  const planBytes = encoder.encode(
    JSON.stringify({
      version: 1,
      network: segment.network,
      table: segment.table,
      generation: segment.generation,
      selection: segment,
      sourceSnapshot,
      rows,
      sources,
    }),
  );
  const plan = { key: `${base}plan.json`, bytes: planBytes };
  const manifest = {
    version: 1,
    network: segment.network,
    table: segment.table,
    generation: segment.generation,
    sourceSnapshot,
    rows,
    entries: root?.rows ?? 0,
    state: "complete",
    encoding: FEED_ENCODING,
    plan: described(plan.key, planBytes),
    selection: segment,
    root,
  };
  return [
    plan,
    {
      key: `${base}manifest.json`,
      bytes: encoder.encode(JSON.stringify(manifest)),
    },
  ];
}
