import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { parseChainDetailSync } from "../src/chain-detail-sync-payload.ts";
import {
  ArchiveOrderError,
  ArchivePartitionBuilder,
  archiveBlockRows,
  archiveEtag,
  archiveSelectionObject,
  archiveSelectionPlan,
  buildArchiveGeneration,
  newArchivePartition,
  partitionGenerationInputs,
  type ArchiveBlockRows,
  type ArchiveSegment,
} from "../src/archive-history-sealer.ts";
import {
  ArchiveSpool,
  ArchiveSpoolFullError,
} from "../src/archive-history-spool.ts";
import {
  historyOriginBucket,
  withHistoryOrigin,
} from "../src/archive-history-origin.ts";
import {
  handleArchiveSync,
  withHeaderFields,
} from "../src/archive-history-sync.ts";
import {
  readSelectedHistoryBlock,
  readSelectedHistoryHash,
} from "../src/indexed-history-store.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import {
  AccountFeedShardWriter,
  accountFeedKey,
  accountFeedLines,
  accountFeedManifest,
  joinAccountFeedRoots,
} from "../src/archive-account-feed.ts";
import {
  iterateAccountFeed,
  validateAccountFeed,
  type AccountFeedSelector,
} from "../src/history-account-feed.ts";
import { parquetReadBudget, r2ParquetSource } from "../src/indexed-parquet.ts";
import {
  loadIndexedAccountFeedGroups,
  loadIndexedAccountFeedPage,
} from "../src/indexed-account-feeds.ts";
import { currentChainCoreWindowAnswerGeneration } from "../src/chain-core-window.ts";
import type { AccountEventsRow } from "../generated/lakehouse/types.ts";
import {
  accountIndexKey,
  bloomFilter,
  bloomHas,
} from "../src/archive-account-index.ts";
import {
  ArchiveAccountBloomSchema,
  ArchiveAccountGroupSchema,
  ArchiveAccountIndexSchema,
} from "../schemas-src/artifacts/archive-account-index.ts";
import { handleRequest } from "../workers/api.ts";

const T0 = 1_700_000_000_000;
const hex = (n: number, salt: string) =>
  `0x${Buffer.from(`${salt}:${n}`).toString("hex").padEnd(64, "0").slice(0, 64)}`;

/** A producer payload block: two extrinsics, a WeightsSet and a transfer. */
function payloadBlock(n: number) {
  const observed_at = T0 + n * 12_000;
  return {
    block_number: n,
    block_hash: hex(n, "b"),
    parent_hash: n > 0 ? hex(n - 1, "b") : null,
    author: "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u",
    observed_at,
    spec_version: 200,
    extrinsics: [0, 1].map((i) => ({
      block_number: n,
      extrinsic_index: i,
      extrinsic_hash: hex(n * 10 + i, "x"),
      signer: i ? "5GsbTgfvgCH4xdqSkiPb7EaBBFLHjWH5vfEALhJaewSFpZX9" : null,
      call_module: i ? "SubtensorModule" : "Timestamp",
      call_function: i ? "set_weights" : "set",
      success: true,
      fee_tao: i ? "0.000125" : null,
      tip_tao: null,
      call_args: JSON.stringify({ i }),
      observed_at,
    })),
    chain_events: [
      {
        block_number: n,
        event_index: 0,
        pallet: "SubtensorModule",
        method: "WeightsSet",
        args: JSON.stringify([[7], 12]),
        phase: "ApplyExtrinsic",
        extrinsic_index: 1,
        observed_at,
      },
      {
        block_number: n,
        event_index: 1,
        pallet: "System",
        method: "ExtrinsicSuccess",
        args: null,
        phase: "ApplyExtrinsic",
        extrinsic_index: 1,
        observed_at,
      },
    ],
    account_events: [
      {
        block_number: n,
        event_index: 2,
        extrinsic_index: 1,
        event_kind: "StakeAdded",
        hotkey: "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u",
        coldkey: "5GsbTgfvgCH4xdqSkiPb7EaBBFLHjWH5vfEALhJaewSFpZX9",
        netuid: 7,
        uid: null,
        amount_tao: "1.5",
        alpha_amount: null,
        observed_at,
      },
    ],
  };
}

function blocks(from: number, to: number) {
  const body = {
    blocks: Array.from({ length: to - from + 1 }, (_, i) =>
      payloadBlock(from + i),
    ),
  };
  const parsed = parseChainDetailSync(body, T0);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
  withHeaderFields(parsed.rows.blockRows, body);
  return archiveBlockRows(parsed.rows);
}

/** An in-memory object store with R2's get: ranges and ETag conditions. */
function memoryBucket() {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    put(key: string, bytes: Uint8Array) {
      objects.set(key, bytes);
    },
    async get(
      key: string,
      options: {
        range?: { offset: number; length: number };
        onlyIf?: { etagMatches?: string };
      } = {},
    ) {
      const bytes = objects.get(key);
      if (!bytes) return null;
      const etag = archiveEtag(bytes);
      if (options.onlyIf?.etagMatches && options.onlyIf.etagMatches !== etag)
        return { key, etag, size: bytes.byteLength };
      const slice = options.range
        ? bytes.slice(
            options.range.offset,
            options.range.offset + options.range.length,
          )
        : bytes.slice();
      return {
        key,
        etag,
        size: bytes.byteLength,
        range: options.range
          ? { offset: options.range.offset, length: slice.byteLength }
          : undefined,
        body: new Response(slice).body,
        async arrayBuffer() {
          return slice.buffer;
        },
        async json() {
          return JSON.parse(new TextDecoder().decode(slice));
        },
      };
    },
  };
}

/** The deployment's uploader: every READY set, in order, verified, DONE. */
async function upload(dir: string, bucket: ReturnType<typeof memoryBucket>) {
  const outbox = join(dir, "outbox");
  const names = await readdir(outbox).then(
    (all) => all.filter((n) => !n.startsWith(".")).sort(),
    () => [] as string[],
  );
  for (const name of names) {
    const done = join(outbox, name, "DONE");
    if (
      await readFile(done).then(
        () => true,
        () => false,
      )
    )
      continue;
    const set = JSON.parse(
      await readFile(join(outbox, name, "set.json"), "utf8"),
    );
    for (const object of set.objects) {
      const bytes = new Uint8Array(
        await readFile(join(outbox, name, object.file)),
      );
      assert.equal(archiveEtag(bytes), object.md5, object.key);
      assert.equal(bytes.byteLength, object.bytes, object.key);
      bucket.put(object.key, bytes);
    }
    await writeFile(done, "");
  }
}

afterEach(() => resetModuleState());

describe("the archive sealer", () => {
  test("a sealed partition answers every table by block and by hash through the readers", async () => {
    const state = newArchivePartition("mainnet", 0, 8);
    const builder = new ArchivePartitionBuilder(state);
    const bucket = memoryBucket();
    const hashes: Record<string, Uint8Array[]> = { blocks: [], extrinsics: [] };
    // Two checkpoints, so parts and file rows are cut mid-partition.
    builder.accept(blocks(0, 4));
    for (const step of [await builder.checkpoint()]) {
      step.objects.forEach((o) => bucket.put(o.key, o.bytes));
      for (const [t, r] of Object.entries(step.hashes)) hashes[t].push(r!);
    }
    builder.accept(blocks(5, 7));
    assert.ok(builder.complete);
    const second = await builder.checkpoint();
    second.objects.forEach((o) => bucket.put(o.key, o.bytes));
    for (const [t, r] of Object.entries(second.hashes)) hashes[t].push(r!);

    for (const table of [
      "blocks",
      "extrinsics",
      "chain_events",
      "account_events",
    ] as const) {
      const records = hashes[table]
        ? Buffer.concat(hashes[table].map((r) => Buffer.from(r)))
        : undefined;
      const generation = buildArchiveGeneration(
        partitionGenerationInputs(
          state,
          table,
          records ? new Uint8Array(records) : undefined,
        ),
      );
      generation.objects.forEach((o) => bucket.put(o.key, o.bytes));
      const selection = archiveSelectionObject({
        version: 2,
        network: "mainnet",
        table,
        segments: [{ ...generation.segment, rows: state.tables[table].rows }],
      });
      bucket.put(selection.key, selection.bytes);
    }
    const env = { METAGRAPH_ARCHIVE: bucket };

    const block = await readSelectedHistoryBlock(env, "blocks", 6);
    assert.equal(block?.length, 1);
    assert.equal(block![0].block_hash, hex(6, "b"));
    assert.equal(block![0].event_count, 2);
    assert.equal(block![0].parent_hash, hex(5, "b"));
    assert.equal(
      block![0].author,
      "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u",
    );
    assert.equal(block![0].observed_at, T0 + 6 * 12_000);

    const extrinsics = await readSelectedHistoryBlock(env, "extrinsics", 3);
    assert.deepEqual(
      extrinsics!.map((r) => [
        r.extrinsic_index,
        r.call_function,
        r.fee_tao,
        r.success,
      ]),
      [
        [0, "set", null, true],
        [1, "set_weights", 0.000125, true],
      ],
    );
    const events = await readSelectedHistoryBlock(env, "chain_events", 7);
    assert.deepEqual(
      events!.map((r) => r.method),
      ["WeightsSet", "ExtrinsicSuccess"],
    );
    // The WeightsSet event is also an account event, as the chain core's view derives it.
    const account = await readSelectedHistoryBlock(env, "account_events", 0);
    assert.deepEqual(
      account!.map((r) => [
        r.event_index,
        r.event_kind,
        r.netuid,
        r.uid,
        r.amount_tao,
      ]),
      [
        [0, "WeightsSet", 7, 12, null],
        [2, "StakeAdded", 7, null, 1.5],
      ],
    );

    const byHash = await readSelectedHistoryHash(
      env,
      "extrinsics",
      hex(51, "x"),
    );
    assert.equal((byHash as Record<string, unknown>).block_number, 5);
    const blockByHash = await readSelectedHistoryHash(
      env,
      "blocks",
      hex(2, "b"),
    );
    assert.equal((blockByHash as Record<string, unknown>).block_number, 2);
    // Outside the selection is unselected, never an empty answer.
    assert.equal(await readSelectedHistoryBlock(env, "blocks", 9), undefined);
  });

  test("a block busier than a part's free rows runs across a part boundary", async () => {
    const state = newArchivePartition("mainnet", 0, 8);
    const builder = new ArchivePartitionBuilder(state);
    const bucket = memoryBucket();
    // #8,673,584 carried 5,824 events, past the 5,536 rows a part kept free.
    const busy = (block: ArchiveBlockRows, events: number) => ({
      ...block,
      rows: {
        ...block.rows,
        chain_events: Array.from({ length: events }, (_, i) => ({
          ...block.rows.chain_events[0],
          event_index: i,
        })),
      },
    });
    const [two, three] = blocks(2, 3);
    builder.accept([...blocks(0, 1), busy(two, 59_999), busy(three, 6_000)]);
    const first = await builder.checkpoint();
    builder.accept(blocks(4, 7));
    const second = await builder.checkpoint();
    for (const step of [first, second])
      step.objects.forEach((o) => bucket.put(o.key, o.bytes));
    assert.deepEqual(
      state.tables.chain_events.parts.map((p) => [p.rowStart, p.rows]),
      [
        [0, 65_536],
        [65_536, 467],
        [66_003, 8],
      ],
    );
    const generation = buildArchiveGeneration(
      partitionGenerationInputs(state, "chain_events"),
    );
    generation.objects.forEach((o) => bucket.put(o.key, o.bytes));
    const selection = archiveSelectionObject({
      version: 2,
      network: "mainnet",
      table: "chain_events",
      segments: [
        { ...generation.segment, rows: state.tables.chain_events.rows },
      ],
    });
    bucket.put(selection.key, selection.bytes);
    const env = { METAGRAPH_ARCHIVE: bucket };
    const events = await readSelectedHistoryBlock(env, "chain_events", 3);
    assert.equal(events?.length, 6_000);
    assert.deepEqual(
      [events![0].event_index, events!.at(-1)!.event_index],
      [0, 5_999],
    );
    const after = await readSelectedHistoryBlock(env, "chain_events", 4);
    assert.deepEqual(
      after!.map((r) => r.method),
      ["WeightsSet", "ExtrinsicSuccess"],
    );
  });

  test("blocks must arrive contiguous and inside the partition", () => {
    const builder = new ArchivePartitionBuilder(
      newArchivePartition("mainnet", 1, 8),
    );
    assert.throws(() => builder.accept(blocks(9, 9)), ArchiveOrderError);
    builder.accept(blocks(8, 9));
    assert.throws(() => builder.accept(blocks(11, 11)), /continue at #10/);
    assert.throws(() => builder.accept(blocks(10, 16)), ArchiveOrderError);
  });

  test("a fifth segment merges the adjacent pair with the fewest rows", () => {
    const segment = (first: number, last: number, rows: number) =>
      ({ firstBlock: first, lastBlock: last, rows }) as ArchiveSegment & {
        rows: number;
      };
    const current = {
      version: 2 as const,
      network: "mainnet" as const,
      table: "blocks" as const,
      segments: [
        segment(10, 19, 50),
        segment(20, 29, 5),
        segment(30, 39, 6),
        segment(40, 49, 90),
      ],
    };
    const plan = archiveSelectionPlan(current, segment(0, 9, 40));
    assert.deepEqual(
      plan.segments.map((s) => s.firstBlock),
      [0, 10, 20, 30, 40],
    );
    assert.equal(plan.merge, 2);
    assert.throws(
      () => archiveSelectionPlan(current, segment(0, 8, 1)),
      /contiguously/,
    );
  });
});

describe("the archive spool", () => {
  let dir: string;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("fills newest first, seals each partition, merges at five and stays readable", async () => {
    dir = await mkdtemp(join(tmpdir(), "archive-spool-"));
    const bucket = memoryBucket();
    const spool = new ArchiveSpool({
      dir,
      network: "mainnet",
      throughBlock: 39,
      partitionBlocks: 8,
      origin: bucket,
    });
    for (let partition = 4; partition >= 0; partition--) {
      const head = await spool.head();
      assert.equal(head.partition, partition);
      assert.equal(head.next, partition * 8);
      await spool.accept(partition, blocks(partition * 8, partition * 8 + 7));
      await upload(dir, bucket);
      // Each table's selection waits for its seal set, then publishes.
      await spool.advance();
      await upload(dir, bucket);
      await spool.advance();
      await upload(dir, bucket);
    }
    const head = await spool.head();
    assert.equal(head.done, true);
    assert.equal(head.pendingSelections, 0);
    const selection = JSON.parse(
      new TextDecoder().decode(
        bucket.objects.get(
          "metagraph/indexed-history/v1/mainnet/extrinsics/current.json",
        )!,
      ),
    );
    assert.equal(selection.segments.length, 4);
    assert.equal(selection.segments[0].firstBlock, 0);
    assert.equal(selection.segments.at(-1).lastBlock, 39);
    const env = { METAGRAPH_ARCHIVE: bucket };
    for (const n of [0, 9, 17, 25, 39]) {
      const rows = await readSelectedHistoryBlock(env, "extrinsics", n);
      assert.equal(rows?.length, 2, `block ${n}`);
      const found = await readSelectedHistoryHash(
        env,
        "extrinsics",
        hex(n * 10 + 1, "x"),
      );
      assert.equal((found as Record<string, unknown>).block_number, n);
    }
  });

  test("a raised top grows the archive upward, contiguously, before it goes on down", async () => {
    dir = await mkdtemp(join(tmpdir(), "archive-spool-"));
    const bucket = memoryBucket();
    const base = {
      dir,
      network: "mainnet" as const,
      partitionBlocks: 8,
      origin: bucket,
    };
    const first = new ArchiveSpool({ ...base, throughBlock: 23 });
    // Sealing partition 2 opens partition 1, the next one down.
    await first.accept(2, blocks(16, 23));
    // The window moved: partitions 3 and 4 age out of the hot tier.
    const raised = new ArchiveSpool({ ...base, throughBlock: 39 });
    let head = await raised.head();
    assert.equal(head.partition, 1, "the partition in progress finishes first");
    await raised.accept(1, blocks(8, 15));
    head = await raised.head();
    assert.equal(head.partition, 3, "then up from the highest sealed");
    await raised.accept(3, blocks(24, 31));
    head = await raised.head();
    assert.equal(head.partition, 4);
    await raised.accept(4, blocks(32, 39));
    head = await raised.head();
    assert.equal(head.partition, 0, "then on down to genesis");
    await raised.accept(0, blocks(0, 7));
    for (let i = 0; i < 6; i++) {
      await upload(dir, bucket);
      await raised.advance();
    }
    await upload(dir, bucket);
    assert.equal((await raised.head()).done, true);
    const env = { METAGRAPH_ARCHIVE: bucket };
    for (const n of [3, 12, 20, 31, 39]) {
      const rows = await readSelectedHistoryBlock(env, "blocks", n);
      assert.equal(rows?.length, 1, `block ${n}`);
    }
  });

  test("a seal while a merge reads the origin loses none of its work", async () => {
    dir = await mkdtemp(join(tmpdir(), "archive-spool-"));
    const bucket = memoryBucket();
    let gate: Promise<void> | undefined;
    let open!: () => void;
    let reached!: () => void;
    const merging = new Promise<void>((resolve) => {
      reached = () => resolve();
    });
    const spool = new ArchiveSpool({
      dir,
      network: "mainnet",
      throughBlock: 55,
      partitionBlocks: 8,
      origin: {
        async get(key, options) {
          if (gate) {
            reached();
            await gate;
          }
          return bucket.get(key, options);
        },
      },
    });
    const settle = async () => {
      for (let i = 0; i < 12; i++) {
        await upload(dir, bucket);
        await spool.advance();
      }
      await upload(dir, bucket);
    };
    for (let partition = 6; partition >= 2; partition--)
      await spool.accept(partition, blocks(partition * 8, partition * 8 + 7));
    await settle();
    // Five segments per table: partition 1's makes six, so it merges.
    await spool.accept(1, blocks(8, 15));
    await upload(dir, bucket);
    gate = new Promise<void>((resolve) => {
      open = () => resolve();
    });
    const advancing = spool.advance();
    await merging;
    // The producer seals partition 0 while the merge waits on the origin.
    await spool.accept(0, blocks(0, 7));
    gate = undefined;
    open();
    await advancing;
    await settle();
    assert.equal((await spool.head()).pendingSelections, 0);
    const env = { METAGRAPH_ARCHIVE: bucket };
    for (const n of [0, 7, 12, 30, 55]) {
      const rows = await readSelectedHistoryBlock(env, "blocks", n);
      assert.equal(rows?.length, 1, `block ${n}`);
    }
  });

  test("a lost seal is queued again from its files and a held segment leaves", async () => {
    dir = await mkdtemp(join(tmpdir(), "archive-spool-"));
    const bucket = memoryBucket();
    const spool = new ArchiveSpool({
      dir,
      network: "mainnet",
      throughBlock: 31,
      partitionBlocks: 8,
      origin: bucket,
    });
    const settle = async () => {
      for (let i = 0; i < 12; i++) {
        await upload(dir, bucket);
        await spool.advance();
      }
      await upload(dir, bucket);
    };
    await spool.accept(3, blocks(24, 31));
    await spool.accept(2, blocks(16, 23));
    await settle();
    await spool.accept(1, blocks(8, 15));
    await spool.accept(0, blocks(0, 7));
    // The state a racing writer left: partition 1's work gone, and a segment
    // the selection already holds queued again in front.
    const state = join(dir, "state", "mainnet");
    const pending = JSON.parse(
      await readFile(join(state, "pending.json"), "utf8"),
    );
    const selection = JSON.parse(
      await readFile(join(state, "selection-blocks.json"), "utf8"),
    );
    type Work = { table: string; segment: { firstBlock: number } };
    const lost = pending.work.filter((w: Work) => w.segment.firstBlock === 8);
    assert.equal(lost.length, 4, "one item per table");
    pending.work = [
      { table: "blocks", segment: selection.segments[0], after: 0 },
      ...pending.work.filter((w: Work) => w.segment.firstBlock !== 8),
    ];
    await writeFile(join(state, "pending.json"), JSON.stringify(pending));
    await settle();
    const repaired = JSON.parse(
      await readFile(join(state, "pending.json"), "utf8"),
    );
    assert.deepEqual(repaired.work, []);
    for (const w of lost) {
      const selected = JSON.parse(
        await readFile(join(state, `selection-${w.table}.json`), "utf8"),
      );
      assert.equal(selected.segments[0].firstBlock, 0, w.table);
      assert.equal(selected.segments.at(-1).lastBlock, 31, w.table);
    }
    const env = { METAGRAPH_ARCHIVE: bucket };
    for (const n of [3, 9, 14, 31]) {
      const rows = await readSelectedHistoryBlock(env, "blocks", n);
      assert.equal(rows?.length, 1, `block ${n}`);
      const extrinsics = await readSelectedHistoryBlock(env, "extrinsics", n);
      assert.equal(extrinsics?.length, 2, `block ${n}`);
    }
  });

  test("a stalled uploader stops the producer instead of filling the disk", async () => {
    dir = await mkdtemp(join(tmpdir(), "archive-spool-"));
    const bucket = memoryBucket();
    const config = {
      dir,
      network: "mainnet" as const,
      throughBlock: 15,
      partitionBlocks: 8,
      origin: bucket,
      maxPendingBytes: 1,
    };
    const spool = new ArchiveSpool(config);
    await spool.accept(1, blocks(8, 15));
    // Partition 1 sealed into sets nobody has published: past the bound.
    await assert.rejects(spool.accept(0, blocks(0, 3)), ArchiveSpoolFullError);
    await upload(dir, bucket);
    // Published, the producer goes on (a new process reads the spool afresh).
    const resumed = new ArchiveSpool(config);
    const head = await resumed.accept(0, blocks(0, 3));
    assert.equal(head.next, 4);
  });

  test("a restart resumes at the last checkpoint and drops what came after it", async () => {
    dir = await mkdtemp(join(tmpdir(), "archive-spool-"));
    const bucket = memoryBucket();
    const config = {
      dir,
      network: "mainnet" as const,
      throughBlock: 7,
      partitionBlocks: 8,
      origin: bucket,
    };
    const first = new ArchiveSpool(config);
    await first.accept(0, blocks(0, 3));
    // Nothing reached a checkpoint, so a new process asks for block 0 again.
    const second = new ArchiveSpool(config);
    assert.equal((await second.head()).next, 0);
    await assert.rejects(second.accept(0, blocks(4, 7)), ArchiveOrderError);
    await second.accept(0, blocks(0, 7));
    assert.equal((await second.head()).done, true);
  });
});

describe("the archive's account index", () => {
  let dir: string;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  const HOTKEY = "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u";
  const COLDKEY = "5GsbTgfvgCH4xdqSkiPb7EaBBFLHjWH5vfEALhJaewSFpZX9";

  function feedBase(generation: string) {
    const root = "metagraph/indexed-history/v1/mainnet/account_events";
    return `${root}/generations/${generation}/accounts/v1/`;
  }

  async function rows(
    bucket: ReturnType<typeof memoryBucket>,
    feed: Parameters<typeof iterateAccountFeed>[1],
    selector: AccountFeedSelector,
  ) {
    const found: AccountEventsRow[] = [];
    const source = r2ParquetSource(bucket as never);
    const budget = parquetReadBudget(256 * 1024 * 1024, 4096);
    const entries = iterateAccountFeed(source, feed, selector, budget);
    for await (const entry of entries) found.push(entry.row);
    return found;
  }

  test("a sealed partition's feed answers every selector through the account readers", async () => {
    dir = await mkdtemp(join(tmpdir(), "archive-feed-"));
    const bucket = memoryBucket();
    const spool = new ArchiveSpool({
      dir,
      network: "mainnet",
      throughBlock: 7,
      partitionBlocks: 8,
      origin: bucket,
      accountFeeds: true,
    });
    await spool.accept(0, blocks(0, 7));
    await spool.buildFeeds();
    await upload(dir, bucket);
    const pending = JSON.parse(
      await readFile(join(dir, "state", "mainnet", "pending.json"), "utf8"),
    );
    const work: { table: string; segment: ArchiveSegment }[] = pending.work;
    const selection = work.find((w) => w.table === "account_events")!.segment;
    const base = feedBase(selection.generation);
    const object = await bucket.get(`${base}manifest.json`);
    assert.ok(object, "the manifest was published");
    const feed = validateAccountFeed(await object.json!(), {
      ...selection,
      table: "account_events",
    });
    assert.equal(feed.rows, 16, "two account events in each of 8 blocks");
    assert.ok(feed.entries > feed.rows && feed.entries <= feed.rows * 13);
    const staked = await rows(bucket, feed, {
      side: "coldkey",
      account: COLDKEY,
      kind: "StakeAdded",
      netuid: 7,
    });
    assert.deepEqual(
      staked.map((row) => [row.block_number, row.event_index, row.amount_tao]),
      [7, 6, 5, 4, 3, 2, 1, 0].map((n) => [n, 2, 1.5]),
      "newest first, typed as the retained rows are",
    );
    const selectors: AccountFeedSelector[] = [
      { side: "hotkey", account: HOTKEY, kind: "StakeAdded" },
      { side: "all", account: "*", kind: "StakeAdded", netuid: 7 },
      { side: "coldkey", account: COLDKEY, netuid: 7 },
    ];
    for (const selector of selectors) {
      const found = await rows(bucket, feed, selector);
      const staking = found.filter((row) => row.event_kind === "StakeAdded");
      assert.equal(staking.length, 8, JSON.stringify(selector));
    }
    const nobody = { side: "coldkey" as const, account: `${HOTKEY}x` };
    assert.deepEqual(await rows(bucket, feed, nobody), []);
    // The index names the partition's feed, and its Bloom group admits the
    // account's key.
    const indexObject = await bucket.get(accountIndexKey("mainnet"));
    const index = ArchiveAccountIndexSchema.parse(await indexObject!.json!());
    assert.deepEqual(
      index.partitions.map((p) => [p.partition, p.manifest.key]),
      [[0, `${base}manifest.json`]],
    );
    const groupObject = await bucket.get(index.groups[0].manifest.key);
    const group = ArchiveAccountGroupSchema.parse(await groupObject!.json!());
    const key = accountFeedKey("coldkey", COLDKEY, "StakeAdded", 7);
    const prefix = group.prefixes[Number.parseInt(key.slice(0, 2), 16)];
    const bloomObject = await bucket.get(prefix.key);
    const bloom = ArchiveAccountBloomSchema.parse(await bloomObject!.json!());
    const [filter] = bloom.partitions;
    assert.equal(filter.partition, 0);
    assert.ok(bloomHas(filter.bits, filter.filter, key));
    // The spill is gone once the feed is staged.
    const left = await readdir(join(dir, "state", "mainnet"));
    assert.deepEqual(
      left.filter((name) => name.startsWith("feed-")),
      [],
    );
  });

  const PARTITION = {
    network: "mainnet" as const,
    throughBlock: 7,
    partitionBlocks: 8,
  };

  /** One partition sealed and published, its feed built when `feeds`. */
  async function sealedPartition(at: string, feeds: boolean) {
    await mkdir(at, { recursive: true });
    const bucket = memoryBucket();
    const spool = new ArchiveSpool({
      ...PARTITION,
      dir: at,
      origin: bucket,
      accountFeeds: feeds,
    });
    await spool.accept(0, blocks(0, 7));
    if (feeds) await spool.buildFeeds();
    await upload(at, bucket);
    return bucket;
  }

  /** Build the feeds of a spool that sealed without them, and publish. */
  async function backfill(at: string, bucket: ReturnType<typeof memoryBucket>) {
    const spool = new ArchiveSpool({
      ...PARTITION,
      dir: at,
      origin: bucket,
      accountFeeds: true,
    });
    await spool.buildFeeds();
    await upload(at, bucket);
  }

  /** `built` holds every feed object of `live`, byte for byte, and with
   * `exact` no other. */
  function assertSameFeed(
    built: ReturnType<typeof memoryBucket>,
    live: ReturnType<typeof memoryBucket>,
    exact = true,
  ) {
    const keys = (bucket: ReturnType<typeof memoryBucket>) =>
      [...bucket.objects.keys()].filter((k) => k.includes("/accounts/")).sort();
    assert.ok(keys(live).length > 3, "the live build published a feed");
    if (exact) assert.deepEqual(keys(built), keys(live));
    for (const key of keys(live))
      assert.deepEqual(built.objects.get(key), live.objects.get(key), key);
  }

  test("a partition sealed before the builder ran gets the live build's feed from its parts", async () => {
    dir = await mkdtemp(join(tmpdir(), "archive-feed-"));
    const live = await sealedPartition(join(dir, "live"), true);
    const later = await sealedPartition(join(dir, "later"), false);
    assert.ok(![...later.objects.keys()].some((k) => k.includes("/accounts/")));
    await backfill(join(dir, "later"), later);
    assertSameFeed(later, live);
  });

  test("a spill that misses rows is discarded and rebuilt from the partition's parts", async () => {
    dir = await mkdtemp(join(tmpdir(), "archive-feed-"));
    const live = await sealedPartition(join(dir, "live"), true);
    // With no cuts recorded, the build discards it before staging anything.
    // With cuts that claim every row, the row ordinals catch it after its
    // shards are staged: the manifest and index still name only the rebuild.
    for (const claimed of [false, true]) {
      const at = join(dir, claimed ? "claimed" : "partial");
      const bucket = await sealedPartition(at, false);
      const state = join(at, "state", "mainnet");
      const pending = JSON.parse(
        await readFile(join(state, "pending.json"), "utf8"),
      );
      const work: {
        table: string;
        segment: ArchiveSegment & { rows: number };
      }[] = pending.work;
      const { rows, ...segment } = work.find(
        (w) => w.table === "account_events",
      )!.segment;
      const identity = createHash("sha256")
        .update("archive:mainnet:account_events:0-7")
        .digest("hex");
      // Blocks 0 and 1 alone: more entries than rows, so only the ordinals
      // show that the other rows are missing.
      const lines = blocks(0, 1)
        .flatMap((block) => block.rows.account_events)
        .flatMap((row, ordinal) => accountFeedLines(row, identity, ordinal));
      assert.ok(lines.length >= rows && rows > 4);
      await mkdir(join(state, "feed-0"));
      for (const line of lines)
        await writeFile(
          join(state, "feed-0", `${line.slice(0, 2)}.gz`),
          gzipSync(line + "\n"),
          { flag: "a" },
        );
      await writeFile(
        join(state, "feed-0", "seal.json"),
        JSON.stringify({
          partition: 0,
          segment,
          sourceSnapshot: "7",
          rows,
          sourceIdentity: identity,
        }),
      );
      if (claimed)
        await writeFile(
          join(state, "feed-0", "cuts.jsonl"),
          JSON.stringify([0, rows]) + "\n",
        );
      await backfill(at, bucket);
      assertSameFeed(bucket, live, !claimed);
    }
  });

  /** The chain core above the archive: its account coverage, and its
   * StakeAdded rows of blocks `floor` through `head`, newest first. */
  function chainCore(floor: number, head: number) {
    const rows = blocks(floor, head)
      .flatMap((block) => block.rows.account_events)
      .filter((row) => row.event_kind === "StakeAdded")
      .reverse();
    return {
      NATIVE_CHAIN_READ_STORE: {
        tables: ["account_event_rows"],
        store: {
          query: async (text: string, values: unknown[] = []) => {
            if (text.includes("chain.coverage")) return [{ floor, head }];
            const [, low, through] = values as number[];
            const above = text.includes("block_number > ?") ? low : low - 1;
            const limit = values[values.length - 1] as number;
            return rows
              .filter((row) => {
                const block = row.block_number as number;
                return block > above && block <= through;
              })
              .slice(0, limit);
          },
        },
      },
    };
  }

  const staked = [
    { side: "coldkey" as const, account: COLDKEY, kind: "StakeAdded" },
  ];
  const numbers = (rows: AccountEventsRow[] | null | undefined) =>
    (rows ?? []).map((row) => row.block_number);

  test("an account page reads the chain core above the index and the partition feeds below it", async () => {
    dir = await mkdtemp(join(tmpdir(), "archive-feed-"));
    const bucket = await sealedPartition(dir, true);
    const env = { METAGRAPH_ARCHIVE: bucket, ...chainCore(8, 9) };
    const page = await loadIndexedAccountFeedPage(env, staked, 3);
    assert.deepEqual(numbers(page), [9, 8, 7]);
    const before = currentChainCoreWindowAnswerGeneration();
    const all = await loadIndexedAccountFeedPage(env, staked, 50);
    assert.deepEqual(numbers(all), [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
    assert.equal(all![9].amount_tao, 1.5, "typed as the retained rows are");
    assert.equal(
      currentChainCoreWindowAnswerGeneration(),
      before,
      "the index reaches genesis, so a short page is whole",
    );
    const groups = await loadIndexedAccountFeedGroups(env, staked);
    assert.deepEqual(
      groups?.map((g) => [g.event_kind, g.event_count, g.first_block]),
      [["StakeAdded", 10, 0]],
    );
    const windowed = await loadIndexedAccountFeedGroups(env, [
      { ...staked[0], observedStart: T0 + 5 * 12_000 },
    ]);
    assert.deepEqual(
      windowed?.map((g) => [g.event_kind, g.event_count, g.first_block]),
      [["StakeAdded", 5, 5]],
      "a time window ends at its first older row",
    );
    // A feed's pages gone: the archive's read declines, and the chain core
    // answers its own window instead of the request failing.
    for (const key of [...bucket.objects.keys()])
      if (key.includes("/accounts/v1/") && !key.endsWith("manifest.json"))
        bucket.objects.delete(key);
    const fallback = await loadIndexedAccountFeedPage(env, staked, 50);
    assert.deepEqual(numbers(fallback), [9, 8]);
  });

  test("below the index's newest contiguous run, a page is labelled and an aggregate declines", async () => {
    dir = await mkdtemp(join(tmpdir(), "archive-feed-"));
    const bucket = memoryBucket();
    const spool = new ArchiveSpool({
      network: "mainnet",
      throughBlock: 15,
      partitionBlocks: 8,
      dir,
      origin: bucket,
      accountFeeds: true,
    });
    await spool.accept(1, blocks(8, 15));
    await spool.buildFeeds();
    await upload(dir, bucket);
    const env = { METAGRAPH_ARCHIVE: bucket, ...chainCore(16, 17) };
    const before = currentChainCoreWindowAnswerGeneration();
    const page = await loadIndexedAccountFeedPage(env, staked, 3);
    assert.deepEqual(numbers(page), [17, 16, 15]);
    assert.equal(currentChainCoreWindowAnswerGeneration(), before);
    const all = await loadIndexedAccountFeedPage(env, staked, 50);
    assert.deepEqual(numbers(all), [17, 16, 15, 14, 13, 12, 11, 10, 9, 8]);
    assert.equal(
      currentChainCoreWindowAnswerGeneration(),
      before + 1,
      "blocks 0 to 7 have no feed: the short page is labelled",
    );
    assert.equal(await loadIndexedAccountFeedGroups(env, staked), undefined);
  });

  test("a partition that cannot be respilled holds none older", async () => {
    dir = await mkdtemp(join(tmpdir(), "archive-feed-"));
    const bucket = memoryBucket();
    const options = {
      network: "mainnet" as const,
      throughBlock: 15,
      partitionBlocks: 8,
      dir,
      origin: bucket,
    };
    const sealer = new ArchiveSpool(options);
    await sealer.accept(1, blocks(8, 15));
    await sealer.accept(0, blocks(0, 7));
    await upload(dir, bucket);
    // Partition 1's account parts are missing from the origin.
    const identity = createHash("sha256")
      .update("archive:mainnet:account_events:8-15")
      .digest("hex");
    for (const key of [...bucket.objects.keys()])
      if (key.includes(`/${identity}/`)) bucket.objects.delete(key);
    const spool = new ArchiveSpool({ ...options, accountFeeds: true });
    await spool.buildFeeds();
    await upload(dir, bucket);
    const index = ArchiveAccountIndexSchema.parse(
      await (await bucket.get(accountIndexKey("mainnet")))!.json!(),
    );
    assert.deepEqual(
      index.partitions.map((p) => p.partition),
      [0],
    );
  });

  test("a Bloom filter admits every key it holds and few it does not", () => {
    const key = (n: number, salt: string) =>
      createHash("sha256").update(`${salt}${n}`).digest("hex");
    const held = Array.from({ length: 2_000 }, (_, n) => key(n, "held"));
    const { bits, filter } = bloomFilter(held);
    assert.ok(held.every((k) => bloomHas(bits, filter, k)));
    let falsePositives = 0;
    for (let n = 0; n < 10_000; n++)
      if (bloomHas(bits, filter, key(n, "absent"))) falsePositives++;
    assert.ok(falsePositives < 300, `${falsePositives} of 10,000`);
  });

  test("a shard past 64 pages builds a two-level tree the readers walk whole", async () => {
    const source = "a".repeat(64);
    const withdraw = (i: number) => ({
      block_number: 1_000 + i,
      event_index: 0,
      extrinsic_index: null,
      event_kind: "Withdraw",
      hotkey: null,
      coldkey: COLDKEY,
      netuid: null,
      uid: null,
      amount_tao: 0.5,
      alpha_amount: null,
      observed_at: T0 + i * 12_000,
    });
    const lines: string[] = [];
    for (let i = 0; i < 20_000; i++)
      lines.push(...accountFeedLines(withdraw(i), source, i));
    const key = accountFeedKey("coldkey", COLDKEY, null, null);
    const shard = lines.filter((line) => line[0] === key[0]).sort();
    const generation = "b".repeat(64);
    const base = feedBase(generation);
    const writer = new AccountFeedShardWriter(base + key[0]);
    for (const line of shard) await writer.add(line);
    const root = await writer.finish();
    assert.ok(root && root.height >= 2, "more than 64 pages need a level");
    const joined = joinAccountFeedRoots(base, [root]);
    const segment = {
      network: "mainnet" as const,
      table: "account_events" as const,
      generation,
      firstBlock: 0,
      lastBlock: 50_399,
      blockManifest: {
        key: `${base.slice(0, -"accounts/v1/".length)}block-manifest.json`,
        etag: "0".repeat(32),
        bytes: 1,
      },
    };
    const bucket = memoryBucket();
    const census = shard.length;
    const tail = accountFeedManifest(base, segment, "50399", census, [], root);
    for (const object of [...writer.objects, ...joined.objects, ...tail])
      bucket.put(object.key, object.bytes);
    const manifest = await bucket.get(`${base}manifest.json`);
    const feed = validateAccountFeed(await manifest!.json!(), segment);
    const nominal = { side: "coldkey" as const, account: COLDKEY };
    const found = await rows(bucket, feed, nominal);
    assert.equal(found.length, 20_000);
    assert.equal(found[0].block_number, 1_000 + 19_999);
    assert.equal(found.at(-1)!.block_number, 1_000);
  });
});

describe("the history origin", () => {
  test("serves ranges with their ETag and refuses a changed object", async () => {
    const body = Buffer.from("0123456789abcdef");
    const etag = archiveEtag(body);
    const seen: (string | undefined)[] = [];
    const server = createServer((req, res) => {
      seen.push(req.headers.host);
      if (req.url !== "/metagraph/indexed-history/v1/x/a.bin") {
        res.writeHead(404).end();
        return;
      }
      if (req.headers["if-match"] && req.headers["if-match"] !== `"${etag}"`) {
        res.writeHead(412, { etag: `"${etag}"` }).end();
        return;
      }
      const match = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? "");
      if (match) {
        const [start, end] = [Number(match[1]), Number(match[2])];
        res.writeHead(206, {
          etag: `"${etag}"`,
          "content-range": `bytes ${start}-${end}/${body.length}`,
        });
        res.end(body.subarray(start, end + 1));
        return;
      }
      res.writeHead(200, { etag: `"${etag}"`, "content-length": body.length });
      res.end(body);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const port = (server.address() as { port: number }).port;
    try {
      const origin = historyOriginBucket({
        origin: `http://127.0.0.1:${port}`,
        host: "metagraphed-archive.web.garage",
      });
      const ranged = (await origin.get("metagraph/indexed-history/v1/x/a.bin", {
        range: { offset: 4, length: 6 },
        onlyIf: { etagMatches: etag },
      })) as {
        etag: string;
        size: number;
        range: unknown;
        arrayBuffer(): Promise<ArrayBuffer>;
      };
      assert.equal(ranged.etag, etag);
      assert.equal(ranged.size, 16);
      assert.deepEqual(ranged.range, { offset: 4, length: 6 });
      assert.equal(
        Buffer.from(await ranged.arrayBuffer()).toString(),
        "456789",
      );
      const changed = await origin.get("metagraph/indexed-history/v1/x/a.bin", {
        onlyIf: { etagMatches: "0".repeat(32) },
      });
      assert.ok(changed && !("body" in changed));
      assert.equal(
        await origin.get("metagraph/indexed-history/v1/x/missing"),
        null,
      );
      assert.ok(
        seen.every((host) => host === "metagraphed-archive.web.garage"),
      );

      // Only indexed history routes to the origin.
      const base = { get: async (key: string) => ({ base: key }) };
      const routed = withHistoryOrigin(base, origin);
      assert.deepEqual(await routed.get("archive-object/v1/other"), {
        base: "archive-object/v1/other",
      });
      assert.equal(
        await routed.get("metagraph/indexed-history/v1/x/missing"),
        null,
      );
    } finally {
      server.close();
    }
  });
});

describe("POST /api/v1/internal/archive-sync/blocks", () => {
  test("is unprovisioned without its settings and refuses a wrong token", async () => {
    const request = (token: string) =>
      new Request(
        "https://api.metagraph.sh/api/v1/internal/archive-sync/head",
        {
          headers: { "x-archive-sync-token": token },
        },
      );
    assert.equal(
      (await handleArchiveSync(request("s"), {}, "head")).status,
      503,
    );
    const env = {
      ARCHIVE_SYNC_SECRET: "s".repeat(64),
      ARCHIVE_SPOOL_DIR: join(tmpdir(), "archive-sync-unused"),
      ARCHIVE_HISTORY_ENDPOINT: "http://127.0.0.1:9",
      ARCHIVE_THROUGH_BLOCK: "50399",
    };
    assert.equal(
      (await handleArchiveSync(request("t".repeat(64)), env, "head")).status,
      401,
    );
  });
});

describe("the api's archive-sync proxy", () => {
  test("forwards GET head and POST blocks to the data role, outside the per-IP speed bump", async () => {
    const seen: string[] = [];
    let limiterCalls = 0;
    const env = {
      DATA_API: {
        fetch(req: Request) {
          seen.push(`${req.method} ${new URL(req.url).pathname}`);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      },
      INTERNAL_SYNC_RATE_LIMITER: {
        limit: async () => {
          limiterCalls += 1;
          return { success: false };
        },
      },
    } as unknown as Env;
    const base = "https://api.metagraph.sh/api/v1/internal/archive-sync";
    const head = await handleRequest(new Request(`${base}/head`), env, {});
    assert.equal(head.status, 200);
    const blocks = await handleRequest(
      new Request(`${base}/blocks`, { method: "POST", body: "{}" }),
      env,
      {},
    );
    assert.equal(blocks.status, 200);
    assert.deepEqual(seen, [
      "GET /api/v1/internal/archive-sync/head",
      "POST /api/v1/internal/archive-sync/blocks",
    ]);
    assert.equal(limiterCalls, 0);
    // One method a path: a POST to head never reaches the data role.
    const wrong = await handleRequest(
      new Request(`${base}/head`, { method: "POST", body: "{}" }),
      env,
      {},
    );
    assert.equal(wrong.status, 405);
    assert.equal(seen.length, 2);
  });
});
