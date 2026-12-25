import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  accountInfoBalances,
  accountInfoTotalRao,
  BALANCE_NEGATIVE_KV_TTL,
  BALANCE_RPC_TIMEOUT_MS,
  isFinneySs58Address,
  loadAccountBalance,
  systemAccountStorageKey,
  ACCOUNT_BALANCE_FIELD_SOURCES,
} from "../src/account-balance.ts";
import {
  accountIdFromSs58,
  isFinneySs58Address as leafSs58Validator,
} from "../src/finney-ss58.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { mockEnv, type Row } from "./row-type.ts";

const SS58 = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";

function uintLeHex(value: bigint, width: number): string {
  let hex = "";
  let rest = BigInt(value);
  for (let index = 0; index < width; index += 1) {
    hex += Number(rest & 0xffn)
      .toString(16)
      .padStart(2, "0");
    rest >>= 8n;
  }
  return hex;
}

// A minimal u128-layout AccountInfo blob (48 bytes): header (4×u32) then
// free + reserved as u128 LE — the compatibility shape, NOT what live finney
// returns (see accountInfoU64Hex).
function accountInfoHex(freeRao: bigint, reservedRao: bigint): string {
  return `0x${"00000000".repeat(4)}${uintLeHex(freeRao, 16)}${uintLeHex(reservedRao, 16)}`;
}

// The live finney shape (#8239): subtensor Balance = u64, so AccountData is
// free u64 + reserved u64 + frozen u64 + flags u128 → 56 bytes total.
function accountInfoU64Hex(
  freeRao: bigint,
  reservedRao: bigint,
  frozenRao = 0n,
  flags = 0x80000000000000000000000000000000n, // FRAME's new-logic flag bit
): string {
  return `0x${"00000000".repeat(4)}${uintLeHex(freeRao, 8)}${uintLeHex(reservedRao, 8)}${uintLeHex(frozenRao, 8)}${uintLeHex(flags, 16)}`;
}

// A full u128 AccountData (80 bytes): free/reserved/frozen/flags, u128 each.
function accountInfoU128FullHex(
  freeRao: bigint,
  reservedRao: bigint,
  frozenRao = 0n,
  flags = 0n,
): string {
  return `0x${"00000000".repeat(4)}${uintLeHex(freeRao, 16)}${uintLeHex(reservedRao, 16)}${uintLeHex(frozenRao, 16)}${uintLeHex(flags, 16)}`;
}

// Captured live from finney state_getStorage for a coldkey with a nonzero
// reserved balance: nonce 685, free 1_850_761_846 rao, reserved 126_000_000
// rao, frozen 0, flags high-bit set. The pre-#8239 u128 decode read this as
// ~2.32e27 rao because the u128 "free" read spanned free+reserved.
const REAL_FINNEY_BLOB =
  "0xad0200000100000001000000000000007662506e00000000809b8207000000" +
  "00000000000000000000000000000000000000000000000080";
const REAL_FINNEY_TOTAL_RAO = 1_850_761_846n + 126_000_000n;

describe("isFinneySs58Address", () => {
  test("the compatibility export retains the pure serving validator", () => {
    assert.equal(isFinneySs58Address, leafSs58Validator);
  });

  test("the extracted decoder preserves captured AccountId bytes", () => {
    // Captured Sudo::Key fixture, also qualified in tests/ss58.test.ts.
    const address = "5DcSqBNqCmfdJZRGFSwwcRb2dZdJHZuKK8Tb1Gx8gbmF5E8s";
    assert.equal(leafSs58Validator(address), true);
    assert.equal(
      Buffer.from(accountIdFromSs58(address)!).toString("hex"),
      "4471816662ea3cfadc9868e5f083e26a3be6706b8d8dad7fbef565983afb3556",
    );
  });

  test("the pure validator rejects malformed length, alphabet, prefix and checksum", () => {
    for (const value of [
      "",
      SS58 + SS58,
      `0${SS58.slice(1)}`,
      "1".repeat(47),
      encodeAccountId32(new Uint8Array(32).fill(255), 43)!,
      `${SS58.slice(0, -3)}${SS58.at(-3) === "1" ? "2" : "1"}${SS58.slice(-2)}`,
    ])
      assert.equal(leafSs58Validator(value), false, value);
    assert.equal(accountIdFromSs58("invalid"), null);
    assert.equal(accountIdFromSs58("1".repeat(47)), null);
  });

  test("accepts a valid finney address", () => {
    assert.equal(isFinneySs58Address(SS58), true);
  });

  test("rejects malformed captures", () => {
    assert.equal(isFinneySs58Address("notanss58address"), false);
    assert.equal(
      isFinneySs58Address("5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXc6TYeyZ1km1"),
      false,
    );
  });

  test("rejects a finney-shaped address with a bad SS58 checksum", () => {
    // Same prefix/length as SS58 but last base58 digit flipped → checksum mismatch.
    const badChecksum = `${SS58.slice(0, -1)}4`;
    assert.notEqual(badChecksum, SS58);
    assert.equal(isFinneySs58Address(badChecksum), false);
  });
});

describe("systemAccountStorageKey", () => {
  test("derives twox128(System)++twox128(Account)++blake2_128Concat(accountId)", () => {
    const accountId = Uint8Array.from({ length: 32 }, (_, i) => i);
    const key = systemAccountStorageKey(accountId);
    // 0x + 32-byte prefix + 16-byte blake2_128 + 32-byte accountId = 160 hex chars.
    assert.equal(key.length, 2 + 64 + 32 + 64);
    assert.match(
      key,
      /^0x26aa394eea5630e07c48ae0c9558cef7b99d880ec681799c0cf30e8886371da9/,
    );
    // blake2_128Concat appends the raw key, so the accountId is the tail verbatim.
    assert.ok(
      key.endsWith(
        "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
      ),
    );
  });
});

// TAKES THE RESULT, NOT THE ENVELOPE (#11194). The envelope is now parsed by
// `chainRpc` -- `safeParse` against ChainRpcEnvelopeSchema, throwing on a
// non-2xx, a non-JSON body, a body that is not an envelope, or an envelope
// carrying `error`. So the error case that used to be asserted here moved to
// the ChainRpc describe below rather than being dropped; what is left is what
// this function was always really doing: decoding a SCALE blob.
describe("accountInfoTotalRao", () => {
  test("sums free + reserved from a SCALE AccountInfo blob", () => {
    assert.equal(accountInfoTotalRao(accountInfoHex(7n, 3n)), 10n);
  });

  test("decodes the live finney u64 layout — reserved > 0 must not corrupt free (#8239)", () => {
    // The real captured blob: the u128 misread returned ~2.32e27 rao here.
    assert.equal(accountInfoTotalRao(REAL_FINNEY_BLOB), REAL_FINNEY_TOTAL_RAO);
  });

  test("decodes a synthetic 56-byte u64 blob with nonzero frozen and flags", () => {
    assert.equal(
      accountInfoTotalRao(
        accountInfoU64Hex(5_000_000_000n, 250_000_000n, 111n),
      ),
      5_250_000_000n,
    );
  });

  test("u64-layout blobs with reserved = 0 decode to the same value as before", () => {
    // Accounts with reserved = 0 were accidentally correct pre-fix; lock that in.
    assert.equal(
      accountInfoTotalRao(accountInfoU64Hex(13_687_971_778n, 0n)),
      13_687_971_778n,
    );
  });

  test("decodes a full 80-byte u128 AccountData at the u128 offsets", () => {
    assert.equal(
      accountInfoTotalRao(
        accountInfoU128FullHex(2_000_000_000n, 500_000_000n, 42n, 1n),
      ),
      2_500_000_000n,
    );
  });

  test("treats an absent storage entry as a zero balance", () => {
    // Both spellings: `result: null` from the node, and a validated envelope
    // that carried no `result` key at all -- the schema makes it optional.
    assert.equal(accountInfoTotalRao(null), 0n);
    assert.equal(accountInfoTotalRao(undefined), 0n);
  });

  test("returns null for a non-string result", () => {
    assert.equal(accountInfoTotalRao(42), null);
  });

  test("returns null for a truncated or non-hex blob", () => {
    assert.equal(accountInfoTotalRao("0xdeadbeef"), null);
    assert.equal(accountInfoTotalRao("0xzz"), null);
    assert.equal(accountInfoTotalRao("0x123"), null);
    assert.equal(accountInfoTotalRao("0x"), null);
  });

  test("tolerates a blob without the 0x prefix", () => {
    assert.equal(accountInfoTotalRao(accountInfoHex(7n, 3n).slice(2)), 10n);
  });
});

describe("accountInfoBalances", () => {
  test("splits the live finney u64 blob into free, reserved and frozen", () => {
    assert.deepEqual(accountInfoBalances(REAL_FINNEY_BLOB), {
      free: 1_850_761_846n,
      reserved: 126_000_000n,
      frozen: 0n,
    });
    assert.deepEqual(
      accountInfoBalances(
        accountInfoU64Hex(5_000_000_000n, 250_000_000n, 111n),
      ),
      { free: 5_000_000_000n, reserved: 250_000_000n, frozen: 111n },
    );
  });

  test("reads frozen at the u128 offset of a full AccountData", () => {
    assert.deepEqual(
      accountInfoBalances(
        accountInfoU128FullHex(2_000_000_000n, 500_000_000n, 42n, 1n),
      ),
      { free: 2_000_000_000n, reserved: 500_000_000n, frozen: 42n },
    );
  });

  test("the free+reserved pair carries no frozen field, so frozen is null", () => {
    assert.deepEqual(accountInfoBalances(accountInfoHex(7n, 3n)), {
      free: 7n,
      reserved: 3n,
      frozen: null,
    });
  });

  test("an absent entry is all zero and an undecodable blob is null", () => {
    assert.deepEqual(accountInfoBalances(null), {
      free: 0n,
      reserved: 0n,
      frozen: 0n,
    });
    assert.equal(accountInfoBalances("0xdeadbeef"), null);
    assert.equal(accountInfoBalances(42), null);
  });
});

describe("loadAccountBalance", () => {
  test("reads System::Account storage and sums free + reserved into TAO", async () => {
    const orig = globalThis.fetch;
    let sentBody: Row | undefined;
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      sentBody = JSON.parse(init.body as string);
      return {
        ok: true,
        json: async () => ({
          jsonrpc: "2.0",
          id: 1,
          result: accountInfoHex(2_000_000_000n, 500_000_000n),
        }),
      };
    }) as unknown as typeof fetch;
    try {
      const data = await loadAccountBalance(mockEnv(), SS58);
      assert.equal(data.ss58, SS58);
      assert.equal(data.balance_tao, 2.5);
      assert.equal(data.free_tao, 2);
      assert.equal(data.reserved_tao, 0.5);
      // The compatibility pair has no frozen field: unmeasured, not zero.
      assert.equal(data.frozen_tao, null);
      // #6506: system_account is not a real RPC method — the loader must do a
      // raw System::Account storage read instead.
      assert.equal(sentBody!.method, "state_getStorage");
      assert.match(sentBody!.params[0], /^0x26aa394eea5630e07c48ae0c9558cef7/);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("returns balance_tao:null for an address that isn't a decodable ss58", async () => {
    // Routes shape-check with isFinneySs58Address first, but the loader itself
    // must stay schema-stable rather than throw if handed a bad address.
    const orig = globalThis.fetch;
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      return { ok: true, json: async () => ({ result: null }) };
    }) as unknown as typeof fetch;
    try {
      const data = await loadAccountBalance(mockEnv(), "notavalidss58address");
      assert.equal(data.balance_tao, null);
      assert.equal(
        fetched,
        false,
        "must not query the node without an AccountId",
      );
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("resolves a never-seen account (no storage entry) to 0, not null", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({ jsonrpc: "2.0", id: 1, result: null }),
    })) as unknown as typeof fetch;
    try {
      const data = await loadAccountBalance(mockEnv(), SS58);
      assert.equal(data.balance_tao, 0);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("returns balance_tao:null when the node reports an RPC error", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32601, message: "Method not found" },
      }),
    })) as unknown as typeof fetch;
    try {
      const data = await loadAccountBalance(mockEnv(), SS58);
      assert.equal(data.balance_tao, null);
      assert.equal(data.free_tao, null);
      assert.equal(data.reserved_tao, null);
      assert.equal(data.frozen_tao, null);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("serves from KV cache when present", async () => {
    const cached = {
      schema_version: 1,
      ss58: SS58,
      balance_tao: 9.99,
      queried_at: "2026-01-01T00:00:00.000Z",
    };
    const env = {
      METAGRAPH_CONTROL: {
        async get() {
          return cached;
        },
      },
    };
    let fetchCalled = false;
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return { ok: false };
    }) as unknown as typeof fetch;
    try {
      const data = await loadAccountBalance(mockEnv(env), SS58);
      // The cached body verbatim, PLUS provenance (#9108) -- attached outside
      // the cache, so an entry written before the map existed still comes
      // back with one. The holds are read beside the cache; none are bound.
      assert.deepEqual(data, {
        ...cached,
        field_sources: ACCOUNT_BALANCE_FIELD_SOURCES,
        holds: null,
        freezes: null,
        holds_block: null,
      });
      assert.equal(fetchCalled, false);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("negative-caches RPC failures with the short TTL", async () => {
    let putKey: string | undefined;
    let putValue: Row | undefined;
    let putOptions: Row | undefined;
    const env = {
      METAGRAPH_CONTROL: {
        async get() {
          return null;
        },
        async put(key: string, value: string, options: Row) {
          putKey = key;
          putValue = JSON.parse(value);
          putOptions = options;
        },
      },
    };
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: false,
    })) as unknown as typeof fetch;
    try {
      const data = await loadAccountBalance(mockEnv(env), SS58);
      assert.equal(data.balance_tao, null);
      assert.equal(putKey, `balance:${SS58}:failure:v1`);
      assert.equal(putValue!.value.balance_tao, null);
      assert.equal(
        putOptions!.expirationTtl,
        Math.max(60, BALANCE_NEGATIVE_KV_TTL),
      );
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("returns balance_tao:null when finney RPC times out (#2075)", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async (
      _url: unknown,
      init: RequestInit | undefined,
    ) => {
      assert.ok(init?.signal, "finney fetch must pass AbortSignal.timeout");
      const err = new Error("The operation timed out.");
      err.name = "TimeoutError";
      throw err;
    }) as unknown as typeof fetch;
    try {
      const data = await loadAccountBalance(mockEnv(), SS58);
      assert.equal(data.ss58, SS58);
      assert.equal(data.balance_tao, null);
      assert.ok(data.queried_at);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("passes AbortSignal.timeout to the finney fetch", async () => {
    let seenSignal: AbortSignal | null | undefined;
    const orig = globalThis.fetch;
    globalThis.fetch = (async (
      _url: unknown,
      init: RequestInit | undefined,
    ) => {
      seenSignal = init?.signal;
      return {
        ok: true,
        json: async () => ({
          jsonrpc: "2.0",
          id: 1,
          result: { data: { free: 1_000_000_000, reserved: 0 } },
        }),
      };
    }) as unknown as typeof fetch;
    try {
      await loadAccountBalance(mockEnv(), SS58);
      assert.ok(seenSignal);
      assert.equal(typeof seenSignal!.aborted, "boolean");
      assert.equal(BALANCE_RPC_TIMEOUT_MS, 5000);
    } finally {
      globalThis.fetch = orig;
    }
  });
});

// Mainnet reads typed state (state.balances) through BALANCE_STORE; the
// RPC above stays the reader for a non-default network and for a process
// with no state store bound.
describe("loadAccountBalance from typed state", () => {
  const OBSERVED_MS = Date.UTC(2026, 11, 10, 6, 0, 0);

  function storeEnv(
    current: (account: string) => Promise<unknown>,
    extra: Row = {},
  ) {
    return mockEnv({ BALANCE_STORE: { current }, ...extra });
  }

  function failFetch() {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("the chain must not be read on mainnet");
    }) as unknown as typeof fetch;
    return () => {
      globalThis.fetch = orig;
    };
  }

  test("answers free, reserved and frozen from the stored row, never the RPC", async () => {
    const restore = failFetch();
    const asked: string[] = [];
    try {
      const data = await loadAccountBalance(
        storeEnv(async (account) => {
          asked.push(account);
          return {
            free: "2000000000",
            reserved: "500000000",
            frozen: "1000000000",
            observed_block: "7000000",
            observed_ms: String(OBSERVED_MS),
          };
        }),
        SS58,
      );
      assert.deepEqual(asked, [SS58]);
      assert.equal(data.balance_tao, 2.5);
      assert.equal(data.free_tao, 2);
      assert.equal(data.reserved_tao, 0.5);
      assert.equal(data.frozen_tao, 1);
      // When the producer read the chain, not when the route was asked.
      assert.equal(data.queried_at, new Date(OBSERVED_MS).toISOString());
      assert.equal(data.queried_at_block, 7_000_000);
      assert.deepEqual(data.field_sources, ACCOUNT_BALANCE_FIELD_SOURCES);
    } finally {
      restore();
    }
  });

  test("an account the observed pass holds no row for is a measured zero", async () => {
    const restore = failFetch();
    try {
      const data = await loadAccountBalance(
        storeEnv(async () => ({
          free: null,
          reserved: null,
          frozen: null,
          observed_block: "7000000",
          observed_ms: String(OBSERVED_MS),
        })),
        SS58,
      );
      assert.equal(data.balance_tao, 0);
      assert.equal(data.free_tao, 0);
      assert.equal(data.reserved_tao, 0);
      assert.equal(data.frozen_tao, 0);
    } finally {
      restore();
    }
  });

  test("no whole balances pass yet, a failed read or a malformed cell is null, never zero", async () => {
    const restore = failFetch();
    try {
      for (const current of [
        async () => null,
        async () => {
          throw new Error("connection refused");
        },
        async () => ({
          free: "-1",
          reserved: "0",
          frozen: "0",
          observed_block: "7000000",
          observed_ms: String(OBSERVED_MS),
        }),
        async () => ({
          free: "1",
          reserved: "0.5",
          frozen: "0",
          observed_block: "7000000",
          observed_ms: String(OBSERVED_MS),
        }),
        async () => ({
          free: "1",
          reserved: "0",
          frozen: true,
          observed_block: "7000000",
          observed_ms: String(OBSERVED_MS),
        }),
        // An observation time that is not a positive integer is no pass.
        async () => ({
          free: "1",
          reserved: "0",
          frozen: "0",
          observed_block: "7000000",
          observed_ms: "0",
        }),
        async () => ({
          free: "1",
          reserved: "0",
          frozen: "0",
          observed_block: "7000000",
          observed_ms: "later",
        }),
      ]) {
        const data = await loadAccountBalance(storeEnv(current), SS58);
        assert.equal(data.balance_tao, null);
        assert.equal(data.free_tao, null);
        assert.equal(data.reserved_tao, null);
        assert.equal(data.frozen_tao, null);
        assert.ok(data.queried_at);
      }
      // No pass was read, so no block is claimed.
      const none = await loadAccountBalance(
        storeEnv(async () => null),
        SS58,
      );
      assert.equal(none.queried_at_block, null);
    } finally {
      restore();
    }
  });

  test("a pass whose block cannot be read still answers, with no block claimed", async () => {
    const restore = failFetch();
    try {
      const data = await loadAccountBalance(
        storeEnv(async () => ({
          free: "1000000000",
          reserved: "0",
          frozen: "0",
          observed_block: "latest",
          observed_ms: String(OBSERVED_MS),
        })),
        SS58,
      );
      assert.equal(data.balance_tao, 1);
      assert.equal(data.queried_at, new Date(OBSERVED_MS).toISOString());
      assert.equal(data.queried_at_block, null);
    } finally {
      restore();
    }
  });

  test("numeric cells read as rao like decimal text", async () => {
    const restore = failFetch();
    try {
      const data = await loadAccountBalance(
        storeEnv(async () => ({
          free: 1_000_000_000,
          reserved: 0,
          frozen: 0,
          observed_block: "7000000",
          observed_ms: String(OBSERVED_MS),
        })),
        SS58,
      );
      assert.equal(data.balance_tao, 1);
    } finally {
      restore();
    }
  });

  test("an address that does not decode never reaches the store", async () => {
    const restore = failFetch();
    let asked = 0;
    try {
      const data = await loadAccountBalance(
        storeEnv(async () => {
          asked += 1;
          return null;
        }),
        "not-an-address",
      );
      assert.equal(asked, 0);
      assert.equal(data.balance_tao, null);
      assert.equal(data.ss58, "not-an-address");
    } finally {
      restore();
    }
  });

  test("a non-default network keeps the live storage read", async () => {
    const orig = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = (async () => {
      fetched += 1;
      return {
        ok: true,
        json: async () => ({
          jsonrpc: "2.0",
          id: 1,
          result: accountInfoU64Hex(3_000_000_000n, 0n),
        }),
      };
    }) as unknown as typeof fetch;
    try {
      const data = await loadAccountBalance(
        storeEnv(async () => {
          throw new Error("typed state has no testnet");
        }),
        SS58,
        "testnet",
      );
      assert.equal(fetched, 1);
      assert.equal(data.balance_tao, 3);
      // The request-time storage read names no block.
      assert.equal(data.queried_at_block, null);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("a store bound with the wrong shape is a configuration error", async () => {
    await assert.rejects(
      loadAccountBalance(mockEnv({ BALANCE_STORE: {} }), SS58),
      /Invalid native balance store/,
    );
  });
});
