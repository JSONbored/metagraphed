import { afterEach, vi } from "vitest";
import * as block from "../../src/chain-core-block.ts";
import * as core from "../../src/chain-core-detail.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

type Row = Record<string, unknown>;
/** Surface-wiring fixture at the chain core's boundary. The actual formatters,
 * input guards, seam/cursor composition and REST/MCP/GraphQL dispatch still run.
 * The extrinsic feeds and one block's header read the chain core, held here
 * whole from genesis. `block` and `hash` record each header read by height or
 * hash, and what they resolve is what the core holds: rows, `[]` for a block it
 * does not hold, `null` for a failed read, `undefined` for no core. */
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
    .mockResolvedValue({ floor: 0, head: 2 ** 32, headObservedAt: null });
  const blocks = input.blocks ?? [];
  const byHeight = vi.fn(
    async (
      _env: unknown,
      _table: "blocks",
      height: number,
      _network?: string,
    ): Promise<Row[] | null | undefined> =>
      blocks.filter((row) => Number(row.block_number) === height),
  );
  const byHash = vi.fn(
    async (
      _env: unknown,
      _table: "blocks",
      value: string,
      _network?: string,
    ): Promise<Row | never[] | null | undefined> =>
      blocks.find((row) => row.block_hash === value) ?? [],
  );
  const held = (height: number) =>
    blocks.some((row) => Number(row.block_number) === height);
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
  const restore = () => {
    extrinsicFeed.mockRestore();
    coverage.mockRestore();
    header.mockRestore();
  };
  cleanups.push(restore);
  return {
    get length() {
      return extrinsicFeed.mock.calls.length + header.mock.calls.length;
    },
    extrinsicFeed,
    block: byHeight,
    hash: byHash,
    env: { METAGRAPH_ARCHIVE: { get: async () => null } },
    restore,
  };
}
