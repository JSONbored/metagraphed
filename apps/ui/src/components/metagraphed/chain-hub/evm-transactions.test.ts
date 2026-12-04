import { describe, expect, it } from "vitest";
import type { ChainEvent, EvmTransactionDetail } from "@/lib/metagraphed/types";
import { evmTransactionRawRows, executedTransactionHash } from "./evm-transactions";

const HASH = `0x${"ab".repeat(32)}`;
const executed = (args: unknown): ChainEvent => ({
  block_number: 9_646_015,
  event_index: 4,
  pallet: "Ethereum",
  method: "Executed",
  args,
});

describe("executedTransactionHash", () => {
  it("reads an Executed event's hash, lowercased", () => {
    expect(
      executedTransactionHash(
        executed({ transaction_hash: HASH.toUpperCase().replace("0X", "0x") }),
      ),
    ).toBe(HASH);
  });

  it("is null for any other event, a missing or malformed hash, or no event", () => {
    expect(executedTransactionHash(null)).toBeNull();
    expect(
      executedTransactionHash({ ...executed({ transaction_hash: HASH }), method: "Log" }),
    ).toBeNull();
    expect(executedTransactionHash(executed([HASH]))).toBeNull();
    expect(executedTransactionHash(executed(null))).toBeNull();
    expect(executedTransactionHash(executed({ transaction_hash: 7 }))).toBeNull();
    expect(executedTransactionHash(executed({ transaction_hash: "0x1234" }))).toBeNull();
  });
});

describe("evmTransactionRawRows", () => {
  const detail: EvmTransactionDetail = {
    hash: HASH,
    block_number: 9_646_015,
    event_index: 4,
    observed_at: null,
    from: `0x${"11".repeat(20)}`,
    to: null,
    status: "success",
    value: "0",
    nonce: "3",
    contract_address: null,
    gas_used: 43_128,
    log_count: 2,
  };

  it("is empty with no detail", () => {
    expect(evmTransactionRawRows(null)).toEqual([]);
  });

  it("states the receipt, and a gas figure not yet posted as such, never 0", () => {
    const rows = evmTransactionRawRows(detail);
    expect(rows.map((row) => row.label)).toEqual([
      "evm.status",
      "evm.from",
      "evm.to",
      "evm.value (wei)",
      "evm.nonce",
      "evm.gas_used",
      "evm.logs",
    ]);
    expect(rows.find((row) => row.label === "evm.gas_used")?.value).toBe("43,128");
    const pending = evmTransactionRawRows({
      ...detail,
      gas_used: null,
      status: null,
      contract_address: `0x${"22".repeat(20)}`,
      value: null,
      nonce: null,
    });
    expect(pending.find((row) => row.label === "evm.gas_used")?.value).toBe("not yet posted");
    expect(pending.find((row) => row.label === "evm.status")?.value).toBe("unknown");
    expect(pending.some((row) => row.label === "evm.contract_address")).toBe(true);
  });
});
