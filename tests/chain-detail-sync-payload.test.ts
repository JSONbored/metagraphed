// The chain-detail sync payload validator (#9208).
//
// The rules that matter are the ones where "reject" and "accept null" are
// DIFFERENT answers for the same-looking absence: an inherent has no signer, an
// uncorrelated extrinsic has no success, a Finalization event has no
// extrinsic_index. Each of those is a real fact the contract carries, and each
// would be destroyed by a validator that either rejected null or accepted it
// everywhere.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  CHAIN_DETAIL_SYNC_MAX_BLOCKS,
  parseChainDetailSync,
} from "../src/chain-detail-sync-payload.ts";

const SYNCED_AT = 1_785_800_000_000;
const HASH = `0x${"ab".repeat(32)}`;
const XT_HASH = `0x${"cd".repeat(32)}`;

function extrinsic(over: Record<string, unknown> = {}) {
  return {
    block_number: 8_762_600,
    extrinsic_index: 0,
    extrinsic_hash: XT_HASH,
    signer: "5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM",
    call_module: "SubtensorModule",
    call_function: "set_weights",
    success: true,
    fee_tao: "0.000002131419",
    tip_tao: "0",
    call_args: '[{"name":"netuid","type":"u16","value":1}]',
    observed_at: 1_785_799_000_000,
    ...over,
  };
}

function chainEvent(over: Record<string, unknown> = {}) {
  return {
    block_number: 8_762_600,
    event_index: 0,
    pallet: "Balances",
    method: "Transfer",
    args: '{"amount":30681}',
    phase: "ApplyExtrinsic",
    extrinsic_index: 0,
    observed_at: 1_785_799_000_000,
    ...over,
  };
}

function accountEvent(over: Record<string, unknown> = {}) {
  return {
    block_number: 8_762_600,
    event_index: 0,
    extrinsic_index: 0,
    event_kind: "StakeAdded",
    hotkey: "5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM",
    coldkey: null,
    netuid: 1,
    uid: 12,
    amount_tao: "1.5",
    alpha_amount: "2.25",
    observed_at: 1_785_799_000_000,
    ...over,
  };
}

function block(over: Record<string, unknown> = {}) {
  return {
    block_number: 8_762_600,
    block_hash: HASH,
    observed_at: 1_785_799_000_000,
    spec_version: 291,
    extrinsics: [extrinsic()],
    chain_events: [chainEvent()],
    account_events: [accountEvent()],
    ...over,
  };
}

function parse(body: unknown) {
  return parseChainDetailSync(body, SYNCED_AT);
}

function rejects(body: unknown, pattern: RegExp, status = 400) {
  const result = parse(body);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, status);
  assert.match(result.error, pattern);
}

describe("parseChainDetailSync — the happy path", () => {
  test("shapes each family into the writer's exact column set", () => {
    const result = parse({ blocks: [block()] });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const { blockRows, extrinsicRows, chainEventRows, accountEventRows, head } =
      result.rows;
    assert.equal(head, 8_762_600);
    assert.deepEqual(blockRows, [
      {
        block_number: 8_762_600,
        block_hash: HASH,
        spec_version: 291,
        extrinsic_count: 1,
        chain_event_count: 1,
        account_event_count: 1,
        observed_at: 1_785_799_000_000,
        synced_at: SYNCED_AT,
        native_transfer_tao: "0",
        stake_flow_tao: "1.5",
        economic_activity_tao: "1.5",
        fee_tao: "0.000002131419",
        tip_tao: "0",
        issuance_tao: "0",
        subnet_ids: "[1]",
        economics_complete: 1,
      },
    ]);
    // success arrives as a JSON boolean and is stored as D1's 0/1 flag.
    assert.equal(extrinsicRows[0].success, 1);
    // The exact decimal string is preserved, never coerced to a number.
    assert.equal(extrinsicRows[0].fee_tao, "0.000002131419");
    assert.equal(typeof extrinsicRows[0].call_args, "string");
    assert.equal(chainEventRows[0].phase, "ApplyExtrinsic");
    assert.equal(accountEventRows[0].amount_tao, "1.5");
  });

  test("head is the MAX across a multi-block batch, not the last entry", () => {
    const result = parse({
      blocks: [
        block({
          block_number: 8_762_601,
          extrinsics: [],
          chain_events: [],
          account_events: [],
        }),
        block({
          block_number: 8_762_600,
          extrinsics: [],
          chain_events: [],
          account_events: [],
        }),
      ],
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.rows.head, 8_762_601);
  });

  test("the three load-bearing nulls are ACCEPTED, not rejected", () => {
    const result = parse({
      blocks: [
        block({
          // An inherent: no signer, no fee, no correlated success event.
          extrinsics: [
            extrinsic({
              signer: null,
              success: null,
              fee_tao: null,
              tip_tao: null,
              extrinsic_hash: null,
              call_args: null,
            }),
          ],
          // A Finalization event belongs to no extrinsic.
          chain_events: [
            chainEvent({
              phase: "Finalization",
              extrinsic_index: null,
              args: null,
            }),
          ],
          account_events: [
            accountEvent({
              extrinsic_index: null,
              hotkey: null,
              netuid: null,
              uid: null,
              amount_tao: null,
              alpha_amount: null,
            }),
          ],
        }),
      ],
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.rows.extrinsicRows[0].success, null);
    assert.equal(result.rows.extrinsicRows[0].signer, null);
    assert.equal(result.rows.chainEventRows[0].extrinsic_index, null);
  });

  test("success:false stores 0, not null — a failed extrinsic is not an unknown one", () => {
    const result = parse({
      blocks: [block({ extrinsics: [extrinsic({ success: false })] })],
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.rows.extrinsicRows[0].success, 0);
  });

  test("a repeated natural key collapses to the LAST copy", () => {
    const result = parse({
      blocks: [
        block({
          extrinsics: [extrinsic(), extrinsic({ call_function: "serve_axon" })],
          chain_events: [chainEvent(), chainEvent({ method: "Withdraw" })],
          account_events: [accountEvent(), accountEvent({ netuid: 7 })],
        }),
        block(),
      ],
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.rows.blockRows.length, 1);
    assert.equal(result.rows.extrinsicRows.length, 1);
    assert.equal(result.rows.chainEventRows.length, 1);
    assert.equal(result.rows.accountEventRows.length, 1);
    // The block re-sent LAST wins, which is what a re-POST means.
    assert.equal(result.rows.extrinsicRows[0].call_function, "set_weights");
  });
});

describe("parseChainDetailSync — what it refuses", () => {
  test("a body that is not {blocks:[...]}, or an empty batch", () => {
    rejects(null, /must be \{blocks/);
    rejects({}, /must be \{blocks/);
    rejects({ blocks: {} }, /must be \{blocks/);
    rejects({ blocks: [] }, /must be \{blocks/);
    rejects({ blocks: ["nope"] }, /entries must be objects/);
  });

  test("too many blocks is a 413, not a 400", () => {
    rejects(
      {
        blocks: Array.from(
          { length: CHAIN_DETAIL_SYNC_MAX_BLOCKS + 1 },
          (_, i) => block({ block_number: 8_000_000 + i }),
        ),
      },
      /at most 16 blocks/,
      413,
    );
  });

  test("too many detail rows is a 413", () => {
    // 16 blocks x 5,001 events clears the 80,000-row ceiling.
    rejects(
      {
        blocks: Array.from({ length: CHAIN_DETAIL_SYNC_MAX_BLOCKS }, (_, b) =>
          block({
            block_number: 8_000_000 + b,
            extrinsics: [],
            account_events: [],
            chain_events: Array.from({ length: 5_001 }, (_, i) =>
              chainEvent({ block_number: 8_000_000 + b, event_index: i }),
            ),
          }),
        ),
      },
      /at most 80000 detail rows/,
      413,
    );
  });

  test("block-envelope fields", () => {
    rejects(
      { blocks: [block({ block_number: -1 })] },
      /block_number must be an index/,
    );
    rejects(
      { blocks: [block({ block_number: 1.5 })] },
      /block_number must be an index/,
    );
    rejects(
      { blocks: [block({ block_hash: "0xdeadbeef" })] },
      /block_hash must be/,
    );
    rejects(
      { blocks: [block({ observed_at: 0 })] },
      /observed_at must be epoch ms/,
    );
    rejects(
      { blocks: [block({ spec_version: null })] },
      /spec_version must be/,
    );
    rejects({ blocks: [block({ extrinsics: null })] }, /each block needs/);
    rejects({ blocks: [block({ chain_events: null })] }, /each block needs/);
    rejects({ blocks: [block({ account_events: null })] }, /each block needs/);
    rejects(
      { blocks: [block({ parent_hash: "0xdeadbeef" })] },
      /parent_hash must be 0x \+ 64 hex, or null/,
    );
    rejects(
      { blocks: [block({ author: "0x" + "ab".repeat(32) })] },
      /author must be an SS58 address, or null/,
    );
    rejects({ blocks: [block({ author: 7 })] }, /author must be/);
  });

  test("a block's header fields are carried when sent, and absent when not (migration 0067)", () => {
    const author = "5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM";
    const sent = parse({
      blocks: [
        block({ parent_hash: `0x${"AB".repeat(32)}`, author }),
        block({
          block_number: 8_762_601,
          parent_hash: null,
          author: null,
          extrinsics: [],
          chain_events: [],
          account_events: [],
        }),
        block({
          block_number: 8_762_602,
          extrinsics: [],
          chain_events: [],
          account_events: [],
        }),
      ],
    });
    assert.ok(sent.ok);
    if (!sent.ok) return;
    const [first, second, third] = sent.rows.blockRows;
    assert.equal(first!.parent_hash, `0x${"ab".repeat(32)}`);
    assert.equal(first!.author, author);
    // A null is the header's own answer (no slot): kept as null.
    assert.equal(second!.parent_hash, null);
    assert.equal(second!.author, null);
    // A producer that does not send them yet adds nothing to the row.
    assert.ok(!("parent_hash" in third!));
    assert.ok(!("author" in third!));
  });

  test("a row whose block_number disagrees with its block's", () => {
    rejects(
      { blocks: [block({ extrinsics: [extrinsic({ block_number: 1 })] })] },
      /an extrinsic's block_number must equal/,
    );
    rejects(
      { blocks: [block({ chain_events: [chainEvent({ block_number: 1 })] })] },
      /a chain event's block_number must equal/,
    );
    rejects(
      {
        blocks: [
          block({ account_events: [accountEvent({ block_number: 1 })] }),
        ],
      },
      /an account event's block_number must equal/,
    );
  });

  test("extrinsic fields", () => {
    const bad = (over: Record<string, unknown>, pattern: RegExp) =>
      rejects({ blocks: [block({ extrinsics: [extrinsic(over)] })] }, pattern);
    rejects(
      { blocks: [block({ extrinsics: ["x"] })] },
      /entries must be objects/,
    );
    bad({ extrinsic_index: -1 }, /extrinsic_index must be an index/);
    bad({ extrinsic_hash: "0xshort" }, /extrinsic_hash must be/);
    bad({ signer: 42 }, /signer must be a string or null/);
    bad({ signer: "x".repeat(513) }, /signer must be a string or null/);
    bad({ call_module: 7 }, /call_module\/call_function/);
    bad({ call_function: 7 }, /call_module\/call_function/);
    bad({ success: "true" }, /success must be a boolean or null/);
    bad({ fee_tao: 0.1 }, /exact decimal strings/);
    bad({ fee_tao: "1e21" }, /exact decimal strings/);
    bad({ tip_tao: "abc" }, /exact decimal strings/);
    bad(
      { call_args: { netuid: 1 } },
      /call_args must be a JSON-encoded string/,
    );
    bad({ observed_at: "now" }, /an extrinsic's observed_at/);
  });

  test("chain-event fields, including the closed phase set", () => {
    const bad = (over: Record<string, unknown>, pattern: RegExp) =>
      rejects(
        { blocks: [block({ chain_events: [chainEvent(over)] })] },
        pattern,
      );
    rejects(
      { blocks: [block({ chain_events: [1] })] },
      /entries must be objects/,
    );
    bad({ event_index: "0" }, /event_index must be an index/);
    bad({ pallet: "" }, /pallet must be an identifier/);
    bad({ pallet: "Bad.Pallet" }, /pallet must be an identifier/);
    bad({ method: 5 }, /method must be an identifier/);
    bad({ args: [1, 2] }, /args must be a JSON-encoded string/);
    // A phase the Worker does not understand would be stored as an unqueryable
    // string, so it is rejected rather than kept.
    bad({ phase: "OnIdle" }, /phase must be one of/);
    bad({ extrinsic_index: -3 }, /a chain event's extrinsic_index/);
    bad({ observed_at: -1 }, /a chain event's observed_at/);
  });

  test("account-event fields, including the pallet-qualified event_kind trap", () => {
    const bad = (over: Record<string, unknown>, pattern: RegExp) =>
      rejects(
        { blocks: [block({ account_events: [accountEvent(over)] })] },
        pattern,
      );
    rejects(
      { blocks: [block({ account_events: [null] })] },
      /entries must be objects/,
    );
    bad({ event_index: null }, /event_index must be an index/);
    bad({ extrinsic_index: "0" }, /an account event's extrinsic_index/);
    // The lakehouse column holds the bare variant; a qualified value here would
    // make ?kind= match on one tier and miss on the other.
    bad({ event_kind: "SubtensorModule.StakeAdded" }, /bare variant name/);
    bad({ event_kind: "" }, /bare variant name/);
    bad({ hotkey: 1 }, /hotkey\/coldkey/);
    bad({ coldkey: {} }, /hotkey\/coldkey/);
    bad({ netuid: -1 }, /netuid\/uid must be indexes/);
    bad({ uid: 1.5 }, /netuid\/uid must be indexes/);
    bad({ amount_tao: 1 }, /exact decimal strings/);
    bad({ alpha_amount: "1.2.3" }, /exact decimal strings/);
    bad({ observed_at: null }, /an account event's observed_at/);
  });
});

describe("parseChainDetailSync — a block in parts", () => {
  const PART = {
    index: 1,
    count: 3,
    extrinsic_count: 40,
    chain_event_count: 144_163,
    account_event_count: 90_000,
  };

  test("a part declares the whole block's counts, and the totals a share cannot know stay unknown", () => {
    const result = parse({ blocks: [block({ part: PART })] });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const [row] = result.rows.blockRows;
    assert.equal(row.extrinsic_count, 40);
    assert.equal(row.chain_event_count, 144_163);
    assert.equal(row.account_event_count, 90_000);
    assert.deepEqual(row.part, { index: 1, count: 3 });
    assert.equal(row.economics_complete, 0);
    for (const key of [
      "native_transfer_tao",
      "stake_flow_tao",
      "economic_activity_tao",
      "issuance_tao",
      "subnet_ids",
    ])
      assert.equal(row[key], null, key);
    // Its rows are the share it carries.
    assert.equal(result.rows.chainEventRows.length, 1);
  });

  test("a block without a part is unchanged", () => {
    const result = parse({ blocks: [block()] });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const [row] = result.rows.blockRows;
    assert.equal(row.part, undefined);
    assert.equal(row.economics_complete, 1);
    assert.equal(row.subnet_ids, "[1]");
  });

  test("a part is posted alone, and names a real part of the block", () => {
    rejects(
      {
        blocks: [
          block({ part: PART }),
          block({ block_number: 8_762_599, part: PART }),
        ],
      },
      /a block part is posted alone/,
    );
    rejects({ blocks: [block({ part: [] })] }, /part must be an object/);
    for (const part of [
      { ...PART, index: 3 },
      { ...PART, count: 1, index: 0 },
      { ...PART, extrinsic_count: -1 },
      { ...PART, chain_event_count: "1" },
      { ...PART, account_event_count: undefined },
    ])
      rejects({ blocks: [block({ part })] }, /part needs index < count/);
  });
});

describe("parseChainDetailSync — EVM receipts (migration 0118)", () => {
  const TX = `0x${"9f".repeat(32)}`;
  const BLOOM = `0x${"00".repeat(255)}80`;
  const executed = (transactionHash: unknown, over = {}) =>
    chainEvent({
      event_index: 4,
      pallet: "Ethereum",
      method: "Executed",
      args: JSON.stringify({
        from: `0x${"11".repeat(20)}`,
        to: `0x${"22".repeat(20)}`,
        transaction_hash: transactionHash,
        exit_reason: { name: "Succeed", values: ["Stopped"] },
      }),
      ...over,
    });
  const receipt = (over: Record<string, unknown> = {}) => ({
    event_index: 4,
    transaction_hash: TX,
    gas_used: 21_000,
    logs_bloom: BLOOM,
    ...over,
  });

  test("a receipt names its block's Executed event, in any shape the hash index reads", () => {
    const bytes = Array.from({ length: 32 }, () => 0x9f);
    for (const hash of [
      TX,
      TX.toUpperCase().replace("0X", "0x"),
      bytes,
      [bytes],
    ]) {
      const result = parse({
        blocks: [
          block({
            chain_events: [chainEvent(), executed(hash)],
            evm_receipts: [
              receipt({
                transaction_hash: TX.toUpperCase().replace("0X", "0x"),
              }),
            ],
          }),
        ],
      });
      assert.equal(result.ok, true, JSON.stringify(hash));
      if (!result.ok) return;
      assert.deepEqual(result.rows.evmReceiptRows, [
        {
          block_number: 8_762_600,
          event_index: 4,
          transaction_hash: TX,
          gas_used: 21_000,
          logs_bloom: BLOOM,
        },
      ]);
    }
  });

  test("a block without receipts carries none, and the row bound does not count them", () => {
    const result = parse({ blocks: [block()] });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.rows.evmReceiptRows, []);
  });

  test("a receipt that is not its block's Executed event of that hash is refused", () => {
    const events = [chainEvent(), executed(TX)];
    const refused = (over: Record<string, unknown>, pattern: RegExp) =>
      rejects(
        {
          blocks: [
            block({ chain_events: events, evm_receipts: [receipt(over)] }),
          ],
        },
        pattern,
      );
    refused(
      { event_index: 0 },
      /must name its block's Ethereum.Executed event/,
    );
    refused(
      { event_index: 9 },
      /must name its block's Ethereum.Executed event/,
    );
    refused(
      { transaction_hash: `0x${"aa".repeat(32)}` },
      /must name its block's Ethereum.Executed event/,
    );
    refused(
      { transaction_hash: "0x12" },
      /transaction_hash must be 0x \+ 64 hex/,
    );
    refused({ gas_used: -1 }, /gas_used must be a non-negative integer/);
    refused({ gas_used: "21000" }, /gas_used must be a non-negative integer/);
    refused({ gas_used: 2 ** 53 }, /gas_used must be a non-negative integer/);
    refused({ logs_bloom: "0x00" }, /logs_bloom must be 0x \+ 512 hex/);
    refused({ event_index: -1 }, /event_index must be an index/);
    rejects(
      { blocks: [block({ chain_events: events, evm_receipts: {} })] },
      /evm_receipts must be an array/,
    );
    rejects(
      { blocks: [block({ chain_events: events, evm_receipts: [null] })] },
      /evm_receipts\[\] entries must be objects/,
    );
    // An Executed event whose args or hash bytes cannot be read names no
    // transaction either: null or unparseable args, args that are no object,
    // and hash bytes of the wrong length or range, bare or in a newtype.
    for (const event of [
      executed(TX, { args: null }),
      executed(TX, { args: "{not json" }),
      executed(TX, { args: "[1]" }),
      executed(Array.from({ length: 31 }, () => 1)),
      executed([Array.from({ length: 32 }, () => 256)]),
      executed(7),
    ]) {
      rejects(
        {
          blocks: [
            block({
              chain_events: [chainEvent(), event],
              evm_receipts: [receipt()],
            }),
          ],
        },
        /must name its block's Ethereum.Executed event/,
      );
    }
    // An Executed event whose hash is no hash names no transaction.
    rejects(
      {
        blocks: [
          block({
            chain_events: [chainEvent(), executed("0x12")],
            evm_receipts: [receipt()],
          }),
        ],
      },
      /must name its block's Ethereum.Executed event/,
    );
    // Another block's Executed event is not this block's.
    rejects(
      {
        blocks: [
          block({ chain_events: events }),
          block({
            block_number: 8_762_601,
            chain_events: [chainEvent({ block_number: 8_762_601 })],
            extrinsics: [extrinsic({ block_number: 8_762_601 })],
            account_events: [accountEvent({ block_number: 8_762_601 })],
            evm_receipts: [receipt()],
          }),
        ],
      },
      /must name its block's Ethereum.Executed event/,
    );
  });
});
