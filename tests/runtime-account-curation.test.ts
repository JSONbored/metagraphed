import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountEventsRow } from "../generated/lakehouse/types.ts";
import {
  RUNTIME_CURATED_EVENT_KINDS,
  RUNTIME_CURATION_FIRST_BLOCK,
  type RuntimeAccountCuration,
} from "../schemas-src/artifacts/runtime-account-curation.ts";
import {
  loadRuntimeAccountCuration,
  readRuntimeCurationObject,
  isRuntimeCorrectedRow,
} from "../src/runtime-account-curation.ts";
import * as feeds from "../src/indexed-account-feeds.ts";
import * as coreFeed from "../src/chain-core-account-feed.ts";
import type { AccountFeedGroup } from "../src/history-account-feed-groups.ts";
import { readSelectedHistoryBlock } from "../src/indexed-history-store.ts";
import { parquetReadBudget, r2ParquetSource } from "../src/indexed-parquet.ts";
import * as generationReader from "../src/history-generation.ts";

import {
  loadAccountSummaryProjection,
  accountHistoryFloorMs,
  ACCOUNT_SUMMARY_POINTER_KEY,
  accountSummaryShardKey,
} from "../src/account-summary-projection.ts";

const original = JSON.parse(
  readFileSync(
    new URL(
      "./fixtures/account-feeds/runtime-correction.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as {
  correction: RuntimeAccountCuration;
  old: AccountEventsRow[];
  corrected: AccountEventsRow[];
  tail: AccountEventsRow[];
  objects: Record<string, { etag: string; base64: string }>;
};
const first = RUNTIME_CURATION_FIRST_BLOCK.mainnet;
const pointerKey = "metagraph/runtime-account-curation/v1/mainnet/current.json";
const compare = (a: AccountEventsRow, b: AccountEventsRow) =>
  b.observed_at! - a.observed_at! ||
  b.block_number! - a.block_number! ||
  b.event_index! - a.event_index!;
const expected = [
  ...original.old.filter(
    (r) => r.event_kind === "Transfer" || r.block_number! < first,
  ),
  ...original.corrected,
  ...original.tail,
].sort(compare);

function fixture() {
  const objects = new Map(
    Object.entries(original.objects).map(([key, value]) => [
      key,
      { raw: Buffer.from(value.base64, "base64"), etag: value.etag },
    ]),
  );
  const sizes = new Map<string, number>();
  const put = (key: string, value: unknown) => {
    const raw = Buffer.from(JSON.stringify(value)),
      etag = createHash("md5").update(raw).digest("hex");
    objects.set(key, { raw, etag });
    return { key, etag, bytes: raw.length };
  };
  const manifest = structuredClone(original.correction);
  const key = `metagraph/runtime-account-curation/v1/mainnet/${manifest.selection.generation}/manifest.json`;
  const pointer = {
    version: 1,
    network: "mainnet",
    manifest: put(key, manifest),
  };
  const save = () => {
    pointer.manifest = put(key, manifest);
    put(pointerKey, pointer);
  };
  save();
  const get = vi.fn(async (key: string, options?: R2GetOptions) => {
    const value = objects.get(key);
    if (!value) return null;
    const range =
      options?.range && "offset" in options.range ? options.range : undefined;
    const offset = range?.offset ?? 0,
      length = range?.length ?? value.raw.length;
    return {
      etag: value.etag,
      size: sizes.get(key) ?? value.raw.length,
      range: { offset, length },
      body: new Response(value.raw.subarray(offset, offset + length)).body,
      json: async () => JSON.parse(value.raw.toString()),
    };
  });
  const bucket = { get } as unknown as Pick<R2Bucket, "get">;
  return {
    objects,
    sizes,
    manifest,
    key,
    pointer,
    put,
    save,
    get,
    bucket,
    source: r2ParquetSource(bucket),
    env: { METAGRAPH_ARCHIVE: bucket },
  };
}

describe("runtime account corrections in archived block reads", () => {
  it("uses the same corrected Parquet for block reads on both sides of the closed range", async () => {
    const f = fixture();
    for (const block of [
      first - 1,
      first,
      first + 1,
      first + 2,
      first + 3,
      first + 4,
      first + 5,
    ]) {
      const rows = await readSelectedHistoryBlock(
        f.env,
        "account_events",
        block,
      );
      expect(rows).toEqual(expected.filter((r) => r.block_number === block));
    }
  });

  it("projects corrected block rows without losing the replacement discriminator", async () => {
    const f = fixture();
    const columns = ["amount_tao", "netuid"];
    const rows = await readSelectedHistoryBlock(
      f.env,
      "account_events",
      first,
      "mainnet",
      parquetReadBudget(),
      columns,
    );
    expect(rows).toEqual(
      expected
        .filter((row) => row.block_number === first)
        .map(
          ({ block_number, observed_at, event_kind, amount_tao, netuid }) => ({
            block_number,
            observed_at,
            event_kind,
            amount_tao,
            netuid,
          }),
        ),
    );
  });

  it("preserves the prior block contract before selection", async () => {
    const f = fixture();
    f.objects.delete(pointerKey);
    expect(
      await readSelectedHistoryBlock(f.env, "account_events", first),
    ).toEqual(original.old.filter((r) => r.block_number === first));
  });

  it("fails explicitly on malformed, oversized or out-of-scope selected metadata", async () => {
    const mutations: ((f: ReturnType<typeof fixture>) => void)[] = [
      (f) => {
        f.sizes.set(pointerKey, 8193);
      },
      (f) => {
        f.put(pointerKey, { ...f.pointer, network: "testnet" });
      },
      (f) => {
        f.put(pointerKey, {
          ...f.pointer,
          manifest: { ...f.pointer.manifest, key: "elsewhere.json" },
        });
      },
      (f) => {
        f.put(pointerKey, {
          ...f.pointer,
          manifest: { ...f.pointer.manifest, bytes: 16385 },
        });
      },
      (f) => {
        f.manifest.network = "testnet";
        f.save();
      },
      (f) => {
        f.manifest.selection.network = "testnet";
        f.save();
      },
      (f) => {
        f.manifest.selection.firstBlock++;
        f.save();
      },
      (f) => {
        f.manifest.selection.lastBlock = first - 1;
        f.save();
      },
      (f) => {
        f.manifest.selection.hashManifest = f.manifest.selection.blockManifest;
        f.save();
      },
      (f) => {
        f.manifest.selection.blockManifest.key = "wrong";
        f.save();
      },
      (f) => {
        f.manifest.accountManifest.key = "wrong";
        f.save();
      },
      (f) => {
        f.manifest.sourceProof.key = "wrong";
        f.save();
      },
      (f) => {
        f.manifest.rows++;
        f.save();
      },
      (f) => {
        f.manifest.selection.generation = "e".repeat(64);
        f.manifest.selection.blockManifest.key = `metagraph/indexed-history/v1/mainnet/account_events/generations/${f.manifest.selection.generation}/block-manifest.json`;
        f.manifest.accountManifest.key = `metagraph/indexed-history/v1/mainnet/account_events/generations/${f.manifest.selection.generation}/accounts/v1/manifest.json`;
        f.save();
      },
      (f) => {
        const v = f.objects.get(f.key)!;
        v.raw = Buffer.from("{");
      },
    ];
    for (const mutate of mutations) {
      const f = fixture();
      mutate(f);
      await expect(
        loadRuntimeAccountCuration(
          f.bucket,
          f.source,
          "mainnet",
          parquetReadBudget(),
        ),
      ).rejects.toThrow();
    }
  });

  it("requires matching source snapshots and physical row censuses for the corrected block index", async () => {
    for (const which of ["block-rows", "block-snapshot"] as const) {
      const f = fixture();
      const descriptor = f.manifest.selection.blockManifest;
      const value = JSON.parse(
        f.objects.get(descriptor.key)!.raw.toString(),
      ) as { rows: number; sourceSnapshot: string };
      if (which.endsWith("rows")) value.rows++;
      else value.sourceSnapshot = "123";
      f.manifest.selection.blockManifest = f.put(descriptor.key, value);
      f.save();
      expect(
        await readSelectedHistoryBlock(f.env, "account_events", first),
      ).toBeNull();
    }
  });

  it("checks testnet's independent runtime floor", async () => {
    const f = fixture();
    const correction = structuredClone(f.manifest);
    correction.network = correction.selection.network = "testnet";
    correction.selection.firstBlock = RUNTIME_CURATION_FIRST_BLOCK.testnet;
    correction.selection.lastBlock = correction.selection.firstBlock + 3;
    const replace = (key: string) => key.replace("/mainnet/", "/testnet/");
    correction.selection.blockManifest.key = replace(
      correction.selection.blockManifest.key,
    );
    correction.accountManifest.key = replace(correction.accountManifest.key);
    correction.sourceProof.key = replace(correction.sourceProof.key);
    f.put(replace(pointerKey), {
      version: 1,
      network: "testnet",
      manifest: f.put(replace(f.key), correction),
    });
    expect(
      await loadRuntimeAccountCuration(
        f.bucket,
        f.source,
        "testnet",
        parquetReadBudget(),
      ),
    ).toEqual(correction);
  });

  it("keeps unknown legacy values and rejects unrelated correction rows without masking failure", async () => {
    const f = fixture();
    for (const row of [
      {},
      { block_number: "8765684", event_kind: "RootClaimed" },
      { block_number: first - 1, event_kind: "RootClaimed" },
      { block_number: first + 4, event_kind: "RootClaimed" },
      { block_number: first },
      { block_number: first, event_kind: "Transfer" },
    ])
      expect(isRuntimeCorrectedRow(f.manifest, row)).toBe(false);
    for (const event_kind of RUNTIME_CURATED_EVENT_KINDS)
      expect(
        isRuntimeCorrectedRow(f.manifest, { block_number: first, event_kind }),
      ).toBe(true);
    await expect(
      readRuntimeCurationObject(
        f.source,
        { key: "oversize", etag: "x", bytes: 16385 },
        parquetReadBudget(),
      ),
    ).rejects.toThrow("budget");
    const broken = vi
      .spyOn(generationReader, "readHistoryBlock")
      .mockResolvedValue([{ block_number: first, event_kind: "Transfer" }]);
    try {
      expect(
        await readSelectedHistoryBlock(f.env, "account_events", first),
      ).toBeNull();
    } finally {
      broken.mockRestore();
    }
  });
});

function summaryFixture(accounts: Record<string, unknown>) {
  const f = fixture();
  const through = new Date(original.corrected[0].observed_at!)
    .toISOString()
    .slice(0, 10);
  f.put(ACCOUNT_SUMMARY_POINTER_KEY, {
    schema_version: 1,
    generation: "legacy",
    shard_count: 16,
    generated_at: new Date().toISOString(),
    account_count: Object.keys(accounts).length,
    through,
  });
  for (const account of ["alice", "bob", "absent"])
    f.put(accountSummaryShardKey(account, 16, "legacy"), { accounts });
  return f;
}

const legacyGroup = {
  kind: "Transfer",
  netuid: null,
  count: 2,
  fb: original.old[2].block_number,
  lb: original.old[2].block_number,
  fo: original.old[2].observed_at,
  lo: original.old[2].observed_at,
};

/** A (kind, subnet) group as the chain core folds it. */
const coreGroup = (
  event_kind: string,
  event_count: number,
  observed = original.corrected[1].observed_at!,
): AccountFeedGroup => ({
  event_kind,
  netuid: null,
  event_count,
  total_tao: null,
  total_alpha: null,
  first_block: first,
  last_block: first,
  first_observed: observed,
  last_observed: observed,
});

describe("the runtime's newer kinds beside a legacy lifetime summary", () => {
  // The day rollup declines a block-bounded fold, so the rows answer it.
  const spies: { mockRestore(): void }[] = [];
  const rolled = () =>
    spies.push(
      vi
        .spyOn(coreFeed, "loadChainCoreAccountGroups")
        .mockResolvedValue(undefined),
    );
  const coreRows = (groups: AccountFeedGroup[] | Error) => {
    const spy = vi
      .spyOn(coreFeed, "loadChainCoreAccountFeed")
      .mockImplementation(async () => {
        if (groups instanceof Error) throw groups;
        return groups as never;
      });
    spies.push(spy);
    return spy;
  };
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  it("adds the chain core's recovered kinds to an existing fold without recounting root claims", async () => {
    rolled();
    const read = coreRows([
      coreGroup("BasketDeposited", 1),
      coreGroup("RootClaimed", 3),
      coreGroup("Transfer", 2),
    ]);
    const f = summaryFixture({ alice: [legacyGroup] });
    expect(await loadAccountSummaryProjection(f.env, "alice")).toMatchObject({
      groups: [legacyGroup, { kind: "BasketDeposited", count: 1 }],
      recent: null,
    });
    expect(await accountHistoryFloorMs(f.env, "alice")).toBe(legacyGroup.fo);
    // Both sides of the account, from the first block that emits the kinds.
    const [, selectors] = read.mock.calls[0]!;
    expect(selectors).toEqual(
      (["hotkey", "coldkey"] as const).map((side) => ({
        side,
        account: "alice",
        blockStart: first,
        observedEnd: expect.any(Number),
      })),
    );
  });

  it("keeps the fold whole when the core holds none of the newer kinds", async () => {
    rolled();
    coreRows([coreGroup("RootClaimed", 3)]);
    const f = summaryFixture({
      bob: [{ ...legacyGroup, kind: "RootClaimed" }],
    });
    expect(await loadAccountSummaryProjection(f.env, "bob")).toMatchObject({
      groups: [{ kind: "RootClaimed" }],
      recent: null,
    });
    expect(await loadAccountSummaryProjection(f.env, "absent")).toMatchObject({
      absent: true,
    });
    expect(
      await feeds.loadRuntimeAccountSummaryGroups(f.env, "bob", Date.now()),
    ).toEqual([]);
  });

  it("replaces an old absence receipt with recovered activity and its true floor", async () => {
    rolled();
    coreRows([coreGroup("BasketDeposited", 1)]);
    const f = summaryFixture({});
    expect(await loadAccountSummaryProjection(f.env, "alice")).toMatchObject({
      groups: [{ kind: "BasketDeposited", count: 1 }],
      recent: null,
    });
    expect(await accountHistoryFloorMs(f.env, "alice")).toBe(
      original.corrected[1].observed_at,
    );
  });

  it("keeps a core that cannot answer distinct from a failed read", async () => {
    // No chain core bound: the fold stands as it is.
    expect(
      await feeds.loadRuntimeAccountSummaryGroups({}, "alice", Date.now()),
    ).toBeUndefined();
    // A configured history owner the core cannot answer for is a failure.
    expect(
      await feeds.loadRuntimeAccountSummaryGroups(
        { NATIVE_PROJECTIONS: "enabled" },
        "alice",
        Date.now(),
      ),
    ).toBeNull();
    const f = summaryFixture({ alice: [legacyGroup] });
    expect(await loadAccountSummaryProjection(f.env, "alice")).toMatchObject({
      groups: [legacyGroup],
    });
    // A failed core read fails the summary rather than serving a short fold.
    rolled();
    coreRows(new Error("canceling statement due to statement timeout"));
    expect(
      await feeds.loadRuntimeAccountSummaryGroups(f.env, "alice", Date.now()),
    ).toBeNull();
    expect(await loadAccountSummaryProjection(f.env, "alice")).toBeNull();
  });
});
