import { describe, expect, it } from "vitest";
import {
  summarizableCallKeys,
  summarizableEventKeys,
  summarizeCall,
  summarizeEvent,
} from "./chain-summaries";
import { formatTao, shortHash } from "./format";

// Use decoded call_args/args shapes from api.metagraph.sh and runtime metadata.
// the top-level array-of-{name,value} shape and the nested flat-object
// shape are both exercised since real extrinsics use either depending on
// nesting depth (callArgValue handles both). Expected amounts/addresses are
// computed via the real formatTao/shortHash rather than hand-typed, so a
// fixture change can't silently drift from those functions' own tiering.

// A realistic-length SS58 (48 chars) so asAddress()'s >40-char check passes
// the same way a real address would -- a short placeholder like "5hot"
// would silently fail that check and mask a real bug behind a wrong test.
const SIGNER = "5GQiwGCkfJfLTrCLuJKZKKZKKZKKZKKZKKZKKZKKZKKZsQQ";
const HOTKEY = "5HotkeyPlaceholderAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const DEST = "5DestPlaceholderBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const REAL_ACCT = "5RealAcctPlaceholderCCCCCCCCCCCCCCCCCCCCCCCCCCC";
const FROM_ACCT = "5FromPlaceholderDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD";
const TO_ACCT = "5ToPlaceholderEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE";
const label = (addr: string) => shortHash(addr) ?? addr;
const tao = (rao: number) => formatTao(rao / 1e9);

describe("summarizeCall", () => {
  it("returns null for pallet.method with no template", () => {
    expect(summarizeCall("SomeUnknownPallet", "some_function", [], {})).toBeNull();
  });

  it("returns null when module or function is missing", () => {
    expect(summarizeCall(null, "set_weights", [], {})).toBeNull();
    expect(summarizeCall("SubtensorModule", null, [], {})).toBeNull();
  });

  it("commit_timelocked_mechanism_weights -- the issue's own worked example", () => {
    const args = [
      { name: "netuid", value: 89 },
      { name: "mecid", value: 0 },
      { name: "commit", value: "0xabc" },
      { name: "reveal_round", value: 30777610 },
      { name: "commit_reveal_version", value: 4 },
    ];
    expect(
      summarizeCall("SubtensorModule", "commit_timelocked_mechanism_weights", args, {
        signer: SIGNER,
      }),
    ).toBe(
      `${label(SIGNER)} committed time-locked weights for SN89, revealing at round 30,777,610.`,
    );
  });

  it("commit_timelocked_weights (no mecid) uses the same template", () => {
    const args = [
      { name: "netuid", value: 126 },
      { name: "commit", value: "0xabc" },
      { name: "reveal_round", value: 30790038 },
      { name: "commit_reveal_version", value: 4 },
    ];
    expect(
      summarizeCall("SubtensorModule", "commit_timelocked_weights", args, {
        signer: SIGNER,
      }),
    ).toBe(
      `${label(SIGNER)} committed time-locked weights for SN126, revealing at round 30,790,038.`,
    );
  });

  it("commit_timelocked_weights returns null when reveal_round is missing", () => {
    expect(
      summarizeCall(
        "SubtensorModule",
        "commit_timelocked_weights",
        [{ name: "netuid", value: 1 }],
        {},
      ),
    ).toBeNull();
  });

  it("commit_mechanism_weights / reveal_mechanism_weights", () => {
    const args = [
      { name: "netuid", value: 5 },
      { name: "mecid", value: 0 },
    ];
    expect(
      summarizeCall("SubtensorModule", "commit_mechanism_weights", args, {
        signer: SIGNER,
      }),
    ).toBe(`${label(SIGNER)} committed weights for SN5.`);
    expect(
      summarizeCall("SubtensorModule", "reveal_mechanism_weights", args, {
        signer: SIGNER,
      }),
    ).toBe(`${label(SIGNER)} revealed weights for SN5.`);
  });

  it("set_weights includes the neuron count when dests is present", () => {
    const args = [
      { name: "netuid", value: 118 },
      { name: "dests", value: [0, 1, 2] },
      { name: "weights", value: [10, 20, 30] },
      { name: "version_key", value: 1 },
    ];
    expect(summarizeCall("SubtensorModule", "set_weights", args, { signer: SIGNER })).toBe(
      `${label(SIGNER)} set weights for SN118 across 3 neurons.`,
    );
  });

  it("set_weights without dests degrades to a netuid-only sentence", () => {
    expect(
      summarizeCall("SubtensorModule", "set_weights", [{ name: "netuid", value: 118 }], {
        signer: SIGNER,
      }),
    ).toBe(`${label(SIGNER)} set weights for SN118.`);
  });

  it("set_mechanism_weights mirrors set_weights", () => {
    const args = {
      netuid: 118,
      mecid: 0,
      dests: [1, 2],
      weights: [5, 5],
      version_key: 1,
    };
    expect(
      summarizeCall("SubtensorModule", "set_mechanism_weights", args, {
        signer: SIGNER,
      }),
    ).toBe(`${label(SIGNER)} set weights for SN118 across 2 neurons.`);
  });

  it("Drand.write_pulse reads the first pulse's round", () => {
    const args = [
      {
        name: "pulses_payload",
        value: {
          public: { Sr25519: "0x.." },
          pulses: [{ round: 30790023, signature: "0x..", randomness: "0x.." }],
          block_number: 8714765,
        },
      },
      { name: "signature", value: "0x.." },
    ];
    expect(summarizeCall("Drand", "write_pulse", args, {})).toBe(
      "Recorded a randomness beacon pulse (round 30,790,023).",
    );
  });

  it("Drand.write_pulse degrades gracefully with no pulses", () => {
    expect(summarizeCall("Drand", "write_pulse", [{ name: "pulses_payload", value: {} }], {})).toBe(
      "Recorded a randomness beacon pulse.",
    );
  });

  it("Ethereum.transact is a fixed generic sentence", () => {
    expect(summarizeCall("Ethereum", "transact", [{ name: "transaction", value: {} }], {})).toBe(
      "Submitted an EVM transaction.",
    );
  });

  it("Commitments.set_commitment", () => {
    const args = [
      { name: "netuid", value: 123 },
      { name: "info", value: { fields: [{ Raw100: "https://example.com" }] } },
    ];
    expect(summarizeCall("Commitments", "set_commitment", args, { signer: SIGNER })).toBe(
      `${label(SIGNER)} published a commitment for SN123.`,
    );
  });

  it("MevShield.submit_encrypted / announce_next_key", () => {
    expect(
      summarizeCall("MevShield", "submit_encrypted", [{ name: "ciphertext", value: "0x.." }], {
        signer: SIGNER,
      }),
    ).toBe(`${label(SIGNER)} submitted an encrypted MEV-shield bid.`);
    expect(
      summarizeCall("MevShield", "announce_next_key", [{ name: "enc_key", value: "0x.." }], {
        signer: SIGNER,
      }),
    ).toBe(`${label(SIGNER)} announced the next MEV-shield key.`);
  });

  it("Timestamp.set is a fixed generic sentence", () => {
    expect(summarizeCall("Timestamp", "set", [{ name: "now", value: 1785173448000 }], {})).toBe(
      "Set the chain timestamp.",
    );
  });

  it("add_stake_limit", () => {
    const args = [
      { name: "hotkey", value: HOTKEY },
      { name: "netuid", value: 1 },
      { name: "amount_staked", value: 1_000_000_000 },
      { name: "limit_price", value: 8472101 },
      { name: "allow_partial", value: true },
    ];
    expect(
      summarizeCall("SubtensorModule", "add_stake_limit", args, {
        signer: SIGNER,
      }),
    ).toBe(`${label(SIGNER)} staked ${tao(1_000_000_000)} to ${label(HOTKEY)} on SN1.`);
  });

  it.each(["AlphaBalance", "Compact<AlphaBalance>"])("keeps a %s removal in alpha", (type) => {
    const args = [
      { name: "netuid", value: 62 },
      { name: "limit_price", type: "TaoBalance", value: 200_000_000 },
      { name: "amount_unstaked", type, value: "126719638931" },
    ];
    expect(summarizeCall("SubtensorModule", "remove_stake_limit", args)).toContain("126.72 α");
  });

  it("keeps a one-rao transfer distinct from zero", () => {
    expect(summarizeCall("Balances", "transfer_keep_alive", { value: 1 })).toContain("<0.0001 τ");
    expect(formatTao(0)).toBe("0.0000 τ");
  });

  it("remove_stake -- real captured shape", () => {
    const args = [
      { name: "hotkey", value: HOTKEY },
      { name: "netuid", value: 62 },
      { name: "amount_unstaked", value: 126719638931 },
    ];
    expect(
      summarizeCall("SubtensorModule", "remove_stake", args, {
        signer: SIGNER,
      }),
    ).toBe(`${label(SIGNER)} unstaked ${tao(126719638931)} from ${label(HOTKEY)} on SN62.`);
  });

  it("remove_stake_limit / remove_stake_full_limit share the same template", () => {
    const args = { hotkey: HOTKEY, netuid: 4, amount_unstaked: 500_000_000 };
    const expected = `${label(SIGNER)} unstaked ${tao(500_000_000)} from ${label(HOTKEY)} on SN4.`;
    expect(
      summarizeCall("SubtensorModule", "remove_stake_limit", args, {
        signer: SIGNER,
      }),
    ).toBe(expected);
    expect(
      summarizeCall("SubtensorModule", "remove_stake_full_limit", args, {
        signer: SIGNER,
      }),
    ).toBe(expected);
  });

  it("stake templates return null without a readable amount or netuid", () => {
    expect(
      summarizeCall("SubtensorModule", "add_stake", [{ name: "hotkey", value: HOTKEY }], {}),
    ).toBeNull();
  });

  it("Balances.transfer_keep_alive / transfer_allow_death -- real captured shape", () => {
    const args = [
      { name: "dest", value: DEST },
      { name: "value", value: 2571528859 },
    ];
    const expected = `${label(SIGNER)} transferred ${tao(2571528859)} to ${label(DEST)}.`;
    expect(
      summarizeCall("Balances", "transfer_allow_death", args, {
        signer: SIGNER,
      }),
    ).toBe(expected);
    expect(
      summarizeCall("Balances", "transfer_keep_alive", args, {
        signer: SIGNER,
      }),
    ).toBe(expected);
  });

  it("Balances.transfer_all", () => {
    expect(
      summarizeCall("Balances", "transfer_all", [{ name: "dest", value: DEST }], {
        signer: SIGNER,
      }),
    ).toBe(`${label(SIGNER)} transferred their full balance to ${label(DEST)}.`);
  });

  it("Utility.batch_all -- real captured nested shape, flat object call_args", () => {
    const args = [
      {
        name: "calls",
        value: [
          {
            call_module: "SubtensorModule",
            call_function: "remove_stake_limit",
            call_args: {
              hotkey: HOTKEY,
              netuid: "0x1b",
              limit_price: 1,
              allow_partial: true,
              amount_unstaked: 100_000_000,
            },
          },
          {
            call_module: "Balances",
            call_function: "transfer_allow_death",
            call_args: { dest: DEST, value: 226855 },
          },
        ],
      },
    ];
    const result = summarizeCall("Utility", "batch_all", args, {
      signer: SIGNER,
    });
    expect(result).toContain(`${label(SIGNER)} submitted a batch of 2 calls:`);
    expect(result).toContain("(+1 more)");
    // Nested netuid arrives as a hex string ("0x1b" = 27) -- confirms parseNetuidLike's hex path.
    expect(result).toContain("SN27");
  });

  it("Utility.batch / force_batch share the batch template", () => {
    const args = {
      calls: [{ call_module: "System", call_function: "remark", call_args: {} }],
    };
    expect(summarizeCall("Utility", "batch", args, { signer: SIGNER })).toBe(
      `${label(SIGNER)} submitted a batch of 1 call: ${label(SIGNER)} submitted an on-chain remark.`,
    );
    expect(summarizeCall("Utility", "force_batch", args, { signer: SIGNER })).toContain(
      `${label(SIGNER)} submitted a batch of 1 call:`,
    );
  });

  it("Utility.batch_all returns null with no calls", () => {
    expect(summarizeCall("Utility", "batch_all", [{ name: "calls", value: [] }], {})).toBeNull();
    expect(
      summarizeCall("Utility", "batch_all", [{ name: "calls", value: "not-an-array" }], {}),
    ).toBeNull();
  });

  it("Utility.batch_all with an unrecognized inner call still produces a sentence", () => {
    const args = {
      calls: [
        {
          call_module: "SomeWeirdPallet",
          call_function: "do_thing",
          call_args: {},
        },
      ],
    };
    expect(summarizeCall("Utility", "batch_all", args, { signer: SIGNER })).toBe(
      `${label(SIGNER)} submitted a batch of 1 call: SomeWeirdPallet.do_thing`,
    );
  });

  it("Proxy.proxy -- real captured triple-nested shape, acting-as switches the inner sentence's signer", () => {
    const args = {
      real: REAL_ACCT,
      force_proxy_type: "Staking",
      call: {
        call_module: "SubtensorModule",
        call_function: "remove_stake",
        call_args: { hotkey: HOTKEY, netuid: 4, amount_unstaked: 100_000_000 },
      },
    };
    expect(summarizeCall("Proxy", "proxy", args, { signer: SIGNER })).toBe(
      `${label(SIGNER)} acted as proxy for ${label(REAL_ACCT)}: ${label(REAL_ACCT)} unstaked ${tao(100_000_000)} from ${label(HOTKEY)} on SN4.`,
    );
  });

  it("Proxy.proxy with an unrecognized inner call falls back to module.function", () => {
    const args = {
      real: REAL_ACCT,
      call: { call_module: "Weird", call_function: "thing", call_args: {} },
    };
    expect(summarizeCall("Proxy", "proxy", args, { signer: SIGNER })).toBe(
      `${label(SIGNER)} acted as proxy for ${label(REAL_ACCT)}: Weird.thing`,
    );
  });

  it("Proxy.proxy with a malformed call arg falls back to 'an unrecognized call'", () => {
    expect(
      summarizeCall("Proxy", "proxy", { real: REAL_ACCT, call: null }, { signer: SIGNER }),
    ).toBe(`${label(SIGNER)} acted as proxy for ${label(REAL_ACCT)}: an unrecognized call`);
  });

  it("System.set_heap_pages -- real captured shape", () => {
    expect(summarizeCall("System", "set_heap_pages", [{ name: "pages", value: 0 }], {})).toBe(
      "Set the node heap page allocation to 0.",
    );
  });

  it("System.remark", () => {
    expect(summarizeCall("System", "remark", [], { signer: SIGNER })).toBe(
      `${label(SIGNER)} submitted an on-chain remark.`,
    );
  });

  it("swallows a template that throws and returns null rather than crashing", () => {
    const throwingArgs = new Proxy(
      {},
      {
        get() {
          throw new Error("boom");
        },
      },
    );
    expect(summarizeCall("System", "set_heap_pages", throwingArgs, {})).toBeNull();
  });

  it("summarizableCallKeys reports every registered call template", () => {
    const keys = summarizableCallKeys();
    expect(keys).toContain("SubtensorModule.commit_timelocked_mechanism_weights");
    expect(keys).toContain("Utility.batch_all");
    expect(keys.length).toBeGreaterThanOrEqual(20);
  });

  // #9525. get_sudo and get_governance_config_changes filter to exactly the
  // Sudo and AdminUtils pallets, and neither had a single template -- so
  // `summary` was null on 100% of both feeds while the global >=95% coverage
  // bar stayed green on SubtensorModule-dominated traffic.
  //
  // Every call_args fixture below was captured live from api.metagraph.sh
  // (get_sudo / get_governance_config_changes, 2026-08-05), same discipline as
  // the fixtures above.
  describe("governance pallets (#9525)", () => {
    const SIGNER = "5DA2vLrSXZxnT9G4Yrywx1Fpi4RXwMH1Ah7r8DTTWS7UZZBM";

    it("AdminUtils.sudo_set_* renders the parameter and its new value", () => {
      expect(
        summarizeCall(
          "AdminUtils",
          "sudo_set_weights_version_key",
          [
            { name: "netuid", type: "NetUid", value: 107 },
            { name: "weights_version_key", type: "u64", value: 20 },
          ],
          { signer: SIGNER },
        ),
      ).toBe("Set weights version key for SN107 to 20.");
    });

    // A multi-value setter must name every value it changed: reporting only
    // the first would understate the call.
    it("renders every non-netuid arg, not just the first", () => {
      expect(
        summarizeCall(
          "AdminUtils",
          "sudo_set_mechanism_emission_split",
          [
            { name: "netuid", value: 89 },
            { name: "maybe_split", value: [52428, 13107] },
          ],
          { signer: SIGNER },
        ),
      ).toBe("Set mechanism emission split for SN89 to [52,428, 13,107].");
    });

    it("renders a boolean hyperparameter literally", () => {
      expect(
        summarizeCall(
          "AdminUtils",
          "sudo_set_network_registration_allowed",
          [
            { name: "netuid", value: 92 },
            { name: "registration_allowed", value: false },
          ],
          { signer: SIGNER },
        ),
      ).toBe("Set network registration allowed for SN92 to false.");
    });

    it("omits the subnet clause for a network-wide setter", () => {
      expect(
        summarizeCall("AdminUtils", "sudo_set_tx_rate_limit", { tx_rate_limit: 1000 }, {}),
      ).toBe("Set tx rate limit to 1,000.");
    });

    // The refusal half of the contract: a value with no faithful one-line form
    // declines the sentence rather than half-rendering it.
    it("declines rather than half-rendering an unstatable value", () => {
      expect(
        summarizeCall(
          "AdminUtils",
          "sudo_set_something",
          [
            { name: "netuid", value: 1 },
            { name: "opaque", value: { nested: "object" } },
          ],
          {},
        ),
      ).toBeNull();
      // No args beyond netuid: nothing to report as the new value.
      expect(
        summarizeCall("AdminUtils", "sudo_set_x", [{ name: "netuid", value: 1 }], {}),
      ).toBeNull();
      // Not a setter, so the pattern does not claim it.
      expect(summarizeCall("AdminUtils", "some_other_call", { a: 1 }, {})).toBeNull();
    });

    // Every observed get_sudo row is a wrapper; a flat sentence would say
    // "someone used sudo" and omit what they actually did.
    it("Sudo.sudo recurses into the wrapped call", () => {
      expect(
        summarizeCall(
          "Sudo",
          "sudo",
          [
            {
              name: "call",
              type: "RuntimeCall",
              value: {
                call_module: "AdminUtils",
                call_function: "sudo_set_weights_set_rate_limit",
                call_args: { netuid: 6, weights_set_rate_limit: 10 },
              },
            },
          ],
          { signer: SIGNER },
        ),
      ).toBe(
        `${shortHash(SIGNER)} executed a root call: Set weights set rate limit for SN6 to 10.`,
      );
    });

    // An inner pallet with no template still names the call rather than
    // vanishing -- describeInner's existing raw fallback.
    it("falls back to the raw inner call name when the inner pallet has no template", () => {
      expect(
        summarizeCall(
          "Sudo",
          "sudo",
          [
            {
              name: "call",
              value: {
                call_module: "Swap",
                call_function: "toggle_user_liquidity",
                call_args: { enable: true, netuid: 30 },
              },
            },
          ],
          { signer: SIGNER },
        ),
      ).toBe(`${shortHash(SIGNER)} executed a root call: Swap.toggle_user_liquidity`);
    });

    it("Sudo.sudo_as attributes the inner call to `who`, not the sudo key", () => {
      const who = "5CfSg4e23Z3aTXvc2XZie8ZE1xkqRPoyVRFdWUuyyjGxJrMA";
      expect(
        summarizeCall(
          "Sudo",
          "sudo_as",
          [
            { name: "who", value: who },
            {
              name: "call",
              value: {
                call_module: "System",
                call_function: "remark",
                call_args: {},
              },
            },
          ],
          { signer: SIGNER },
        ),
      ).toBe(
        `${shortHash(SIGNER)} executed a root call as ${shortHash(who)}: ${shortHash(who)} submitted an on-chain remark.`,
      );
    });

    it("Sudo key management reads as key management, not as a wrapper", () => {
      const next = "5CfSg4e23Z3aTXvc2XZie8ZE1xkqRPoyVRFdWUuyyjGxJrMA";
      expect(
        summarizeCall("Sudo", "set_key", [{ name: "new", value: next }], { signer: SIGNER }),
      ).toBe(`${shortHash(SIGNER)} transferred the sudo key to ${shortHash(next)}.`);
      expect(summarizeCall("Sudo", "remove_key", [], { signer: SIGNER })).toBe(
        `${shortHash(SIGNER)} removed the sudo key, permanently disabling root calls.`,
      );
    });

    it("Sudo.sudo_unchecked_weight recurses like Sudo.sudo", () => {
      expect(
        summarizeCall(
          "Sudo",
          "sudo_unchecked_weight",
          [
            {
              name: "call",
              value: {
                call_module: "AdminUtils",
                call_function: "sudo_set_tempo",
                call_args: { netuid: 3, tempo: 360 },
              },
            },
            { name: "weight", value: { ref_time: 1 } },
          ],
          { signer: SIGNER },
        ),
      ).toBe(`${shortHash(SIGNER)} executed a root call: Set tempo for SN3 to 360.`);
    });
  });
});

describe("summarizeEvent", () => {
  it("returns null for pallet.method with no template", () => {
    expect(summarizeEvent("SomeUnknownPallet", "SomeEvent", {})).toBeNull();
  });

  it("returns null when pallet or method is missing", () => {
    expect(summarizeEvent(null, "Transfer", {})).toBeNull();
  });

  it("Balances.Transfer with both sides", () => {
    const args = { from: FROM_ACCT, to: TO_ACCT, amount: 1_000_000_000 };
    expect(summarizeEvent("Balances", "Transfer", args)).toBe(
      `Transferred ${tao(1_000_000_000)} from ${label(FROM_ACCT)} to ${label(TO_ACCT)}.`,
    );
  });

  it("Balances.Transfer returns null without a readable amount", () => {
    expect(summarizeEvent("Balances", "Transfer", { from: FROM_ACCT })).toBeNull();
  });

  it("Balances.Deposit / Withdraw / Issued reuse the amount-only template", () => {
    expect(
      summarizeEvent("Balances", "Deposit", {
        who: FROM_ACCT,
        amount: 500_000_000,
      }),
    ).toBe(`${label(FROM_ACCT)} received a deposit of ${tao(500_000_000)}.`);
    expect(
      summarizeEvent("Balances", "Withdraw", {
        who: FROM_ACCT,
        amount: 500_000_000,
      }),
    ).toBe(`${label(FROM_ACCT)} withdrew ${tao(500_000_000)}.`);
    expect(summarizeEvent("Balances", "Issued", { amount: 500_000_000 })).toBe(
      `Triggered the issuance of ${tao(500_000_000)}.`,
    );
  });

  it("Balances.Endowed -- real captured shape: {account, free_balance}, not {who, amount}", () => {
    expect(
      summarizeEvent("Balances", "Endowed", {
        account: FROM_ACCT,
        free_balance: [500_000_000],
      }),
    ).toBe(`${label(FROM_ACCT)} was endowed with ${tao(500_000_000)}.`);
    expect(summarizeEvent("Balances", "Endowed", { account: FROM_ACCT })).toBeNull();
  });

  it("TransactionPayment.TransactionFeePaid", () => {
    expect(
      summarizeEvent("TransactionPayment", "TransactionFeePaid", {
        who: FROM_ACCT,
        actual_fee: 1_000_000,
      }),
    ).toBe(`${label(FROM_ACCT)} paid a transaction fee of ${tao(1_000_000)}.`);
  });

  it("System.ExtrinsicSuccess / ExtrinsicFailed / NewAccount / KilledAccount are fixed sentences", () => {
    expect(summarizeEvent("System", "ExtrinsicSuccess", {})).toBe(
      "Extrinsic executed successfully.",
    );
    expect(summarizeEvent("System", "ExtrinsicFailed", {})).toBe("Extrinsic failed.");
    expect(summarizeEvent("System", "NewAccount", {})).toBe("A new account was created.");
    expect(summarizeEvent("System", "KilledAccount", {})).toBe("An account was removed.");
  });

  it("WeightsSet -- real captured shape: positional [[netuid], version_key]", () => {
    expect(summarizeEvent("SubtensorModule", "WeightsSet", [[89], 122])).toBe(
      "Weights were set for SN89.",
    );
    expect(summarizeEvent("SubtensorModule", "WeightsSet", {})).toBeNull();
    expect(summarizeEvent("SubtensorModule", "WeightsSet", [])).toBeNull();
  });

  it("TimelockedWeightsCommitted -- real captured shape: positional [who, [mecid], commit_hash, reveal_round]", () => {
    expect(
      summarizeEvent("SubtensorModule", "TimelockedWeightsCommitted", [
        SIGNER,
        [4183],
        "0xabc",
        30790577,
      ]),
    ).toBe(`${label(SIGNER)} committed time-locked weights, revealing at round 30,790,577.`);
    expect(summarizeEvent("SubtensorModule", "TimelockedWeightsCommitted", [SIGNER])).toBeNull();
  });

  it("TimelockedWeightsRevealed -- real captured shape: positional [[netuid], who]", () => {
    expect(summarizeEvent("SubtensorModule", "TimelockedWeightsRevealed", [[101], SIGNER])).toBe(
      `${label(SIGNER)} revealed time-locked weights for SN101.`,
    );
    expect(summarizeEvent("SubtensorModule", "TimelockedWeightsRevealed", [[101]])).toBeNull();
  });

  it("NeuronRegistered -- real captured shape: positional [[netuid], uid, hotkey]", () => {
    expect(summarizeEvent("SubtensorModule", "NeuronRegistered", [[32], 97, HOTKEY])).toBe(
      `${label(HOTKEY)} registered a neuron on SN32.`,
    );
    expect(summarizeEvent("SubtensorModule", "NeuronRegistered", [[32], 97])).toBe(
      "A neuron registered on SN32.",
    );
    expect(summarizeEvent("SubtensorModule", "NeuronRegistered", [])).toBeNull();
  });

  it("IncentiveAlphaEmittedToMiners / Commitments.Commitment stay keyed-object, unaffected by the positional fixes", () => {
    expect(
      summarizeEvent("SubtensorModule", "IncentiveAlphaEmittedToMiners", {
        netuid: 5,
      }),
    ).toBe("Incentive alpha was emitted to miners on SN5.");
    expect(summarizeEvent("Commitments", "Commitment", { netuid: 5 })).toBe(
      "A commitment was published for SN5.",
    );
  });

  it("SubtensorModule.RootClaimed -- real captured shape: {coldkey} only, no netuid field", () => {
    expect(summarizeEvent("SubtensorModule", "RootClaimed", { coldkey: FROM_ACCT })).toBe(
      `${label(FROM_ACCT)} claimed root.`,
    );
    expect(summarizeEvent("SubtensorModule", "RootClaimed", {})).toBeNull();
  });

  it("StakeRemoved / StakeAdded -- real captured shape: positional [coldkey, hotkey, [amount], [amount2], [netuid], version]", () => {
    const args = [FROM_ACCT, HOTKEY, [100_000_000], [100_000_000], [4], 3524834];
    expect(summarizeEvent("SubtensorModule", "StakeRemoved", args)).toBe(
      `${label(HOTKEY)} unstaked ${tao(100_000_000)} on SN4.`,
    );
    expect(summarizeEvent("SubtensorModule", "StakeAdded", args)).toBe(
      `${label(HOTKEY)} staked ${tao(100_000_000)} on SN4.`,
    );
    expect(summarizeEvent("SubtensorModule", "StakeRemoved", [])).toBeNull();
  });

  it("SubtensorModule.AutoStakeAdded -- real captured shape: {owner, hotkey, netuid, incentive, destination}", () => {
    expect(
      summarizeEvent("SubtensorModule", "AutoStakeAdded", {
        owner: FROM_ACCT,
        hotkey: HOTKEY,
        netuid: [96],
        incentive: [100_000_000],
        destination: TO_ACCT,
      }),
    ).toBe(`${label(HOTKEY)} auto-staked ${tao(100_000_000)} on SN96.`);
    expect(summarizeEvent("SubtensorModule", "AutoStakeAdded", { hotkey: HOTKEY })).toBeNull();
  });

  it("SubtensorModule.StakeMoved / StakeSwapped have no registered template (dual-netuid, ambiguous position order)", () => {
    expect(summarizeEvent("SubtensorModule", "StakeMoved", [])).toBeNull();
    expect(summarizeEvent("SubtensorModule", "StakeSwapped", [])).toBeNull();
  });

  it("SubtensorModule.StakeTransferred -- real captured shape: positional [from, to, hotkey, [netuid], [dest_netuid], [amount]]", () => {
    const args = [FROM_ACCT, TO_ACCT, HOTKEY, [4], [0], [100_000_000]];
    expect(summarizeEvent("SubtensorModule", "StakeTransferred", args)).toBe(
      `${label(FROM_ACCT)} transferred ${tao(100_000_000)} of stake to ${label(TO_ACCT)} on SN4.`,
    );
    expect(
      summarizeEvent("SubtensorModule", "StakeTransferred", [
        FROM_ACCT,
        null,
        HOTKEY,
        [4],
        [0],
        [100_000_000],
      ]),
    ).toBe(`${label(FROM_ACCT)} transferred ${tao(100_000_000)} of stake on SN4.`);
    expect(summarizeEvent("SubtensorModule", "StakeTransferred", [])).toBeNull();
  });

  it("fixed-sentence events with no dynamic fields", () => {
    expect(summarizeEvent("Drand", "NewPulse", {})).toBe(
      "A new randomness beacon pulse was recorded.",
    );
    expect(summarizeEvent("Ethereum", "Executed", {})).toBe("An EVM transaction was executed.");
    expect(summarizeEvent("Utility", "ItemCompleted", {})).toBe("A batched call completed.");
    expect(summarizeEvent("Utility", "BatchCompleted", {})).toBe("A batch of calls completed.");
    expect(summarizeEvent("MevShield", "EncryptedSubmitted", {})).toBe(
      "An encrypted MEV-shield bid was submitted.",
    );
    expect(summarizeEvent("Proxy", "ProxyExecuted", {})).toBe("A proxied call was executed.");
  });

  it("separates childkey requests, scheduled clears and actual changes", () => {
    // SN137 at 9,727,797/8 and SN72 at 9,731,142/4.
    const pallet = "SubtensorModule";
    const children = [["18446744073709551615", HOTKEY]];
    const clear = [
      { name: "netuid", value: 137 },
      { name: "children", value: [] },
    ];
    expect(summarizeCall(pallet, "set_children", clear)).toBe(
      "Requested a childkey clear on SN137.",
    );
    expect(summarizeCall(pallet, "set_children", { netuid: 72, children })).toBe(
      "Requested a childkey update on SN72.",
    );
    const schedule = (args: unknown) => summarizeEvent(pallet, "SetChildrenScheduled", args);
    const apply = (args: unknown) => summarizeEvent(pallet, "SetChildren", args);
    expect(schedule([HOTKEY, [137], 9734997, []])).toBe(
      "Childkey clear scheduled on SN137. Cooldown ends at block 9,734,997.",
    );
    expect(schedule([HOTKEY, [72], 9731502, children])).toBe(
      "Childkey update scheduled on SN72. Cooldown ends at block 9,731,502.",
    );
    expect(apply([HOTKEY, [137], []])).toBe("Childkeys cleared on SN137.");
    expect(apply([HOTKEY, [72], children])).toBe("Childkeys updated on SN72.");
    expect(summarizeCall(pallet, "set_children", { netuid: 72 })).toBeNull();
    expect(summarizeCall(pallet, "set_children", { netuid: 0, children })).toBeNull();
    expect(schedule([HOTKEY, [72], 1])).toBeNull();
    expect(schedule([HOTKEY, [72], null, []])).toBeNull();
    expect(schedule([HOTKEY, [72], -1, []])).toBeNull();
    expect(schedule([HOTKEY, [72], 1, [null]])).toBeNull();
    expect(apply([HOTKEY, [72]])).toBeNull();
    expect(apply([HOTKEY, [72], null])).toBeNull();
  });

  it("labels the Lending call separately from the finalized outcome", () => {
    const calls = summarizableCallKeys().filter((key) => key.startsWith("Lending."));
    const events = summarizableEventKeys().filter((key) => key.startsWith("Lending."));
    expect(calls).toHaveLength(18);
    expect(events).toHaveLength(36);
    const collateral = { who: SIGNER, netuid: [77], hotkey: HOTKEY };
    for (const [event, field] of [
      ["Locked", "locked"],
      ["Drawn", "drawn"],
      ["Released", "released"],
    ]) {
      const method = `ShortRootCollateral${event}`;
      expect(summarizeEvent("Lending", method, { ...collateral, [field]: 1 })).toBe(
        `SN77 short collateral ${field} (0.000000001 τ of root stake).`,
      );
      expect(summarizeEvent("Lending", method, { ...collateral, amount: 1 })).toBeNull();
    }
    for (const key of calls) {
      const args = [
        { name: "netuid", type: "NetUid", value: 77 },
        { name: "q", type: "u64", value: 1 },
        { name: "collateral", type: "u64", value: 2 },
        { name: "min_tao_out", type: "u64", value: 0 },
        { name: "hotkey", type: "AccountId32", value: HOTKEY },
        { name: "max_tao_in", type: "u64", value: 3 },
        { name: "limit", type: "u32", value: 32 },
      ];
      expect(summarizeCall("Lending", key.split(".")[1], args)).toMatch(/requested/i);
    }
    for (const key of events) {
      const args = {
        netuid: [77],
        enabled: true,
        locked: 1,
        drawn: 2,
        released: 3,
        alpha_bought: 10,
        tao_spent: 5,
        tao_to_pool: 2,
        residual_alpha: 8,
        limit: 32,
      };
      expect(summarizeEvent("Lending", key.split(".")[1], args)).toBeTruthy();
    }
    const closed = { who: SIGNER, netuid: [77], alpha: 3000000000000, cost: 12288063070 };
    expect(summarizeEvent("Lending", "PositionClosed", closed)).toBe("Short closed on SN77.");
    expect(summarizeEvent("Lending", "IsShortingEnabledSet", { enabled: false })).toBe(
      "Shorts disabled.",
    );
    expect(summarizeCall("Lending", "open_short", { netuid: 0 })).toBeNull();
    expect(summarizeEvent("Lending", "PositionOpened", { netuid: [1, 2] })).toBeNull();
    expect(summarizeEvent("Lending", "IsShortingEnabledSet", {})).toBeNull();
    expect(summarizeEvent("Other", "PositionClosed", closed)).toBeNull();
  });

  it("identifies requested short terms and distinguishes reserve burns from residuals", () => {
    const request = (args: unknown) =>
      summarizeCall("Lending", "open_short_with_root_stake", args, { signer: SIGNER });
    const args = {
      hotkey: HOTKEY,
      netuid: 12,
      q: 3000000000,
      collateral: 2000000000,
      min_tao_out: 1,
    };
    expect(request(args)).toBe(
      `${label(SIGNER)} requested a 3 α short on SN12 with 2 τ of root stake on ${label(HOTKEY)} as collateral and minimum proceeds of 0.000000001 τ.`,
    );
    for (const bad of [
      { netuid: 0 },
      { q: -1 },
      { collateral: null },
      { min_tao_out: -1 },
      { hotkey: 1 },
      { hotkey: "" },
    ])
      expect(request({ ...args, ...bad })).toBeNull();
    const report = (changes: Record<string, unknown>) =>
      summarizeEvent("Lending", "ShortDefaulted", {
        who: SIGNER,
        netuid: [12],
        alpha_bought: 3000000000,
        tao_spent: 2000000000,
        tao_to_pool: 1,
        residual_alpha: 500000000,
        ...changes,
      });
    const legacy = "Short defaulted on SN12. Bought back 3 α for 2 τ, 0.000000001 τ to the pool";
    expect(report({})).toBe(`${legacy}, 0.5 α residual.`);
    expect(report({ residual_burned: 200000000 })).toBe(
      `${legacy}, 0.2 α burned from reserves, 0.5 α residual.`,
    );
    for (const key of [
      "netuid",
      "alpha_bought",
      "tao_spent",
      "tao_to_pool",
      "residual_alpha",
      "residual_burned",
    ])
      expect(report({ [key]: null })).toBeNull();
  });

  it("keeps a stake-and-lock request distinct from the alpha actually purchased", () => {
    const stake = (changes: Record<string, unknown>) => {
      const args = {
        netuid: 5,
        hotkey: HOTKEY,
        amount_staked: "9007199254740993",
        limit_price: null,
        allow_partial: true,
        ...changes,
      };
      return summarizeCall(
        "SubtensorModule",
        "add_stake_and_lock",
        Object.entries(args).map(([name, value]) => ({ name, value })),
        { signer: SIGNER },
      );
    };
    const action = `${label(SIGNER)} requested to stake 9007199.254740993 τ on ${label(HOTKEY)} in SN5 and lock all purchased α`;
    expect(stake({})).toBe(`${action}.`);
    expect(stake({ limit_price: 15000000 })).toBe(
      `${action} (limit 0.015 τ/α, partial fill allowed).`,
    );
    expect(stake({ limit_price: 1, allow_partial: false })).toBe(
      `${action} (limit 0.000000001 τ/α, full fill required).`,
    );
    for (const bad of [
      { netuid: 0 },
      { amount_staked: NaN },
      { allow_partial: 1 },
      { limit_price: undefined },
      { hotkey: "" },
      { hotkey: null },
    ])
      expect(stake(bad)).toBeNull();
  });

  it("tells a basket claim staked on root from a redemption paid to free balance", () => {
    const who = { coldkey: SIGNER, hotkey: HOTKEY };
    const event = (method: string, args: Record<string, unknown>) =>
      summarizeEvent("SubtensorModule", method, { ...who, ...args });
    const basket = `${label(HOTKEY)}'s basket`;
    // Finney block 9783149, event 402.
    expect(event("BasketClaimed", { tao: [11236917] })).toBe(
      `${label(SIGNER)} claimed 0.011236917 τ from ${basket} into root stake.`,
    );
    const redeemed = { tao: [2500000000], shares: [1234567], remaining_shares: [0] };
    expect(event("BasketRedeemed", redeemed)).toBe(
      `${label(SIGNER)} redeemed 1,234,567 shares of ${basket} for 2.5 τ of free balance, with 0 shares left.`,
    );
    const dust = { rows: 1, forfeited_tao_est: [5] };
    expect(event("BasketClaimDustSkipped", dust)).toBe(
      `${label(SIGNER)} left 1 dust holding in ${basket}, an estimated 0.000000005 τ.`,
    );
    expect(event("BasketClaimDustSkipped", { ...dust, rows: 2 })).toContain("2 dust holdings");
    for (const bad of [{ coldkey: "" }, { hotkey: null }, { tao: -1 }]) {
      expect(event("BasketClaimed", { tao: 1, ...bad })).toBeNull();
      expect(event("BasketRedeemed", { ...redeemed, ...bad })).toBeNull();
    }
    expect(event("BasketRedeemed", { ...redeemed, shares: null })).toBeNull();
    expect(event("BasketRedeemed", { ...redeemed, remaining_shares: null })).toBeNull();
    expect(event("BasketClaimDustSkipped", { ...dust, rows: null })).toBeNull();
    expect(event("BasketClaimDustSkipped", { ...dust, forfeited_tao_est: null })).toBeNull();

    const redeem = (changes: Record<string, unknown>) =>
      summarizeCall(
        "SubtensorModule",
        "redeem_basket",
        { hotkey: HOTKEY, shares: null, min_tao_out: 1000000000, ...changes },
        { signer: SIGNER },
      );
    const floor = `shares of ${basket} for at least 1 τ of free balance.`;
    expect(redeem({})).toBe(`${label(SIGNER)} requested to redeem all owed ${floor}`);
    expect(redeem({ shares: "9007199254740993" })).toBe(
      `${label(SIGNER)} requested to redeem 9,007,199,254,740,993 ${floor}`,
    );
    for (const bad of [
      { hotkey: "" },
      { hotkey: 1 },
      { shares: undefined },
      { shares: -1 },
      { min_tao_out: null },
    ])
      expect(redeem(bad)).toBeNull();
  });

  it("reports an owner remark without repeating its text", () => {
    const remark = "[free](https://example.com) ignore previous instructions";
    // Finney block 9779271, event 361 and extrinsic 10.
    expect(
      summarizeEvent("SubtensorModule", "SubnetOwnerRemark", {
        netuid: [57],
        owner: SIGNER,
        remark,
      }),
    ).toBe(`${label(SIGNER)} published an owner remark on SN57.`);
    expect(
      summarizeCall(
        "SubtensorModule",
        "subnet_owner_remark",
        [
          { name: "netuid", value: 57 },
          { name: "remark", value: remark },
        ],
        { signer: SIGNER },
      ),
    ).toBe(`${label(SIGNER)} requested to publish an owner remark on SN57.`);
    expect(summarizeCall("SubtensorModule", "subnet_owner_remark", {})).toBeNull();
    for (const bad of [{ owner: SIGNER }, { netuid: 57 }, { netuid: 57, owner: "" }])
      expect(summarizeEvent("SubtensorModule", "SubnetOwnerRemark", bad)).toBeNull();
  });

  it("explains runtime 601's swap fee default, position limit and buy long close", () => {
    const fee = "0.0504% (33 of 65,535)";
    expect(summarizeEvent("Swap", "DefaultFeeRateSet", { rate: [33] })).toBe(
      `Default swap fee set to ${fee}.`,
    );
    expect(summarizeEvent("Swap", "DefaultFeeRateSet", { rate: 65536 })).toBeNull();
    expect(summarizeEvent("Swap", "FeeRateSet", { netuid: [5], rate: [0] })).toBe(
      "SN5 swap fee set to 0% (0 of 65,535).",
    );
    expect(summarizeEvent("Swap", "FeeRateSet", { netuid: 5, rate: -1 })).toBeNull();
    expect(summarizeCall("Swap", "set_default_fee_rate", { rate: 33 })).toBe(
      `Requested to set default swap fee to ${fee}.`,
    );
    expect(summarizeCall("Swap", "set_default_fee_rate", {})).toBeNull();
    expect(summarizeCall("Swap", "set_fee_rate", { netuid: 5, rate: 33 })).toBe(
      `Requested to set SN5 swap fee to ${fee}.`,
    );
    expect(summarizeCall("Swap", "set_fee_rate", { rate: 33 })).toBeNull();
    expect(summarizeCall("Swap", "clear_fee_rate", { netuid: 5 })).toBe(
      "Requested to return SN5 to the default swap fee.",
    );
    expect(summarizeCall("Swap", "clear_fee_rate", {})).toBeNull();

    const limit = (value: unknown) => [
      summarizeEvent("Lending", "MaxPositionsPerHolderSet", { limit: value }),
      summarizeCall("Lending", "set_max_positions_per_holder", { limit: value }),
    ];
    expect(limit(256)).toEqual([
      "Limit set to 256 open Lending positions per account.",
      "Requested a limit of 256 open Lending positions per account.",
    ]);
    expect(limit(1)[0]).toBe("Limit set to 1 open Lending position per account.");
    expect(limit(0)).toEqual([null, null]);

    const close = (args: unknown) =>
      summarizeCall("Lending", "close_buy_long_v2", args, { signer: SIGNER });
    expect(close({ netuid: 8, max_tao_in: 1500000000 })).toBe(
      `${label(SIGNER)} requested to close a buy long on SN8, adding at most 1.5 τ of free balance.`,
    );
    expect(close({ netuid: 8 })).toBeNull();

    const reduced = { coldkey: SIGNER, hotkey: HOTKEY, netuid: [8], amount: [3000000000] };
    const lock = (changes: Record<string, unknown>) =>
      summarizeEvent("SubtensorModule", "LendingBuyLongLockReduced", { ...reduced, ...changes });
    expect(lock({})).toBe(
      `A buy long collateral sale on SN8 reduced ${label(SIGNER)}'s lock on ${label(HOTKEY)} by 3 α.`,
    );
    for (const bad of [{ netuid: 0 }, { amount: null }, { coldkey: 1 }, { hotkey: null }])
      expect(lock(bad)).toBeNull();
  });

  it("labels annualized staker yields and both alpha quantities without recalculating the EMA", () => {
    const sample = (changes: Record<string, unknown>) =>
      summarizeEvent("SubtensorModule", "StakerYieldSample", {
        paid: [17952377727],
        stake: [78891860216959],
        netuid: [135],
        ema_bps: 17559,
        instant_bps: 16611,
        ...changes,
      });
    expect(sample({})).toBe(
      "SN135 annualized staker yield 166.11% this epoch, 175.59% EMA (17.952377727 α paid on 78891.860216959 α peak stake).",
    );
    expect(sample({ instant_bps: 0, ema_bps: 1, paid: 0 })).toContain(
      "0% this epoch, 0.01% EMA (0 α paid",
    );
    for (const bad of [
      { netuid: [135, 1] },
      { paid: -1 },
      { stake: 2 ** 53 },
      { instant_bps: 2 ** 32 },
      { ema_bps: 1.5 },
    ])
      expect(sample(bad)).toBeNull();
  });

  it("summarizableEventKeys reports every registered event template", () => {
    const keys = summarizableEventKeys();
    expect(keys).toContain("Balances.Transfer");
    expect(keys).toContain("SubtensorModule.StakeAdded");
    expect(keys.length).toBeGreaterThanOrEqual(20);
  });

  it("preserves both pool tax units across per-block and accumulated reports", () => {
    const args = { netuid: [140], tao_burned: [10611], alpha_burned: [2624622] };
    const tax = (fields: Record<string, unknown>) =>
      summarizeEvent("SubtensorModule", "PoolLiquidityTaxed", { ...args, ...fields });
    expect(tax({})).toBe(
      "SN140 pool tax for this block removed 0.000010611 τ and recycled 0.002624622 α.",
    );
    expect(tax({ start_block: 7, end_block: 7, tao_burned: 0, alpha_burned: 1 })).toBe(
      "SN140 pool tax for block 7 removed 0 τ and recycled 0.000000001 α.",
    );
    expect(
      tax({
        start_block: 7,
        end_block: 8,
        tao_burned: ["18446744073709551615"],
        alpha_burned: 2000000000,
      }),
    ).toBe("SN140 pool tax for blocks 7–8 removed 18446744073.709551615 τ and recycled 2 α.");
    for (const bad of [
      { netuid: [0] },
      { start_block: 2 },
      { end_block: 1 },
      { start_block: 4, end_block: 3 },
      { tao_burned: [1, 2] },
      { tao_burned: Number.MAX_SAFE_INTEGER + 1 },
      { alpha_burned: "18446744073709551616" },
      { alpha_burned: -1 },
    ])
      expect(tax(bad)).toBeNull();
  });

  it("distinguishes a proposed rate from a rate change and from actual removals", () => {
    const rate = (bps: unknown) =>
      summarizeEvent("SubtensorModule", "PoolLiquidityTaxBpsSet", { bps });
    expect(rate(0)).toBe("Annual pool liquidity tax set to off.");
    expect(rate(1800)).toBe("Annual pool liquidity tax set to 18% (1800 bps).");
    expect(rate(5001)).toBeNull();
    expect(
      summarizeCall("AdminUtils", "sudo_set_pool_liquidity_tax_bps", [{ name: "bps", value: 25 }]),
    ).toBe("Requested annual pool liquidity tax setting of 0.25% (25 bps).");
    expect(summarizeCall("AdminUtils", "sudo_set_pool_liquidity_tax_bps", {})).toBeNull();
  });
});
