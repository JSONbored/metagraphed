// The conviction leaderboard, read live from chain storage (#9319).
//
// `/api/v1/subnets/{netuid}/conviction` was the last route in the API still
// answering `source: data-worker-unavailable`. Its capture lane died with
// Postgres and was NOT rebuilt: `buildSubnetConviction` already rolls each row
// forward from its own `last_update` using the current rates, so a row read
// straight from chain storage goes through identical math to one read from a
// snapshot. No `subnet_locks` table, no migration, no producer cron.
//
// Every byte-level fact asserted here was verified against finney before it was
// written down -- the key hashers and the LockState field offsets in particular,
// because both are the kind of thing that "looks decoded" while being wrong.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "vitest";
import {
  LOCK_RATE_DEFAULT,
  LOCK_STATE_KV_TTL,
  LOCK_STATE_NEGATIVE_KV_TTL,
  decodeLockState,
  defaultChainRpc,
  loadSubnetConvictionChainTier,
} from "../src/subnet-lock-state.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import {
  bytesToHex,
  storageMapPrefix,
  u16LeBytes,
} from "../src/twox-storage-key.ts";

/** A real OwnerLock(netuid=1) value, copied from finney 2026-08-03. */
const LIVE_OWNER_LOCK =
  "0xa12646795faf00000000000000000000a12646795faf0000d845850000000000";
const LIVE_LOCKED_MASS = 192_824_591_394_465n;
const LIVE_LAST_UPDATE = 8_734_168;

const HEAD = { number: "0x85d1db" }; // 8,770,011
const FINAL = `0x${"ab".repeat(32)}`;

describe("decodeLockState", () => {
  test("reads locked_mass, conviction and last_update at the right offsets", () => {
    // The proof this is not a guess that happens to fit: on a live sample the
    // U64F64's INTEGER part equals locked_mass EXACTLY, with a zero fraction.
    // That only holds if both are being read from the correct offsets.
    const state = decodeLockState(LIVE_OWNER_LOCK);
    assert.ok(state);
    assert.equal(state.lockedMass, LIVE_LOCKED_MASS);
    assert.equal(state.lastUpdate, LIVE_LAST_UPDATE);
    assert.equal(
      state.convictionBits >> 64n,
      LIVE_LOCKED_MASS,
      "U64F64 integer part must equal locked_mass on this live sample",
    );
    assert.equal(
      state.convictionBits % 2n ** 64n,
      0n,
      "and its fractional part must be zero",
    );
  });

  test("rejects anything that is not exactly 32 bytes", () => {
    // A short blob is not a lock worth zero -- publishing one would understate
    // the subnet's total conviction with no way for a caller to notice.
    for (const bad of [
      null,
      undefined,
      "",
      "0x",
      "0xdeadbeef",
      `${LIVE_OWNER_LOCK}00`,
      "not-hex",
      "0xzz".repeat(32),
      42,
    ]) {
      assert.equal(decodeLockState(bad), null, JSON.stringify(bad));
    }
  });
});

describe("loadSubnetConvictionChainTier", () => {
  const prefix = (item: string) =>
    bytesToHex(storageMapPrefix("SubtensorModule", item));
  /** The netuid-suffixed single key, exactly as the reader builds it. */
  const nk = (item: string, netuid = 7) =>
    prefix(item) + bytesToHex(u16LeBytes(netuid)).slice(2);
  /** A (netuid, hotkey) DMap key: netuid ++ blake2_128 ++ account. */
  const dmapKey = (item: string, accountByte: string, netuid = 7) =>
    nk(item, netuid) + "ab".repeat(16) + accountByte.repeat(32);

  /**
   * A fake chain keyed on the ACTUAL storage keys the reader asks for, built
   * from the same helpers it uses. Keying on real prefixes rather than on call
   * order means a reordering of the reads cannot silently hand a fixture to the
   * wrong map -- the failure this shape exists to prevent.
   */
  function chain(
    over: {
      header?: unknown;
      values?: Record<string, unknown>;
      keys?: Record<string, unknown>;
    } = {},
  ) {
    const seen: Array<[string, string]> = [];
    const rpc = async (method: string, params: unknown[]) => {
      const key = String(params[0] ?? "");
      seen.push([method, key]);
      if (method === "chain_getFinalizedHead") return FINAL;
      assert.equal(params.at(-1), FINAL);
      if (method === "state_getKeysPaged") assert.equal(params[2], null);
      // `"header" in over` rather than `over.header ?? HEAD`: the decline
      // cases override it to undefined/null, and `??` would swallow both and
      // silently answer with a healthy head.
      if (method === "chain_getHeader")
        return "header" in over ? over.header : HEAD;
      if (method === "state_getKeysPaged") {
        return over.keys && key in over.keys ? over.keys[key] : [];
      }
      return over.values?.[key] ?? null;
    };
    return { rpc, seen };
  }

  test("refuses a netuid that is not a real subnet id", async () => {
    for (const netuid of [-1, 1.5, Number.NaN, 65_536, 1e9]) {
      const c = chain();
      assert.equal(
        await loadSubnetConvictionChainTier(netuid, { rpc: c.rpc }),
        null,
        `netuid ${netuid}`,
      );
      assert.equal(c.seen.length, 0, "must not reach the chain");
    }
  });

  test("refuses an unpinned board, a missing rate response or a full key page", async () => {
    for (const hash of [undefined, "0x12"]) {
      const rpc = async () => hash;
      assert.equal(await loadSubnetConvictionChainTier(7, { rpc }), null);
    }
    const c = chain({ keys: { [nk("HotkeyLock")]: Array(512).fill("a") } });
    assert.equal(await loadSubnetConvictionChainTier(7, { rpc: c.rpc }), null);
    const missing = async (method: string, params: unknown[]) =>
      params[0] === prefix("UnlockRate")
        ? undefined
        : chain().rpc(method, params);
    assert.equal(
      await loadSubnetConvictionChainTier(7, { rpc: missing }),
      null,
    );
  });

  test("subnet ownership uses one finalized block and the leader alone", async () => {
    const id = (byte: string) => `0x${byte.repeat(32)}`;
    const u64 = (value: bigint) => {
      const bytes = Buffer.alloc(8);
      bytes.writeBigUInt64LE(value);
      return "0x" + bytes.toString("hex");
    };
    const unit = 1_000_000_000n;
    const score = LIVE_LOCKED_MASS;
    const boundary = (score * 100n) / 18n;
    const active = dmapKey("HotkeyLock", "33");
    const other = dmapKey("HotkeyLock", "44");
    const base = [
      u64(1n),
      id("11"),
      u64(boundary + 13n * unit),
      u64(2n * unit),
      u64(unit),
      id("66"),
    ];
    let withheld: unknown;
    async function read(
      overrides: Record<number, string | null> = {},
      mode = "live",
      specVersion: number | null = 502,
    ) {
      const c = chain({
        values: {
          [nk("SubnetOwnerHotkey")]: mode === "unowned" ? null : id("11"),
          [active]: LIVE_OWNER_LOCK,
          [other]: LIVE_OWNER_LOCK,
        },
        keys: { [nk("HotkeyLock")]: mode === "empty" ? [] : [active, other] },
      });
      const rpc = async (method: string, params: unknown[]) => {
        if (method === "state_getRuntimeVersion") return { specVersion };
        if (method !== "state_queryStorageAt") return c.rpc(method, params);
        assert.equal(params[1], FINAL);
        const keys = params[0] as string[];
        assert.deepEqual(keys.slice(0, 4), [
          nk("NetworkRegisteredAt"),
          nk("SubnetOwner"),
          nk("SubnetAlphaOut"),
          nk("SubnetProtocolAlpha"),
        ]);
        assert.ok(keys[4]!.endsWith("0700"));
        assert.equal(keys[4]!.length, 86);
        if (keys[5]) assert.ok(keys[5].startsWith(prefix("Owner")));
        if (mode === "failed") return undefined;
        const block = mode === "changed" ? id("ff") : FINAL;
        const changes = keys.map((k, i) => [
          k,
          i in overrides ? overrides[i] : base[i],
        ]);
        if (mode === "missing") changes.pop();
        return [{ block, changes }];
      };
      const board = (await loadSubnetConvictionChainTier(7, { rpc }))!;
      withheld = board.ownership_withheld;
      return board.ownership as Record<string, unknown> | null;
    }
    const result = await read();
    assert.equal(result!.spec_version, 502);
    assert.equal(withheld, null);
    for (const spec of [506, 507, 508, 509, 600, 601, 602]) {
      assert.deepEqual(await read({}, "live", spec), {
        ...result,
        spec_version: spec,
      });
    }
    assert.equal(result!.status, "below_threshold");
    assert.equal(result!.block_hash, FINAL);
    assert.equal(result!.eligible_at, 2_629_801);
    assert.equal(result!.eligible_alpha_raw, String(boundary + 10n * unit));
    assert.ok(Math.abs(Number(result!.gap_alpha) - 1.8) < 1e-8);
    assert.ok(Number(result!.leader_percent) < 18);
    const exact = { 2: u64(boundary), 3: null, 4: null };
    assert.equal((await read(exact))!.status, "at_boundary");
    assert.equal((await read({ 2: u64(score) }))!.status, "threshold_exceeded");
    assert.equal((await read({ 2: u64(1n) }))!.status, "no_eligible_alpha");
    assert.equal(
      (await read({ 0: u64(8_000_000n) }))!.status,
      "age_restricted",
    );
    assert.equal((await read({ 5: id("11") }))!.status, "owner_leads");
    const empty = await read({}, "empty");
    assert.equal(empty!.status, "no_locks");
    assert.equal(empty!.leader_coldkey, null);
    assert.equal(empty!.gap_alpha, null);
    for (const spec of [503, 603]) {
      assert.equal(await read({}, "live", spec), null);
      assert.deepEqual(withheld, {
        reason: "unreviewed-runtime",
        spec_version: spec,
      });
    }
    for (const mode of ["missing", "failed", "changed", "unowned"]) {
      assert.equal(await read({}, mode), null);
      assert.deepEqual(withheld, {
        reason: "evidence-unread",
        spec_version: 502,
      });
    }
    assert.equal(await read({}, "live", null), null);
    assert.deepEqual(withheld, {
      reason: "evidence-unread",
      spec_version: null,
    });
    const root = (await loadSubnetConvictionChainTier(0, {
      rpc: chain().rpc,
    }))!;
    assert.equal(
      (root.ownership_withheld as Record<string, unknown>).reason,
      "root-subnet",
    );
    assert.equal(await read({ 1: null }), null);
    assert.equal(await read({ 5: id("00") }), null);
    assert.equal(await read({ 0: u64(9_000_000n) }), null);
    assert.equal(await read({ 2: null }), null);
    assert.equal(await read({ 3: "0xf0" }), null);
  });

  test("declines when the head block cannot be read", async () => {
    // (now - last_update) is the roll-forward's entire input, so an unknown
    // head makes every row's decay unknowable. A board computed against
    // `now = 0` would report every lock as fully decayed.
    for (const header of [undefined, null, {}, { number: "not-hex" }]) {
      const c = chain({ header });
      assert.equal(
        await loadSubnetConvictionChainTier(7, { rpc: c.rpc }),
        null,
        JSON.stringify(header),
      );
    }
  });

  test("an absent rate means its declared default, not zero", async () => {
    // A missing StorageValue means "the runtime's declared default". Reading it
    // as 0 would make exp_decay treat every lock as instantaneously decayed --
    // a whole subnet's board silently collapsing.
    const c = chain();
    const data = await loadSubnetConvictionChainTier(7, { rpc: c.rpc });
    assert.ok(data);
    assert.equal(data.unlock_rate, LOCK_RATE_DEFAULT);
    assert.equal(data.maturity_rate, LOCK_RATE_DEFAULT);
  });

  test("reads the two rates independently", async () => {
    // They are separately governance-adjustable and DO differ live
    // (MaturityRate 311,622 against UnlockRate's 934,866 default), which is why
    // decayMassAndConviction's three-way branch must not be collapsed.
    const c = chain({
      values: {
        [prefix("UnlockRate")]: "0xd2430e0000000000", // 934,866 LE u64
        [prefix("MaturityRate")]: "0x46c1040000000000", // 311,622 LE u64
      },
    });
    const data = await loadSubnetConvictionChainTier(7, { rpc: c.rpc });
    assert.ok(data);
    assert.equal(data.unlock_rate, 934_866);
    assert.equal(data.maturity_rate, 311_622);
  });

  test("declines on a malformed rate rather than defaulting past it", async () => {
    // An unreadable value is not an absent one: defaulting here would publish a
    // board computed against a rate the chain never reported.
    for (const item of ["UnlockRate", "MaturityRate"]) {
      const c = chain({ values: { [prefix(item)]: "0xdead" } });
      assert.equal(
        await loadSubnetConvictionChainTier(7, { rpc: c.rpc }),
        null,
        item,
      );
    }
  });

  test("a subnet with no locks publishes a MEASURED empty board", async () => {
    // Distinct from declining: the rates and the queried block are real, and
    // the board is genuinely empty. Returning null here would make a quiet
    // subnet indistinguishable from an unreachable chain.
    const c = chain();
    const data = await loadSubnetConvictionChainTier(7, { rpc: c.rpc });
    assert.ok(data);
    assert.equal(data.count, 0);
    assert.deepEqual(data.leaderboard, []);
    assert.equal(data.queried_at_block, 8_770_011);
  });

  test("builds the owner row from SubnetOwnerHotkey, not from the key", async () => {
    // OwnerLock is keyed by netuid alone, so unlike the DMaps its identity is
    // not recoverable from the key -- it has to come from SubnetOwnerHotkey.
    const c = chain({
      values: {
        [nk("OwnerLock")]: LIVE_OWNER_LOCK,
        [nk("SubnetOwnerHotkey")]: `0x${"22".repeat(32)}`,
      },
    });
    const data = await loadSubnetConvictionChainTier(7, { rpc: c.rpc });
    assert.ok(data);
    assert.equal(data.count, 1);
    const row = (data.leaderboard as Array<Record<string, unknown>>)[0]!;
    assert.equal(row.is_owner, true);
    assert.equal(row.locked_mass, Number(LIVE_LOCKED_MASS));
    assert.match(String(row.hotkey), /^5/, "an SS58, not raw bytes");
  });

  test("declines an owner lock whose owner hotkey cannot be resolved", async () => {
    // A leaderboard is keyed by hotkey. Publishing an unattributed row would
    // put real locked mass against nobody.
    const c = chain({ values: { [nk("OwnerLock")]: LIVE_OWNER_LOCK } });
    assert.equal(await loadSubnetConvictionChainTier(7, { rpc: c.rpc }), null);
  });

  test("declines an owner lock whose value will not decode", async () => {
    const c = chain({
      values: {
        [nk("OwnerLock")]: "0xdeadbeef",
        [nk("SubnetOwnerHotkey")]: `0x${"22".repeat(32)}`,
      },
    });
    assert.equal(await loadSubnetConvictionChainTier(7, { rpc: c.rpc }), null);
  });

  test("recovers each hotkey from the trailing 32 bytes of its DMap key", async () => {
    // The second hasher is Blake2_128Concat (16 bytes), not Twox64Concat (8).
    // Reading the account from the wrong offset yields a valid-looking SS58 for
    // an account that does not exist, which is why this asserts the identity
    // rather than merely that a row appeared.
    const key = dmapKey("HotkeyLock", "33");
    const c = chain({
      keys: { [nk("HotkeyLock")]: [key] },
      values: { [key]: LIVE_OWNER_LOCK },
    });
    const data = await loadSubnetConvictionChainTier(7, { rpc: c.rpc });
    assert.ok(data);
    assert.equal(data.count, 1);
    const row = (data.leaderboard as Array<Record<string, unknown>>)[0]!;
    assert.equal(row.is_owner, false);
    assert.equal(
      row.hotkey,
      encodeAccountId32(new Uint8Array(32).fill(0x33)),
      "the account is the key's LAST 32 bytes",
    );
  });

  test("marks each map's rows with the right owner/perpetual pair", async () => {
    // The four maps are the same struct meaning four different things; mixing
    // them up would put a decaying lock on the perpetual side of the math.
    const perp = dmapKey("HotkeyLock", "44");
    const decaying = dmapKey("DecayingHotkeyLock", "55");
    const c = chain({
      keys: {
        [nk("HotkeyLock")]: [perp],
        [nk("DecayingHotkeyLock")]: [decaying],
      },
      values: {
        [perp]: LIVE_OWNER_LOCK,
        [decaying]: LIVE_OWNER_LOCK,
        [nk("OwnerLock")]: LIVE_OWNER_LOCK,
        [nk("DecayingOwnerLock")]: LIVE_OWNER_LOCK,
        [nk("SubnetOwnerHotkey")]: `0x${"22".repeat(32)}`,
      },
    });
    const data = await loadSubnetConvictionChainTier(7, { rpc: c.rpc });
    assert.ok(data);
    // The owner's two sub-aggregates combine into ONE leaderboard entry, so
    // three hotkeys yield three rows.
    assert.equal(data.count, 3);
    const owners = (data.leaderboard as Array<Record<string, unknown>>).filter(
      (r) => r.is_owner,
    );
    assert.equal(owners.length, 1, "perpetual + decaying owner rows combine");
  });

  test("names the owner's hotkey whichever map holds its lock", async () => {
    // `is_owner` names the MAP. An owner hotkey that locks through HotkeyLock
    // reads `is_owner: false`, which a reader takes for "the owner holds no
    // lock" unless the key itself is compared against SubnetOwnerHotkey.
    const owner = dmapKey("HotkeyLock", "22");
    const other = dmapKey("HotkeyLock", "33");
    const c = chain({
      keys: { [nk("HotkeyLock")]: [owner, other] },
      values: {
        [owner]: LIVE_OWNER_LOCK,
        [other]: LIVE_OWNER_LOCK,
        [nk("SubnetOwnerHotkey")]: `0x${"22".repeat(32)}`,
      },
    });
    const data = await loadSubnetConvictionChainTier(7, { rpc: c.rpc });
    assert.ok(data);
    const ownerSs58 = encodeAccountId32(new Uint8Array(32).fill(0x22));
    assert.equal(data.owner_hotkey, ownerSs58);
    const rows = data.leaderboard as Array<Record<string, unknown>>;
    const byKey = new Map(rows.map((row) => [row.hotkey, row]));
    assert.equal(byKey.get(ownerSs58)!.is_owner, false);
    assert.equal(byKey.get(ownerSs58)!.is_subnet_owner_hotkey, true);
    const otherSs58 = encodeAccountId32(new Uint8Array(32).fill(0x33));
    assert.equal(byKey.get(otherSs58)!.is_subnet_owner_hotkey, false);
  });

  test("an owner in DecayingHotkeyLock has exactly the remaining mass in conviction", async () => {
    const key = dmapKey("DecayingHotkeyLock", "22");
    const c = chain({
      keys: { [nk("DecayingHotkeyLock")]: [key] },
      values: {
        [key]: LIVE_OWNER_LOCK,
        [nk("SubnetOwnerHotkey")]: `0x${"22".repeat(32)}`,
      },
    });
    const data = await loadSubnetConvictionChainTier(7, { rpc: c.rpc });
    assert.ok(data);
    const [row] = data.leaderboard as Array<Record<string, unknown>>;
    assert.equal(row!.is_owner, false);
    assert.equal(row!.is_subnet_owner_hotkey, true);
    assert.ok(Number(row!.locked_mass) < Number(LIVE_LOCKED_MASS));
    assert.equal(row!.conviction, row!.locked_mass);
  });

  test("an unread owner hotkey is null on every row, never false", async () => {
    // False would claim the owner holds none of these locks; with no
    // SubnetOwnerHotkey read there is nothing to compare against.
    const key = dmapKey("HotkeyLock", "33");
    const c = chain({
      keys: { [nk("HotkeyLock")]: [key] },
      values: { [key]: LIVE_OWNER_LOCK },
    });
    const data = await loadSubnetConvictionChainTier(7, { rpc: c.rpc });
    assert.ok(data);
    assert.equal(data.owner_hotkey, null);
    const [row] = data.leaderboard as Array<Record<string, unknown>>;
    assert.equal(row!.is_subnet_owner_hotkey, null);
  });

  test("declines when an enumerated key's value will not decode", async () => {
    // The key came from this very prefix, so an undecodable value is a real
    // inconsistency, not an absence. Dropping the row would understate the
    // board with nothing to signal it.
    const key = dmapKey("HotkeyLock", "66");
    const c = chain({
      keys: { [nk("HotkeyLock")]: [key] },
      values: { [key]: "0x1234" },
    });
    assert.equal(await loadSubnetConvictionChainTier(7, { rpc: c.rpc }), null);
  });

  test("declines when an enumerated key is too short to hold an account", async () => {
    const c = chain({
      keys: { [nk("HotkeyLock")]: ["0xdead"] },
      values: { "0xdead": LIVE_OWNER_LOCK },
    });
    assert.equal(await loadSubnetConvictionChainTier(7, { rpc: c.rpc }), null);
  });

  test("declines when a key enumeration fails or is not a list", async () => {
    // undefined from the RPC means the call FAILED; [] means the subnet has no
    // locks of that kind. Collapsing them would publish a partial board as
    // though it were complete.
    for (const bad of [undefined, "not-a-list", 42]) {
      const c = chain({ keys: { [nk("HotkeyLock")]: bad } });
      assert.equal(
        await loadSubnetConvictionChainTier(7, { rpc: c.rpc }),
        null,
        JSON.stringify(bad),
      );
    }
  });
});

describe("the KV cache in front of the chain reads (#9335)", () => {
  // WHY THIS EXISTS. The first cut had no cache, on the reasoning that the edge
  // cache's "short" profile already bounded finney traffic. It does not: the
  // edge keys on the URL, so 129 subnets are 129 independent entries, and a
  // sweep across them issues ~6 RPC calls EACH against the public endpoint.
  // Measured after shipping -- every netuid began answering
  // `data-worker-unavailable`, including ones that had just answered, while a
  // direct RPC from elsewhere stayed healthy in 0.67s. finney was throttling
  // this Worker, not failing.

  /** An in-memory KV that records its writes. */
  function fakeKv(seed: Record<string, string> = {}) {
    const store = new Map(Object.entries(seed));
    const puts: Array<{ key: string; ttl?: number }> = [];
    return {
      puts,
      store,
      get: async (key: string) => {
        const raw = store.get(key);
        return raw === undefined ? null : JSON.parse(raw);
      },
      put: async (
        key: string,
        value: string,
        opts?: { expirationTtl?: number },
      ) => {
        store.set(key, value);
        puts.push({ key, ttl: opts?.expirationTtl });
      },
    };
  }

  function chainCounting() {
    let calls = 0;
    const rpc = async (method: string) => {
      calls += 1;
      if (method === "chain_getFinalizedHead") return FINAL;
      if (method === "chain_getHeader") return HEAD;
      if (method === "state_getKeysPaged") return [];
      return null;
    };
    return { rpc, calls: () => calls };
  }

  test("a second request for the same subnet makes NO rpc calls", async () => {
    const kv = fakeKv();
    const first = chainCounting();
    await loadSubnetConvictionChainTier(7, { rpc: first.rpc, kv });
    assert.ok(first.calls() > 0, "the first pass reads the chain");

    const second = chainCounting();
    const data = await loadSubnetConvictionChainTier(7, {
      rpc: second.rpc,
      kv,
    });
    assert.equal(second.calls(), 0, "the second pass must be served from KV");
    assert.ok(data, "and must still answer");
    assert.equal(data.queried_at_block, 8_770_011);
  });

  test("the cache is per-subnet, so one netuid does not answer for another", async () => {
    const kv = fakeKv();
    await loadSubnetConvictionChainTier(7, { rpc: chainCounting().rpc, kv });
    const other = chainCounting();
    await loadSubnetConvictionChainTier(8, { rpc: other.rpc, kv });
    assert.ok(other.calls() > 0, "netuid 8 must not reuse netuid 7's board");
  });

  test("a DECLINE is cached too, so a throttled endpoint is not retried per request", async () => {
    // Not caching declines is what turns one throttled burst into a sustained
    // one: every retry adds load to the endpoint already refusing.
    const kv = fakeKv();
    const dead = async () => undefined; // no header -> decline
    assert.equal(
      await loadSubnetConvictionChainTier(7, { rpc: dead, kv }),
      null,
    );
    const retry = chainCounting();
    assert.equal(
      await loadSubnetConvictionChainTier(7, { rpc: retry.rpc, kv }),
      null,
      "the cached decline stands",
    );
    assert.equal(retry.calls(), 0, "and costs no further RPC");
  });

  test("a decline expires much sooner than a success", async () => {
    // A blip must clear quickly; a good board can sit for a minute.
    const kvOk = fakeKv();
    await loadSubnetConvictionChainTier(7, {
      rpc: chainCounting().rpc,
      kv: kvOk,
    });
    assert.equal(kvOk.puts.at(-1)?.ttl, LOCK_STATE_KV_TTL);

    const kvBad = fakeKv();
    await loadSubnetConvictionChainTier(7, {
      rpc: async () => undefined,
      kv: kvBad,
    });
    assert.equal(
      kvBad.puts.at(-1)?.ttl,
      Math.max(60, LOCK_STATE_NEGATIVE_KV_TTL),
    );
    assert.ok(
      LOCK_STATE_NEGATIVE_KV_TTL < LOCK_STATE_KV_TTL,
      "a blip must clear sooner than a good board expires",
    );
  });

  test("a KV outage degrades to the live read, it does not fail the route", async () => {
    const exploding = {
      get: async () => {
        throw new Error("kv down");
      },
      put: async () => {
        throw new Error("kv down");
      },
    };
    const data = await loadSubnetConvictionChainTier(7, {
      rpc: chainCounting().rpc,
      kv: exploding,
    });
    assert.ok(data, "a cache is an optimisation, never a dependency");
    assert.equal(data.count, 0);
  });

  test("an unusable netuid is refused without touching KV", async () => {
    // It fires before any RPC, so there is no load to suppress -- and caching
    // per bogus netuid would just fill KV with junk keys.
    const kv = fakeKv();
    assert.equal(
      await loadSubnetConvictionChainTier(-1, { rpc: chainCounting().rpc, kv }),
      null,
    );
    assert.equal(kv.puts.length, 0);
  });

  test("works with no KV binding at all", async () => {
    // Local dev and any deployment without METAGRAPH_CONTROL.
    const c = chainCounting();
    const data = await loadSubnetConvictionChainTier(7, { rpc: c.rpc });
    assert.ok(data);
    assert.ok(c.calls() > 0);
  });
});

describe("defaultChainRpc", () => {
  // The only part that touches the network. Stubbed rather than skipped,
  // because "never throws" is the property every decline path above depends on.
  async function withFetch(stub: typeof fetch, fn: () => Promise<unknown>) {
    const original = globalThis.fetch;
    globalThis.fetch = stub;
    try {
      return await fn();
    } finally {
      globalThis.fetch = original;
    }
  }

  test("returns the JSON-RPC result on success", async () => {
    const out = await withFetch(
      (async () =>
        new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0xbeef" }),
        )) as unknown as typeof fetch,
      () => defaultChainRpc("state_getStorage", ["0x00"]),
    );
    assert.equal(out, "0xbeef");
  });

  test("returns undefined rather than throwing on any failure", async () => {
    // A throw here would 500 the route instead of degrading it.
    const failures: Array<typeof fetch> = [
      (async () =>
        new Response("nope", { status: 502 })) as unknown as typeof fetch,
      (async () => {
        throw new Error("network down");
      }) as unknown as typeof fetch,
      (async () => new Response("not json")) as unknown as typeof fetch,
    ];
    for (const stub of failures) {
      assert.equal(
        await withFetch(stub, () => defaultChainRpc("chain_getHeader", [])),
        undefined,
      );
    }
  });
});

describe("all three conviction surfaces reach the live tier", () => {
  test("REST and MCP go through coldTierChainEventsPayload", () => {
    // GraphQL proxies the REST route byte-for-byte, so wiring the shared
    // dispatcher plus MCP's own fallback covers all three.
    assert.match(
      readFileSync("src/chain-events-degraded.ts", "utf8"),
      /loadSubnetConvictionChainTier\(/,
      "the shared dispatcher REST reaches must serve conviction",
    );
    assert.match(
      readFileSync("src/mcp-server.ts", "utf8"),
      /loadSubnetConviction[\s\S]{0,600}coldTierChainEventsPayload\(/,
      "MCP must fall back to the SAME reader, or the two surfaces can disagree",
    );
  });

  test("no subnet_locks capture tier was reintroduced", () => {
    // The whole point: the lane is not rebuilt. A table, migration or write
    // path appearing here would mean someone took the larger road after all.
    // Comments legitimately NAME subnet_locks while explaining its absence, so
    // this asserts on the code: no store binding, no prepared statement, no SQL.
    const code = readFileSync("src/subnet-lock-state.ts", "utf8")
      .split("\n")
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join("\n");
    assert.doesNotMatch(code, /subnet_locks/);
    assert.doesNotMatch(code, /prepare\(|\.bind\(|SELECT /i);
  });
});
