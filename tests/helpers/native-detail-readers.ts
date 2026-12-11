import { afterEach, vi } from "vitest";
import * as block from "../../src/chain-core-block.ts";
import * as core from "../../src/chain-core-detail.ts";
import { DEFAULT_CHAIN_NETWORK } from "../../src/chain-network.ts";
import { buildBlockExtrinsics, buildExtrinsic } from "../../src/extrinsics.ts";
import {
  buildBlockEvents,
  formatAccountEvent,
} from "../../src/account-events.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

type Row = Record<string, unknown>;
type Family = "extrinsics" | "account_events" | "chain_events";
type Page = { limit: number; offset?: number | null };

/** What the chain core holds for the one-block detail reads. */
export interface ChainCoreDetailSource {
  /** One block's rows of a family, in read order; null for a failed read. */
  block(env: unknown, table: Family, height: number): Promise<Row[] | null>;
  /** The row a hash names, or null when the core holds none. */
  hash(
    env: unknown,
    table: "blocks" | "extrinsics",
    hash: string,
  ): Promise<Row | null>;
}

const HASH = /^0x[0-9a-f]{64}$/i;
const WHOLE = { floor: 0, head: 2 ** 32, headObservedAt: null };

/**
 * The chain core's one-block detail over `source`, held whole from genesis:
 * every height is covered, so an answer -- empty or not -- is a measurement,
 * and a failed read is a gap. The routing's own rules (a ref that names
 * nothing is a miss, and so is every ref off mainnet) are restated here,
 * because answerBlockDetail calls its readers inside its own module, where no
 * spy reaches. `applies(env)` false keeps the real readers. Returns the undo.
 */
export function chainCoreDetailDouble(
  source: ChainCoreDetailSource,
  applies: (env: unknown) => boolean = () => true,
): () => void {
  const real = {
    block: core.answerBlockDetail,
    extrinsic: core.answerExtrinsicDetail,
    blockExtrinsics: core.loadBlockExtrinsicsHotTier,
    blockEvents: core.loadBlockEventsHotTier,
    detail: core.loadExtrinsicHotTier,
  };
  const answerBlock = async (
    env: unknown,
    ref: string,
    ops: { hot: (height: number) => Promise<unknown> },
    network = DEFAULT_CHAIN_NETWORK,
  ) => {
    if (!applies(env)) return real.block(env, ref, ops, network);
    if (network !== DEFAULT_CHAIN_NETWORK) return { kind: "miss" };
    const hash = String(ref).trim();
    const named = /^\d+$/.test(ref)
      ? ref
      : HASH.test(hash)
        ? (await source.hash(env, "blocks", hash))?.block_number
        : null;
    const height = named == null ? NaN : Number(named);
    if (!Number.isSafeInteger(height)) return { kind: "miss" };
    const data = await ops.hot(height);
    return data
      ? { kind: "answer", data }
      : { kind: "gap", block: height, seam: 0, coverage: WHOLE };
  };
  const answerExtrinsic = async (
    env: unknown,
    ref: string,
    network = DEFAULT_CHAIN_NETWORK,
  ) => {
    if (!applies(env)) return real.extrinsic(env, ref, network);
    const composite = /^(\d+)-(\d+)$/.exec(String(ref).trim());
    if (composite)
      return core.answerBlockDetail(
        env,
        composite[1]!,
        { hot: () => core.loadExtrinsicHotTier(env, ref) },
        network,
      );
    if (network !== DEFAULT_CHAIN_NETWORK) return { kind: "miss" };
    const data = await core.loadExtrinsicHotTier(env, ref);
    return data ? { kind: "answer", data } : { kind: "miss" };
  };
  const blockExtrinsics = async (
    env: unknown,
    ref: string,
    height: number,
    page: Page,
  ) => {
    if (!applies(env)) return real.blockExtrinsics(env, ref, height, page);
    const rows = await source.block(env, "extrinsics", height);
    if (rows === null) return null;
    const offset = page.offset ?? 0;
    return buildBlockExtrinsics(
      rows.slice(offset, offset + page.limit),
      ref,
      height,
      { limit: page.limit, offset },
    );
  };
  const blockEvents = async (
    env: unknown,
    ref: string,
    height: number,
    page: Page,
  ) => {
    if (!applies(env)) return real.blockEvents(env, ref, height, page);
    const rows = await source.block(env, "account_events", height);
    if (rows === null) return null;
    const offset = page.offset ?? 0;
    return buildBlockEvents(
      rows.slice(offset, offset + page.limit),
      ref,
      height,
      { limit: page.limit, offset, totalCount: rows.length },
    );
  };
  const extrinsicDetail = async (env: unknown, ref: string) => {
    if (!applies(env)) return real.detail(env, ref);
    const trimmed = String(ref).trim();
    const composite = /^(\d+)-(\d+)$/.exec(trimmed);
    let row: Row | null | undefined = null;
    if (composite) {
      const rows = await source.block(env, "extrinsics", Number(composite[1]));
      if (rows === null) return null;
      row = rows.find(
        (r) => Number(r.extrinsic_index) === Number(composite[2]),
      );
    } else if (HASH.test(trimmed)) {
      row = await source.hash(env, "extrinsics", trimmed);
    }
    if (!row) return null;
    const at = Number(row.block_number);
    const index = Number(row.extrinsic_index);
    // Events failing is not a reason to withhold the extrinsic.
    const own = async (table: Family) =>
      ((await source.block(env, table, at)) ?? []).filter(
        (r) => Number(r.extrinsic_index) === index,
      );
    const events = await own("account_events");
    const chainEvents = await own("chain_events");
    return buildExtrinsic(
      row,
      ref,
      events.map((r) => formatAccountEvent(r)).filter(Boolean),
      chainEvents.map((r) => core.formatChainEvent(r)).filter(Boolean),
    );
  };
  const restores = [
    stub("answerBlockDetail", answerBlock),
    stub("answerExtrinsicDetail", answerExtrinsic),
    stub("loadBlockExtrinsicsHotTier", blockExtrinsics),
    stub("loadBlockEventsHotTier", blockEvents),
    stub("loadExtrinsicHotTier", extrinsicDetail),
  ];
  return () => {
    for (const restore of restores) restore();
  };
}

/** Replace one chain-core reader; returns the undo. */
function stub(name: string, impl: unknown): () => void {
  const spy = vi.spyOn(core, name as "answerBlockDetail");
  spy.mockImplementation(impl as never);
  return () => spy.mockRestore();
}

/** Surface-wiring fixture at the chain core's boundary. The actual formatters,
 * input guards, seam/cursor composition and REST/MCP/GraphQL dispatch still run.
 * The extrinsic feeds, one block's header and its detail read the chain core,
 * held here whole from genesis. `block` and `hash` record each read by table
 * and height or hash, and what they resolve is what the core holds: rows, `[]`
 * for a block it does not hold, `null` for a failed read, `undefined` for no
 * core. */
export function nativeDetailReaders(input: {
  blocks?: Row[];
  extrinsics?: Row[];
  account_events?: Row[] | null;
  chain_events?: Row[];
}) {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  const extrinsicFeed = vi
    .spyOn(core, "loadExtrinsicsHeadHotTier")
    .mockResolvedValue(
      (input.extrinsics ?? []).map((row) =>
        Object.assign(
          {
            block_number: null,
            extrinsic_index: null,
            extrinsic_hash: null,
            signer: null,
            call_module: null,
            call_function: null,
            success: null,
            fee_tao: null,
            tip_tao: null,
            call_args: null,
            observed_at: null,
          },
          row,
        ),
      ),
    );
  const coverage = vi
    .spyOn(core, "chainDetailCoverage")
    .mockResolvedValue(WHOLE);
  const byHeight = vi.fn(
    async (
      _env: unknown,
      table: "blocks" | Family,
      height: number,
      _network?: string,
    ): Promise<Row[] | null | undefined> => {
      const rows = input[table];
      return rows === null
        ? null
        : (rows ?? []).filter((row) => Number(row.block_number) === height);
    },
  );
  const byHash = vi.fn(
    async (
      _env: unknown,
      table: "blocks" | "extrinsics",
      value: string,
      _network?: string,
    ): Promise<Row | never[] | null | undefined> =>
      (input[table] ?? []).find(
        (row) =>
          row[table === "blocks" ? "block_hash" : "extrinsic_hash"] === value,
      ) ?? [],
  );
  const held = (height: number) =>
    (input.blocks ?? []).some((row) => Number(row.block_number) === height);
  const header = vi
    .spyOn(block, "readChainCoreBlock")
    .mockImplementation(async (env, network, ref) => {
      const found =
        typeof ref === "number"
          ? await byHeight(env, "blocks", ref, network)
          : await byHash(env, "blocks", ref, network);
      if (found === undefined) return undefined;
      if (found === null) throw new Error("chain core unavailable");
      const row = Array.isArray(found) ? found[0] : found;
      if (!row) return null;
      const n = Number(row.block_number);
      return {
        row,
        neighbours: {
          ...(held(n - 1) ? { prev: n - 1 } : {}),
          ...(held(n + 1) ? { next: n + 1 } : {}),
        },
      };
    });
  const detail = chainCoreDetailDouble({
    block: async (env, table, height) =>
      (await byHeight(env, table, height)) ?? null,
    hash: async (env, table, value) => {
      const found = await byHash(env, table, value);
      return found && !Array.isArray(found) ? found : null;
    },
  });
  const restore = () => {
    extrinsicFeed.mockRestore();
    coverage.mockRestore();
    header.mockRestore();
    detail();
  };
  cleanups.push(restore);
  return {
    get length() {
      return (
        extrinsicFeed.mock.calls.length +
        byHeight.mock.calls.length +
        byHash.mock.calls.length
      );
    },
    extrinsicFeed,
    block: byHeight,
    hash: byHash,
    env: { METAGRAPH_ARCHIVE: { get: async () => null } },
    restore,
  };
}
