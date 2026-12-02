// The state-schema reads' refusals and degenerate rows (ADR 0029 phase 5),
// each without a database: what the identity store refuses before it reads,
// what the identity loaders make of a failing store or a row missing a field,
// and the multisig composition check on candidates no fixture writes.
import assert from "node:assert/strict";
import { describe, test, vi } from "vitest";
import {
  accountIdentityFromState,
  accountIdentityHistoryFromState,
  loadAccountIdentityHistoryState,
  loadAccountIdentityState,
  selectedAccountIdentityStateStore,
  type AccountIdentityStateStore,
} from "../src/account-identity-state.ts";
import { createPgAccountIdentityStateStore } from "../src/pg-account-identity.ts";
import { multisigAccount, verifiedMultisig } from "../src/account-relations.ts";
import { finneyKeyHex } from "../src/state-account-keys.ts";

const ALICE = "5GsbTgfvgCH4xdqSkiPb7EaBBFLHjWH5vfEALhJaewSFpZX9";
const key = (n: number) => new Uint8Array(32).fill(n);
const keyHex = (n: number) => Buffer.from(key(n)).toString("hex");

function store(
  overrides: Partial<AccountIdentityStateStore> = {},
): AccountIdentityStateStore {
  return {
    current: async () => ({ row: null }),
    all: async () => [],
    history: async () => [],
    ...overrides,
  };
}

describe("the identity state seam", () => {
  test("a store of the wrong shape is a configuration error", () => {
    for (const bound of [null, "x", {}, { ...store(), history: 1 }])
      assert.throws(
        () =>
          selectedAccountIdentityStateStore({
            ACCOUNT_IDENTITY_STATE_STORE: bound,
          }),
        /Invalid native account identity state store/,
      );
    assert.equal(selectedAccountIdentityStateStore({}), null);
  });

  test("a failing store is a failed read, and the surfaces answer no identity", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const env = {
        ACCOUNT_IDENTITY_STATE_STORE: store({
          current: () => Promise.reject(new Error("down")),
          history: () => Promise.reject(new Error("down")),
        }),
      };
      assert.equal(
        (await loadAccountIdentityState(env, ALICE))?.status,
        "failed",
      );
      assert.equal(
        (await loadAccountIdentityHistoryState(env, ALICE, {}))?.status,
        "failed",
      );
      assert.notEqual(await accountIdentityFromState(env, ALICE), null);
      const history = await accountIdentityHistoryFromState(env, ALICE, {
        limit: 5,
        offset: 2,
      });
      assert.notEqual(history, null);
      assert.equal(error.mock.calls.length, 2);
    } finally {
      error.mockRestore();
    }
  });

  test("a history row missing a field hashes it as null", async () => {
    const env = {
      ACCOUNT_IDENTITY_STATE_STORE: store({
        history: async () => [
          {
            block_number: "100",
            event_index: 2,
            observed_at: "1795952000000",
            name: "a",
          } as never,
        ],
      }),
    };
    const answer = await loadAccountIdentityHistoryState(env, ALICE, {
      limit: 5,
    });
    assert.equal(answer?.status, "served");
  });
});

describe("createPgAccountIdentityStateStore", () => {
  const asked: unknown[][] = [];
  const read = {
    query: async <T>(_text: string, values?: unknown[]) => {
      asked.push(values ?? []);
      return [
        { coldkey: "zz", name: "a", captured_at: "1795952000000" },
      ] as T[];
    },
  };
  const identity = createPgAccountIdentityStateStore({
    state: { read },
    views: { read },
  });

  test("refuses a key, page or cursor no route can have asked, before any read", async () => {
    asked.length = 0;
    const page = { limit: 5, offset: 0, before: null };
    await assert.rejects(identity.current("zz"), /identity key/);
    for (const bad of [
      { ...page, limit: 0 },
      { ...page, limit: 1.5 },
      { ...page, offset: -1 },
      { ...page, offset: Number.NaN },
    ])
      await assert.rejects(
        identity.history(keyHex(1), bad),
        /identity history page/,
      );
    for (const before of [
      { block: -1, index: 0 },
      { block: 1, index: -1 },
      { block: 1.5, index: 0 },
    ])
      await assert.rejects(
        identity.history(keyHex(1), { ...page, before }),
        /identity history cursor/,
      );
    assert.equal(asked.length, 0);
  });

  test("a history read the database answers with no row is an empty page", async () => {
    // Coverage answers; the history read answers nothing at all.
    let reads = 0;
    const read = {
      query: async <T>() => (reads++ === 0 ? [{}] : []) as T[],
    };
    const store = createPgAccountIdentityStateStore({
      state: { read },
      views: { read },
    });
    assert.deepEqual(
      await store.history(keyHex(1), { limit: 5, offset: 0, before: null }),
      [],
    );
  });

  test("a current row whose key renders no address is served without one", async () => {
    const [row] = await identity.all();
    assert.equal(row!.account, "");
  });
});

describe("verifiedMultisig", () => {
  const multisig = Buffer.from(multisigAccount([key(1), key(2)], 2)).toString(
    "hex",
  );
  const proven = { threshold: 2, other_signatories: [keyHex(2)] };

  test("passes over malformed candidates to the one its hash proves", () => {
    assert.deepEqual(
      verifiedMultisig(
        [
          null,
          "x",
          { threshold: 0, other_signatories: [keyHex(2)] },
          { threshold: 65536, other_signatories: [keyHex(2)] },
          { threshold: 2, other_signatories: "x" },
          { threshold: 2, other_signatories: [7] },
          proven,
        ],
        multisig,
        keyHex(1),
      ),
      { threshold: 2, signatories: [keyHex(1), keyHex(2)] },
    );
  });

  test("proves nothing without candidates, a multisig, or the approver", () => {
    assert.equal(verifiedMultisig("x", multisig, keyHex(1)), null);
    assert.equal(verifiedMultisig([proven], null, keyHex(1)), null);
    assert.equal(verifiedMultisig([proven], multisig, null), null);
    // With every signatory named among the others, no approver is needed.
    assert.deepEqual(
      verifiedMultisig(
        [{ threshold: 2, other_signatories: [keyHex(1), keyHex(2)] }],
        multisig,
        null,
      ),
      { threshold: 2, signatories: [keyHex(1), keyHex(2)] },
    );
  });
});

test("finneyKeyHex: a finney address's key, anything else none", () => {
  assert.equal(finneyKeyHex(ALICE)!.length, 64);
  for (const value of [null, 7, "5short"])
    assert.equal(finneyKeyHex(value), null);
});
