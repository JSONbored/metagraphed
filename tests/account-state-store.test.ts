import assert from "node:assert/strict";
import { test } from "vitest";
import { selectedAccountStateStore } from "../src/account-state-store.ts";
import { createNativeAccountState } from "../src/native-account-state.ts";

const CAPABILITIES = {
  users: ["signInWallet", "signInGithub", "tier", "promote"],
  usage: [
    "increment",
    "writeRollup",
    "accountRows",
    "anomalyRows",
    "rollupRows",
  ],
  quota: ["spend", "spent"],
  blocks: ["read", "block", "unblock", "active", "current"],
  keys: ["mint", "list", "revoke", "authenticate"],
} as const;

test("native account selection requires the complete family and never falls back on malformed presence", () => {
  const store = createNativeAccountState({
    async transaction() {
      throw new Error("not used");
    },
  });
  for (const env of [undefined, null, "invalid", {}])
    assert.equal(selectedAccountStateStore(env), null);
  assert.equal(
    selectedAccountStateStore({ ACCOUNT_STATE_STORE: store }),
    store,
  );
  // The family holds no SQL runner: every capability is typed.
  assert.ok(!("sql" in store));
  for (const value of [null, 42, "store"])
    assert.throws(
      () => selectedAccountStateStore({ ACCOUNT_STATE_STORE: value }),
      /Native account state capability is incomplete/,
    );
  for (const name of Object.keys(CAPABILITIES))
    for (const value of [undefined, null, 42])
      assert.throws(
        () =>
          selectedAccountStateStore({
            ACCOUNT_STATE_STORE: { ...store, [name]: value },
          }),
        new RegExp(`Native account ${name} capability is incomplete`),
      );
  // A store that cannot do every one of a capability's operations is refused
  // whole, never half-selected.
  for (const [name, methods] of Object.entries(CAPABILITIES))
    for (const method of methods)
      for (const value of [undefined, 42])
        assert.throws(
          () =>
            selectedAccountStateStore({
              ACCOUNT_STATE_STORE: {
                ...store,
                [name]: {
                  ...(store[name as keyof typeof store] as object),
                  [method]: value,
                },
              },
            }),
          new RegExp(`Native account ${name} capability is incomplete`),
        );
});
