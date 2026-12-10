import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  EVM_PRECOMPILE_BY_ADDRESS,
  decodeAbiArgs,
  decodeEvmPrecompileCall,
  findEvmPrecompile,
  functionSelector,
} from "../src/evm-precompiles.ts";

function word(n: string | number) {
  return BigInt(n).toString(16).padStart(64, "0");
}

describe("evm-precompiles registry", () => {
  test("has exactly the 20 real ABI-dispatched precompile addresses", () => {
    assert.equal(EVM_PRECOMPILE_BY_ADDRESS.size, 20);
    assert.equal(
      EVM_PRECOMPILE_BY_ADDRESS.get(
        "0x0000000000000000000000000000000000000803",
      )?.name,
      "Subnet",
    );
    assert.equal(
      EVM_PRECOMPILE_BY_ADDRESS.get(
        "0x0000000000000000000000000000000000000801",
      )?.name,
      "Staking",
    );
    assert.equal(
      EVM_PRECOMPILE_BY_ADDRESS.get(
        "0x0000000000000000000000000000000000000805",
      )?.name,
      "StakingV2",
    );
  });

  test("every function has a unique selector within its own precompile", () => {
    for (const precompile of EVM_PRECOMPILE_BY_ADDRESS.values()) {
      const selectors = precompile.functions.map((f) => f.selector);
      assert.equal(
        new Set(selectors).size,
        selectors.length,
        `${precompile.name} has a duplicate selector`,
      );
      for (const fn of precompile.functions) {
        assert.equal(fn.argTypes.length, fn.argNames.length, fn.signature);
      }
    }
  });

  test("every declared argType is one the decoder reads", () => {
    const base = new Set([
      "address",
      "bool",
      "bytes",
      "bytes4",
      "bytes32",
      "string",
      "uint8",
      "uint16",
      "uint32",
      "uint64",
      "uint128",
      "uint256",
    ]);
    for (const precompile of EVM_PRECOMPILE_BY_ADDRESS.values()) {
      for (const fn of precompile.functions) {
        for (const type of fn.argTypes) {
          assert.ok(base.has(type.replace(/(\[\])+$/, "")), fn.signature);
        }
      }
    }
  });

  test("carries spec 500's direct coldkey swap and the precompiles it added", () => {
    const neuron = EVM_PRECOMPILE_BY_ADDRESS.get(
      "0x0000000000000000000000000000000000000804",
    )!;
    const swap = neuron.functions.find((f) => f.name === "swapColdkey")!;
    assert.equal(swap.signature, "swapColdkey(bytes32)");
    assert.deepEqual(swap.argNames, ["new_coldkey"]);
    // Upstream's neuron.rs set_identity parameter order, which the table
    // takes from the identity vocabulary's owner.
    const identity = neuron.functions.find((f) => f.name === "setIdentity")!;
    assert.deepEqual(identity.argNames, [
      "name",
      "url",
      "github_repo",
      "image",
      "discord",
      "description",
      "additional",
    ]);
    assert.deepEqual(
      [2063, 2064, 2065, 2066, 2067, 2068].map(
        (index) =>
          EVM_PRECOMPILE_BY_ADDRESS.get(
            "0x" + index.toString(16).padStart(40, "0"),
          )?.name,
      ),
      [
        "Scheduler",
        "Drand",
        "Timestamp",
        "RuntimeConfiguration",
        "PrecompileRegistry",
        "Gamma",
      ],
    );
  });

  test("functionSelector matches known independently-verifiable ERC20 selectors", () => {
    // Not in this registry, but a hash-correctness check independent of
    // subtensor -- these two are among the most widely-verified selectors on
    // Ethereum (every ERC20 contract implements them the same way).
    assert.equal(functionSelector("transfer(address,uint256)"), "0xa9059cbb");
    assert.equal(functionSelector("balanceOf(address)"), "0x70a08231");
  });
});

describe("findEvmPrecompile", () => {
  test("finds a real precompile, case-insensitively", () => {
    assert.equal(
      findEvmPrecompile("0x0000000000000000000000000000000000000803")?.name,
      "Subnet",
    );
    assert.equal(
      findEvmPrecompile(
        "0x0000000000000000000000000000000000000803".toUpperCase(),
      )?.name,
      "Subnet",
    );
  });

  test("returns undefined for a non-precompile address or non-string input", () => {
    assert.equal(
      findEvmPrecompile("0x7e4c9cc4b96eeb035aa16f1a73df55252dc7055c"),
      undefined,
    );
    assert.equal(findEvmPrecompile(undefined), undefined);
    assert.equal(findEvmPrecompile(null), undefined);
    assert.equal(findEvmPrecompile(1234), undefined);
  });
});

describe("decodeAbiArgs", () => {
  test("decodes every static scalar type this registry uses", () => {
    const dataHex =
      "0x" +
      word("0x7e4c9cc4b96eeb035aa16f1a73df55252dc7055c") + // address
      word(1) + // bool (true)
      "ab".repeat(32) + // bytes32
      word(255) + // uint8
      word(65535) + // uint16
      word(4294967295) + // uint32
      word("18446744073709551615") + // uint64 (max)
      word(7); // uint128
    const args = decodeAbiArgs(
      [
        "address",
        "bool",
        "bytes32",
        "uint8",
        "uint16",
        "uint32",
        "uint64",
        "uint128",
      ],
      ["a", "b", "c", "d", "e", "f", "g", "h"],
      dataHex,
    );
    assert.equal(args!.a, "0x7e4c9cc4b96eeb035aa16f1a73df55252dc7055c");
    assert.equal(args!.b, true);
    assert.equal(args!.c, "0x" + "ab".repeat(32));
    assert.equal(args!.d, 255);
    assert.equal(args!.e, 65535);
    assert.equal(args!.f, 4294967295);
    assert.equal(args!.g, "18446744073709551615");
    assert.equal(args!.h, "7");
  });

  test("decodes false and a zero uint256", () => {
    const dataHex = "0x" + word(0) + word(0);
    const args = decodeAbiArgs(["bool", "uint256"], ["flag", "n"], dataHex);
    assert.equal(args!.flag, false);
    assert.equal(args!.n, "0");
  });

  test("decodes a dynamic uint16[] array", () => {
    const dataHex =
      "0x" +
      word(32) + // offset to array data (right after this one head word)
      word(3) + // length
      word(10) +
      word(20) +
      word(30);
    const args = decodeAbiArgs(["uint16[]"], ["values"], dataHex);
    assert.deepEqual(args!.values, [10, 20, 30]);
  });

  test("decodes an empty dynamic array", () => {
    const dataHex = "0x" + word(32) + word(0);
    const args = decodeAbiArgs(["uint8[]"], ["values"], dataHex);
    assert.deepEqual(args!.values, []);
  });

  test("returns null for truncated head data", () => {
    assert.equal(decodeAbiArgs(["uint256"], ["n"], "0x0102"), null);
  });

  test("returns null when a dynamic array's offset points past the data", () => {
    const dataHex = "0x" + word(9999);
    assert.equal(decodeAbiArgs(["uint8[]"], ["values"], dataHex), null);
  });

  test("returns null when a dynamic array's declared length overruns the data", () => {
    const dataHex = "0x" + word(32) + word(5) + word(1); // length=5 but only 1 element present
    assert.equal(decodeAbiArgs(["uint16[]"], ["values"], dataHex), null);
  });

  test("returns null for a misaligned (non-word-multiple) offset", () => {
    const dataHex = "0x" + word(31);
    assert.equal(decodeAbiArgs(["uint8[]"], ["values"], dataHex), null);
  });

  test("returns null when the offset is aligned but the length word itself is missing", () => {
    // offset=32 (one word past the head slot) is validly aligned, but the
    // buffer ends exactly at the head slot -- there's no length word at all.
    const dataHex = "0x" + word(32);
    assert.equal(decodeAbiArgs(["uint8[]"], ["values"], dataHex), null);
  });

  test("returns null for an unrecognized static type", () => {
    assert.equal(decodeAbiArgs(["int256"], ["n"], "0x" + word(0)), null);
    assert.equal(
      decodeAbiArgs(["int256[]"], ["n"], "0x" + word(32) + word(1) + word(0)),
      null,
    );
  });

  test("decodes bytes, string and a left-aligned bytes4", () => {
    const dataHex =
      "0x" +
      word(96) + // offset to the bytes tail
      word(160) + // offset to the string tail
      "deadbeef".padEnd(64, "0") + // bytes4
      word(3) +
      "010203".padEnd(64, "0") +
      word(5) +
      "68c3a96c6c".padEnd(64, "0"); // "héll" in UTF-8
    const args = decodeAbiArgs(
      ["bytes", "string", "bytes4"],
      ["data", "text", "sel"],
      dataHex,
    );
    assert.deepEqual(args, {
      data: "0x010203",
      text: "héll",
      sel: "0xdeadbeef",
    });
  });

  test("decodes empty bytes and an empty string", () => {
    const dataHex = "0x" + word(64) + word(96) + word(0) + word(0);
    assert.deepEqual(decodeAbiArgs(["bytes", "string"], ["b", "s"], dataHex), {
      b: "0x",
      s: "",
    });
  });

  test("decodes a nested uint16[][] with offsets relative to its elements", () => {
    const dataHex =
      "0x" +
      word(32) + // offset to the outer array
      word(2) + // two inner arrays
      word(64) + // inner 0, relative to the first element head
      word(128) + // inner 1
      word(1) +
      word(7) +
      word(2) +
      word(8) +
      word(9);
    assert.deepEqual(decodeAbiArgs(["uint16[][]"], ["lists"], dataHex), {
      lists: [[7], [8, 9]],
    });
  });

  test("returns null when bytes overrun the data or a string is not UTF-8", () => {
    assert.equal(
      decodeAbiArgs(["bytes"], ["b"], "0x" + word(32) + word(33) + word(0)),
      null,
    );
    assert.equal(
      decodeAbiArgs(
        ["string"],
        ["s"],
        "0x" + word(32) + word(1) + "ff".padEnd(64, "0"),
      ),
      null,
    );
  });

  test("returns null for a length larger than the calldata", () => {
    assert.equal(
      decodeAbiArgs(["uint8[]"], ["v"], "0x" + word(32) + "ff".repeat(32)),
      null,
    );
  });

  test("declines nested offsets aimed at one shared tail", () => {
    // Three element offsets all point at one two-element tail: eight words of
    // calldata that would otherwise decode into three copies of the tail.
    const dataHex =
      "0x" +
      word(32) + // offset to the outer array
      word(3) + // three inner arrays
      word(96) +
      word(96) +
      word(96) + // every element offset names the same tail
      word(2) +
      word(7) +
      word(8);
    assert.equal(decodeAbiArgs(["uint16[][]"], ["lists"], dataHex), null);
  });

  test("declines two bytes arguments sharing one tail", () => {
    const dataHex =
      "0x" + word(64) + word(64) + word(2) + "abcd".padEnd(64, "0");
    assert.equal(decodeAbiArgs(["bytes", "bytes"], ["a", "b"], dataHex), null);
  });

  test("declines an array whose length outruns the words left to read", () => {
    // length 2 fits in the calldata's size bound but not in its word budget.
    const dataHex = "0x" + word(32) + word(2) + word(5);
    assert.equal(decodeAbiArgs(["uint16[]"], ["v"], dataHex), null);
  });

  test("declines a read past the end even with words left in the budget", () => {
    // The budget counts words, not positions: spare words elsewhere leave
    // budget for a tail that runs off the end, which the bounds still refuse.
    const statics = ["uint256", "uint256"];
    // A length word that would sit exactly at the end of the calldata.
    assert.equal(
      decodeAbiArgs(
        ["uint8[]", ...statics],
        ["v", "a", "b"],
        "0x" + word(128) + word(0) + word(0) + word(0),
      ),
      null,
    );
    // An array whose second element is past the end.
    assert.equal(
      decodeAbiArgs(
        ["uint16[]", ...statics],
        ["v", "a", "b"],
        "0x" +
          word(160) +
          word(0) +
          word(0) +
          word(0) +
          word(0) +
          word(2) +
          word(7),
      ),
      null,
    );
    // bytes whose declared length runs past the end.
    assert.equal(
      decodeAbiArgs(
        ["bytes", ...statics],
        ["b", "a", "c"],
        "0x" +
          word(128) +
          word(0) +
          word(0) +
          word(0) +
          word(40) +
          "ab".repeat(32),
      ),
      null,
    );
  });

  test("returns null when a nested element's offset is misaligned", () => {
    const dataHex = "0x" + word(32) + word(1) + word(31);
    assert.equal(decodeAbiArgs(["uint16[][]"], ["lists"], dataHex), null);
  });

  test("decodes zero args", () => {
    assert.deepEqual(decodeAbiArgs([], [], "0x"), {});
  });
});

describe("decodeEvmPrecompileCall", () => {
  test("decodes a spec 500 swapColdkey call to the Neuron precompile", () => {
    const neuron = "0x0000000000000000000000000000000000000804";
    const fn = EVM_PRECOMPILE_BY_ADDRESS.get(neuron)!.functions.find(
      (f) => f.name === "swapColdkey",
    )!;
    assert.deepEqual(
      decodeEvmPrecompileCall(neuron, fn.selector + "cd".repeat(32)),
      {
        precompile: "Neuron",
        address: neuron,
        function: "swapColdkey",
        signature: "swapColdkey(bytes32)",
        args: { new_coldkey: "0x" + "cd".repeat(32) },
      },
    );
  });

  test("decodes a real precompile call end-to-end", () => {
    const precompile = EVM_PRECOMPILE_BY_ADDRESS.get(
      "0x0000000000000000000000000000000000000805",
    )!;
    const fn = precompile.functions.find(
      (f) => f.name === "getTotalHotkeyStake",
    )!;
    const inputHex = fn.selector + "ab".repeat(32);
    const result = decodeEvmPrecompileCall(
      "0x0000000000000000000000000000000000000805",
      inputHex,
    );
    assert.deepEqual(result, {
      precompile: "StakingV2",
      address: "0x0000000000000000000000000000000000000805",
      function: "getTotalHotkeyStake",
      signature: fn.signature,
      args: { hotkey: "0x" + "ab".repeat(32) },
    });
  });

  test("is case-insensitive on the `to` address", () => {
    const precompile = EVM_PRECOMPILE_BY_ADDRESS.get(
      "0x0000000000000000000000000000000000000805",
    )!;
    const fn = precompile.functions.find(
      (f) => f.name === "getNominatorMinRequiredStake",
    )!;
    const result = decodeEvmPrecompileCall(
      "0x0000000000000000000000000000000000000805".toUpperCase(),
      fn.selector,
    )!;
    assert.equal(result.function, "getNominatorMinRequiredStake");
    assert.deepEqual(result.args, {});
  });

  test("returns null for a non-precompile address", () => {
    assert.equal(
      decodeEvmPrecompileCall(
        "0x7e4c9cc4b96eeb035aa16f1a73df55252dc7055c",
        "0x12345678",
      ),
      null,
    );
  });

  test("identifies the precompile with function:null for an unrecognized selector", () => {
    const result = decodeEvmPrecompileCall(
      "0x0000000000000000000000000000000000000803",
      "0xffffffff",
    );
    assert.deepEqual(result, {
      precompile: "Subnet",
      address: "0x0000000000000000000000000000000000000803",
      function: null,
    });
  });

  test("identifies the precompile with function:null for non-hex input", () => {
    const result = decodeEvmPrecompileCall(
      "0x0000000000000000000000000000000000000803",
      "not-hex-data",
    );
    assert.deepEqual(result, {
      precompile: "Subnet",
      address: "0x0000000000000000000000000000000000000803",
      function: null,
    });
  });

  test("identifies the precompile with function:null for calldata shorter than a selector", () => {
    const result = decodeEvmPrecompileCall(
      "0x0000000000000000000000000000000000000803",
      "0x1234",
    );
    assert.deepEqual(result, {
      precompile: "Subnet",
      address: "0x0000000000000000000000000000000000000803",
      function: null,
    });
  });
});
