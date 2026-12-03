// One fixture per chain-detail scenario #12027 names, read through the same
// derivations the block, extrinsic and event pages render from: a successful
// call, a failed one, a batch, a proxy, a call whose decode is pending, one
// with no economic effect, a record that is pruned or not indexed, and a
// block that carries a runtime transition. Each asserts what the reader sees,
// so a scenario that starts rendering as another (pending as failed, a batch
// as an empty call) fails here by name.
import { describe, expect, it } from "vitest";
import type { Block, ChainEvent, Extrinsic } from "@/lib/metagraphed/types";
import {
  argRows,
  blockFacts,
  eventArgRows,
  eventExtrinsicHref,
  eventHref,
  eventLabel,
  extrinsicEventsEmpty,
  extrinsicFacts,
  extrinsicTitle,
} from "./chain-detail-logic";

const fmt = { count: (n: number) => String(n), tao: (n: number) => `${n}τ` };
const facts = (extrinsic: Extrinsic | null) =>
  Object.fromEntries(extrinsicFacts(extrinsic, fmt).map((fact) => [fact.key, fact.value]));

const success = {
  block_number: 5_000_000,
  extrinsic_index: 3,
  call_module: "SubtensorModule",
  call_function: "add_stake",
  call_args: [
    { name: "hotkey", type: "AccountId", value: "5Hot" },
    { name: "netuid", type: "u16", value: 19 },
    { name: "amount_staked", type: "u64", value: 1_000_000_000 },
  ],
  success: true,
  fee_tao: 0.0002,
  tip_tao: 0,
} as unknown as Extrinsic;

const failed = { ...success, extrinsic_index: 4, success: false } as Extrinsic;

const batched = {
  ...success,
  extrinsic_index: 5,
  call_module: "Utility",
  call_function: "batch_all",
  call_args: [
    {
      name: "calls",
      type: "Vec<RuntimeCall>",
      value: [
        { module: "SubtensorModule", function: "add_stake", args: { netuid: 19 } },
        { module: "SubtensorModule", function: "add_stake", args: { netuid: 8 } },
      ],
    },
  ],
} as unknown as Extrinsic;

const proxied = {
  ...success,
  extrinsic_index: 6,
  call_module: "Proxy",
  call_function: "proxy",
  call_args: [
    { name: "real", type: "AccountId", value: "5Real" },
    { name: "force_proxy_type", type: "Option<ProxyType>", value: null },
    { name: "call", type: "RuntimeCall", value: { module: "Balances", function: "transfer" } },
  ],
} as unknown as Extrinsic;

const pendingDecode = {
  block_number: 5_000_001,
  extrinsic_index: 1,
  call_module: null,
  call_function: null,
  call_args: null,
  success: null,
  fee_tao: null,
} as unknown as Extrinsic;

describe("chain detail scenarios (#12027)", () => {
  it("success: the call is named, its arguments listed, and its result is ok", () => {
    expect(extrinsicTitle(success, "0xab")).toBe("SubtensorModule.add_stake");
    expect(argRows(success.call_args).map((row) => row.name)).toEqual([
      "hotkey",
      "netuid",
      "amount_staked",
    ]);
    expect(facts(success)).toMatchObject({
      block: `#${success.block_number}`,
      result: "ok",
      fee: "0.0002τ",
    });
  });

  it("failed: the result says failed, and the fee charged is still shown", () => {
    expect(facts(failed)).toMatchObject({ result: "failed", fee: "0.0002τ" });
  });

  it("batched: the batch is the title and its inner calls stay one readable value", () => {
    expect(extrinsicTitle(batched, "0xab")).toBe("Utility.batch_all");
    const [calls] = argRows(batched.call_args);
    expect(calls).toMatchObject({ name: "calls", type: "Vec<RuntimeCall>" });
    expect(calls!.value).toContain("add_stake");
    expect(calls!.value).toContain('"netuid":8');
  });

  it("proxy: the proxy call is the title, the real account and inner call are arguments", () => {
    expect(extrinsicTitle(proxied, "0xab")).toBe("Proxy.proxy");
    const rows = Object.fromEntries(argRows(proxied.call_args).map((row) => [row.name, row]));
    expect(rows.real!.value).toBe("5Real");
    expect(rows.call!.value).toContain("transfer");
    expect(rows.force_proxy_type!.value).toBe("—");
  });

  it("pending decode: no result is claimed and the title falls back to the identifier", () => {
    expect(extrinsicTitle(pendingDecode, "0xab…cd")).toBe("0xab…cd");
    expect(argRows(pendingDecode.call_args)).toEqual([]);
    expect(facts(pendingDecode)).toEqual({ block: `#${pendingDecode.block_number}` });
  });

  it("no economic effect: the empty raw-event table does not claim a contradiction", () => {
    expect(extrinsicEventsEmpty(0)).toBe("No events are decoded for this extrinsic.");
    expect(extrinsicEventsEmpty(2)).toContain("account-event tier");
  });

  it("pruned or not indexed: no facts are invented and no partial link is built", () => {
    expect(facts(null)).toEqual({});
    expect(extrinsicTitle(null, "5000000-9")).toBe("5000000-9");
    expect(blockFacts(null, fmt)).toEqual([]);
    expect(eventHref({ block_number: null, event_index: 2 } as unknown as ChainEvent)).toBeNull();
    expect(
      eventExtrinsicHref({
        block_number: 5_000_000,
        extrinsic_index: null,
      } as unknown as ChainEvent),
    ).toBeNull();
  });

  it("runtime transition: the block states its spec and the upgrade event is named", () => {
    const block = {
      block_number: 5_000_002,
      block_hash: "0x2",
      extrinsic_count: 2,
      event_count: 6,
      spec_version: 249,
    } as Block;
    expect(blockFacts(block, fmt).find((fact) => fact.key === "spec")?.value).toBe("249");
    const upgrade = {
      block_number: 5_000_002,
      event_index: 4,
      extrinsic_index: 1,
      pallet: "System",
      method: "CodeUpdated",
      args: null,
    } as unknown as ChainEvent;
    expect(eventLabel(upgrade)).toBe("System.CodeUpdated");
    expect(eventArgRows(upgrade.args)).toEqual([]);
    expect(eventHref(upgrade)).toBe("/events/5000002/4");
    expect(eventExtrinsicHref(upgrade)).toBe("/extrinsics/5000002-1");
  });
});
