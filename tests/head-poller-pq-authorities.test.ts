import assert from "node:assert/strict";
import { blake2b } from "@noble/hashes/blake2.js";
import { test } from "vitest";

import {
  AURA_AUTHORITIES_KEY,
  AURA_PENDING_AUTHORITIES_KEY,
  AURA_ROTATION_BLOCK_AUTHOR_KEY,
  authorFromAuthorities,
  authorityAccountKey,
  type AuraAuthorState,
  decodeAuraAuthorities,
  fetchBlockAt,
  PENDING_AURA_ACCOUNTS_KEY,
  PQ_AURA_FROM_SLOT_KEY,
  resolveAuraAuthor,
} from "../src/head-poller.ts";
import { DEFAULT_SS58_PREFIX, encodeAccountId32 } from "../src/ss58.ts";
import {
  bytesToHex,
  storageMapPrefix,
  twox128,
} from "../src/twox-storage-key.ts";

// Testnet block 8,628,676, the first runtime with spec 500: `Aura.Authorities`
// as its migration rewrote it (five `PqAuthorityId::Legacy` entries, 33 bytes
// each), and the block's slot. The author is the key whose sr25519 signature
// seals this block's header, checked when the fixture was captured.
const TESTNET_BLOCK = 8_628_676;
const TESTNET_AURA_LOG = "0x06617572612004dcec0800000000";
const TESTNET_SLOT = 149_740_548n;
const TESTNET_AUTHORITIES =
  "0x14001e75b4f530b1730be011076358744982ec520ee5a94d6bb33c266557b9cf5378" +
  "0042ce153b96dab67aee77d066eddebde1e5e757eea6e09105aab1ac5e19c9a572" +
  "00fecb47e7efbe8f3bf8c204606a6665cda7301ffa1334264bc3015c4d1661f746" +
  "0058348808a638b97b26b1b8064f3b9e60305abe5e91b531a2e1218c334636ff08" +
  "00a27308cee1bdb535d55abcc7ba2a03deeb3911b41f333e0495a93bbcc73f5e69";
const TESTNET_AUTHOR = "5E4MgAdnX56uBBRPc3XaYkNmMqfEkrufQ7qMuMraqrZnLux5";

const byte = (b: number) => b.toString(16).padStart(2, "0");
const key32 = (b: number) => byte(b).repeat(32);
const compact = (n: number) => byte(n << 2); // single-byte mode, n < 64
const legacy = (b: number) => `00${key32(b)}`;
const compactLength = (n: number) =>
  n < 64 ? compact(n) : `${byte(((n << 2) | 0b01) & 0xff)}${byte(n >> 6)}`;
const pq = (scheme: number, length: number, fill: number) =>
  `01${byte(scheme)}${compactLength(length)}${byte(fill).repeat(length)}`;
const vec = (entries: string[]) =>
  `0x${compact(entries.length)}${entries.join("")}`;
const u64 = (n: bigint) => {
  let out = "";
  for (let i = 0n; i < 8n; i += 1n)
    out += byte(Number((n >> (8n * i)) & 0xffn));
  return out;
};
const u32 = (n: number) => u64(BigInt(n)).slice(0, 8);
const ss58 = (b: number) =>
  encodeAccountId32(new Array(32).fill(b), DEFAULT_SS58_PREFIX);

/** The state for a set, every authority's AuthorityAccount read as unmapped. */
function stateOf(
  authorities: string,
  extra: Partial<AuraAuthorState> = {},
  mapped: Record<string, string> = {},
): AuraAuthorState {
  const ids = [
    ...(decodeAuraAuthorities(authorities)?.authorities ?? []),
    ...(typeof extra.pendingAuthorities === "string"
      ? (decodeAuraAuthorities(`0x${extra.pendingAuthorities.slice(18)}`)
          ?.authorities ?? [])
      : []),
  ];
  const authorityAccounts = new Map<string, unknown>(
    ids.map((id) => [authorityAccountKey(id), null]),
  );
  for (const [entry, account] of Object.entries(mapped)) {
    const id = decodeAuraAuthorities(vec([entry]))!.authorities[0]!;
    authorityAccounts.set(authorityAccountKey(id), `0x${account}`);
  }
  return { authorities, authorityAccounts, ...extra };
}

test("a spec-500 authority set is read as PqAuthorityIds, never at the old stride", () => {
  const decoded = decodeAuraAuthorities(TESTNET_AUTHORITIES);
  assert.ok(decoded);
  assert.equal(decoded.pq, true);
  assert.equal(decoded.authorities.length, 5);
  assert.ok(decoded.authorities.every((entry) => entry.legacy?.length === 32));
  // The 32-byte reader would have read this longer value without complaint
  // and named the wrong key; it now refuses a set it cannot attribute alone.
  assert.equal(authorFromAuthorities(TESTNET_AUTHORITIES, TESTNET_SLOT), null);

  const before = decodeAuraAuthorities(
    `0x${compact(3)}${key32(1)}${key32(2)}${key32(3)}`,
  );
  assert.equal(before?.pq, false);
  assert.equal(before?.authorities.length, 3);
});

test("the testnet block's author is the key that sealed it", () => {
  assert.equal(
    resolveAuraAuthor(
      stateOf(TESTNET_AUTHORITIES),
      TESTNET_SLOT,
      TESTNET_BLOCK,
    ),
    TESTNET_AUTHOR,
  );
});

test("a post-quantum authority is paid to its mapped account, and unmapped names no one", () => {
  const set = vec([legacy(1), pq(3, 80, 0xaa)]);
  // slot 3 % 2 = 1 -> the post-quantum entry.
  assert.equal(resolveAuraAuthor(stateOf(set), 3n, 10), null);
  assert.equal(
    resolveAuraAuthor(
      stateOf(set, {}, { [pq(3, 80, 0xaa)]: key32(0x99) }),
      3n,
      10,
    ),
    ss58(0x99),
  );
});

test("after activation a classical key keeps its own account only while it holds a slot", () => {
  // slot 4 % 2 = 0 -> legacy(1), which is still in the roster.
  const roster = vec([legacy(1), pq(2, 40, 0xbb)]);
  const active = { pqAuraFromSlot: `0x${u64(4n)}` };
  assert.equal(resolveAuraAuthor(stateOf(roster, active), 4n, 10), ss58(1));
  // The pending set has taken over by slot 4 and seals with legacy(3), which
  // the stored roster no longer holds: with no mapping there is no account.
  const takeover = {
    ...active,
    pendingAuthorities: `0x${u64(4n)}${vec([legacy(3)]).slice(2)}`,
  };
  assert.equal(resolveAuraAuthor(stateOf(roster, takeover), 4n, 10), null);
  // Before activation the same classical key is its own account.
  assert.equal(
    resolveAuraAuthor(
      stateOf(roster, { ...takeover, pqAuraFromSlot: `0x${u64(5n)}` }),
      4n,
      10,
    ),
    ss58(3),
  );
});

test("the pending set seals from its slot on", () => {
  const extra = {
    pendingAuthorities: `0x${u64(10n)}${vec([legacy(2)]).slice(2)}`,
  };
  const state = stateOf(vec([legacy(1)]), extra);
  assert.equal(resolveAuraAuthor(state, 9n, 10), ss58(1));
  assert.equal(resolveAuraAuthor(state, 10n, 10), ss58(2));
});

test("staged authority accounts apply from their slot on, and a mapping applies before activation", () => {
  const staged = {
    pendingAuraAccounts: `0x${u64(10n)}${compact(1)}${legacy(1)}${key32(0x77)}`,
  };
  const state = stateOf(vec([legacy(1)]), staged);
  assert.equal(resolveAuraAuthor(state, 9n, 10), ss58(1));
  assert.equal(resolveAuraAuthor(state, 10n, 10), ss58(0x77));
  assert.equal(
    resolveAuraAuthor(
      stateOf(vec([legacy(1)]), {}, { [legacy(1)]: key32(0x55) }),
      9n,
      10,
    ),
    ss58(0x55),
  );
});

test("a block that rotated the set keeps the account that sealed it", () => {
  const set = vec([legacy(1)]);
  const sealed = {
    rotationBlockAuthor: `0x${u32(100)}${u64(7n)}01${key32(0x44)}`,
  };
  assert.equal(resolveAuraAuthor(stateOf(set, sealed), 7n, 100), ss58(0x44));
  // The record is for block 100 only.
  assert.equal(resolveAuraAuthor(stateOf(set, sealed), 7n, 101), ss58(1));
  const unmapped = { rotationBlockAuthor: `0x${u32(100)}${u64(7n)}00` };
  assert.equal(resolveAuraAuthor(stateOf(set, unmapped), 7n, 100), null);
});

test("an unread mapping or a malformed id names no author", () => {
  const set = vec([legacy(1)]);
  assert.equal(
    resolveAuraAuthor(
      { authorities: set, authorityAccounts: new Map() },
      1n,
      10,
    ),
    null,
    "a mapping that was not read cannot be assumed absent",
  );
  for (const bad of [
    vec([`02${key32(1)}`]), // no third variant
    vec([pq(0, 8, 1)]), // ConsensusSchemeId starts at 1
    vec([pq(5, 8, 1)]), // and ends at 4
    vec([legacy(1)]).slice(0, -4), // truncated (one byte short is 32: the old layout)
    `${vec([pq(1, 8, 1)])}00`, // trailing bytes
  ]) {
    assert.equal(decodeAuraAuthorities(bad), null, bad);
  }
});

test("the spec-500 keys are derived from their names", () => {
  assert.equal(
    authorityAccountKey(
      decodeAuraAuthorities(vec([legacy(1)]))!.authorities[0]!,
    ),
    bytesToHex(
      new Uint8Array([
        ...storageMapPrefix("AdminUtils", "AuthorityAccount"),
        ...blake2b(Uint8Array.from(Buffer.from(legacy(1), "hex")), {
          dkLen: 16,
        }),
        ...Buffer.from(legacy(1), "hex"),
      ]),
    ),
  );
  assert.equal(
    AURA_ROTATION_BLOCK_AUTHOR_KEY,
    bytesToHex(twox128(":AuraRotationBlockAuthor:")),
  );
  assert.equal(
    AURA_PENDING_AUTHORITIES_KEY,
    bytesToHex(storageMapPrefix("Aura", "PendingAuthorities")),
  );
});

test("fetchBlockAt reads a spec-500 author in one more call", async () => {
  const calls: string[] = [];
  let queried: string[] = [];
  const fetchImpl = (async (_url: unknown, init?: { body?: string }) => {
    const req = JSON.parse(init?.body ?? "{}") as {
      method: string;
      params: unknown[];
    };
    calls.push(req.method);
    const results: Record<string, () => unknown> = {
      chain_getBlockHash: () => "0xabc",
      chain_getBlock: () => ({
        block: {
          header: { parentHash: "0xdef", digest: { logs: [TESTNET_AURA_LOG] } },
          extrinsics: [],
        },
      }),
      state_getStorage: () => {
        assert.deepEqual(req.params, [AURA_AUTHORITIES_KEY, "0xabc"]);
        return TESTNET_AUTHORITIES;
      },
      state_queryStorageAt: () => {
        queried = req.params[0] as string[];
        assert.equal(req.params[1], "0xabc");
        return [{ block: "0xabc", changes: queried.map((key) => [key, null]) }];
      },
    };
    return {
      ok: true,
      json: async () => ({ result: results[req.method]!() }),
    } as unknown as Response;
  }) as typeof fetch;

  const block = await fetchBlockAt(
    "https://rpc.example",
    TESTNET_BLOCK,
    fetchImpl,
    () => 1,
    false,
    true,
  );
  assert.equal(block.author, TESTNET_AUTHOR);
  assert.deepEqual(calls, [
    "chain_getBlockHash",
    "chain_getBlock",
    "state_getStorage",
    "state_queryStorageAt",
  ]);
  for (const key of [
    AURA_PENDING_AUTHORITIES_KEY,
    PQ_AURA_FROM_SLOT_KEY,
    PENDING_AURA_ACCOUNTS_KEY,
    AURA_ROTATION_BLOCK_AUTHOR_KEY,
  ]) {
    assert.ok(queried.includes(key), key);
  }
  // And every authority's AuthorityAccount entry beside them.
  assert.equal(queried.length, 4 + 5);
});

test("every compact width an id's length can use is read, and a short or big one refused", () => {
  // A two-byte public key with its length in the four-byte mode.
  const fourByte = decodeAuraAuthorities(vec(["01010a000000aabb"]));
  assert.equal(fourByte?.pq, true);
  assert.equal(fourByte?.authorities[0]?.key.length, 8);
  assert.equal(fourByte?.authorities[0]?.legacy, null);
  for (const bad of [
    "0x", // no length at all
    "zz", // not hex
    "0x00", // an empty set seals nothing
    "0x03", // a big-integer count
    vec(["0101"]), // a post-quantum id with no length
    vec(["010101"]), // a two-byte length cut short
    vec(["01010a00"]), // a four-byte length cut short
    vec(["010103"]), // a big-integer length
    vec([`0101${compact(10)}aa`]), // a key shorter than its length
  ]) {
    assert.equal(decodeAuraAuthorities(bad), null, bad);
  }
});

test("a pending set that cannot be read names no author, and an empty one never takes over", () => {
  const set = vec([legacy(1)]);
  for (const pendingAuthorities of [
    "0xzz",
    "0x0102", // no slot
    `0x${u64(4n)}`, // no set
    `0x${u64(4n)}${vec([legacy(2)]).slice(2)}00`, // trailing bytes
  ]) {
    assert.equal(
      resolveAuraAuthor(stateOf(set, { pendingAuthorities }), 4n, 10),
      null,
      pendingAuthorities,
    );
  }
  assert.equal(
    resolveAuraAuthor(
      stateOf(set, { pendingAuthorities: `0x${u64(4n)}00` }),
      4n,
      10,
    ),
    ss58(1),
  );
});

test("no slot, or a set that cannot be read, names no author", () => {
  assert.equal(resolveAuraAuthor(stateOf(vec([legacy(1)])), null, 10), null);
  assert.equal(
    resolveAuraAuthor(
      { authorities: "0x00", authorityAccounts: new Map() },
      1n,
      10,
    ),
    null,
  );
});

test("a rotation record that cannot be read names no author, and another slot's is ignored", () => {
  const set = vec([legacy(1)]);
  for (const rotationBlockAuthor of [
    "0xzz",
    "0x0102", // shorter than its block and slot
    `0x${u32(100)}${u64(7n)}01${key32(1).slice(0, 10)}`, // a cut account
    `0x${u32(100)}${u64(7n)}02`, // no Option has a third tag
  ]) {
    assert.equal(
      resolveAuraAuthor(stateOf(set, { rotationBlockAuthor }), 7n, 100),
      null,
      rotationBlockAuthor,
    );
  }
  assert.equal(
    resolveAuraAuthor(
      stateOf(set, {
        rotationBlockAuthor: `0x${u32(100)}${u64(8n)}01${key32(0x44)}`,
      }),
      7n,
      100,
    ),
    ss58(1),
  );
});

test("staged accounts that cannot be read name no author", () => {
  const set = vec([legacy(1)]);
  for (const pendingAuraAccounts of [
    "0xzz",
    "0x01", // no slot
    `0x${u64(10n)}`, // no count
    `0x${u64(10n)}${compact(1)}02`, // no third id variant
    `0x${u64(10n)}${compact(1)}${legacy(1)}`, // an id with no account
    `0x${u64(10n)}${compact(1)}${legacy(5)}${key32(0x77)}00`, // trailing bytes
  ]) {
    assert.equal(
      resolveAuraAuthor(stateOf(set, { pendingAuraAccounts }), 10n, 10),
      null,
      pendingAuraAccounts,
    );
  }
});

test("a mapping or activation slot that is not its type names no author", () => {
  const set = vec([legacy(1)]);
  for (const account of ["1234", "zz"]) {
    const state = stateOf(set);
    state.authorityAccounts.set(
      authorityAccountKey(decodeAuraAuthorities(set)!.authorities[0]!),
      account === "zz" ? "zz" : `0x${account}`,
    );
    assert.equal(resolveAuraAuthor(state, 1n, 10), null, account);
  }
  for (const pqAuraFromSlot of ["0xzz", "0x0102"]) {
    assert.equal(
      resolveAuraAuthor(stateOf(set, { pqAuraFromSlot }), 1n, 10),
      null,
      pqAuraFromSlot,
    );
  }
});

/** A node answering a block's reads, its state given per queried key set. */
function nodeWith(
  authorities: string,
  state: (keys: string[]) => unknown,
  calls: string[] = [],
): typeof fetch {
  return (async (_url: unknown, init?: { body?: string }) => {
    const req = JSON.parse(init?.body ?? "{}") as {
      method: string;
      params: unknown[];
    };
    calls.push(req.method);
    const results: Record<string, () => unknown> = {
      chain_getBlockHash: () => "0xabc",
      chain_getBlock: () => ({
        block: {
          header: { parentHash: "0xdef", digest: { logs: [TESTNET_AURA_LOG] } },
          extrinsics: [],
        },
      }),
      state_getStorage: () => authorities,
      state_queryStorageAt: () => state(req.params[0] as string[]),
    };
    return {
      ok: true,
      json: async () => ({ result: results[req.method]!() }),
    } as unknown as Response;
  }) as typeof fetch;
}

const authorOf = async (node: typeof fetch) =>
  (
    await fetchBlockAt(
      "https://rpc.example",
      TESTNET_BLOCK,
      node,
      () => 1,
      false,
      true,
    )
  ).author;

test("an author whose set cannot be read is absent, never guessed", async () => {
  assert.equal(await authorOf(nodeWith("0x00", () => [])), null);
});

test("a node answering no changes reads every value as absent", async () => {
  assert.equal(
    await authorOf(nodeWith(TESTNET_AUTHORITIES, () => null)),
    TESTNET_AUTHOR,
  );
  assert.equal(
    await authorOf(nodeWith(TESTNET_AUTHORITIES, () => [{ block: "0xabc" }])),
    TESTNET_AUTHOR,
  );
});

test("a pending set that has taken over has its sealer's mapping read too", async () => {
  const sealer = decodeAuraAuthorities(vec([legacy(9)]))!.authorities[0]!;
  const sealerKey = authorityAccountKey(sealer);
  const calls: string[] = [];
  const node = nodeWith(
    TESTNET_AUTHORITIES,
    (keys) => [
      {
        block: "0xabc",
        changes: keys.map((key) => [
          key,
          key === AURA_PENDING_AUTHORITIES_KEY
            ? `0x${u64(1n)}${vec([legacy(9)]).slice(2)}`
            : key === sealerKey
              ? `0x${key32(0x66)}`
              : null,
        ]),
      },
    ],
    calls,
  );
  assert.equal(await authorOf(node), ss58(0x66));
  assert.deepEqual(
    calls.filter((method) => method === "state_queryStorageAt").length,
    2,
  );
});
