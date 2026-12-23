import assert from "node:assert/strict";
import { test } from "vitest";
import {
  INDEXED_EVENT_KINDS,
  EVENT_KIND_CATEGORIES,
  INGESTED_EVENT_KINDS,
  formatAccountEvent,
  formatAccountActivity,
  formatAccountDay,
  formatRegistration,
  buildAccountSummary,
  buildAccountEvents,
  buildSubnetEventSummary,
  buildAccountSubnets,
  loadAccountHistory,
  ACCOUNT_EVENT_SUMMARY_SCAN_CAP,
  buildAccountTransfers,
  ACCOUNT_ACTIVITY_MODULES_WINDOW,
} from "../src/account-events.ts";
import { EVENTS_CSV_COLUMNS } from "../workers/request-handlers/entities.ts";
import { withUsdAtTx } from "../src/price-at-tx.ts";
import { readFileSync } from "node:fs";

test("INDEXED_EVENT_KINDS covers the core entity events", () => {
  for (const k of [
    "NeuronRegistered",
    "StakeAdded",
    "StakeRemoved",
    "WeightsSet",
    "AxonServed",
    "PrometheusServed",
  ]) {
    assert.ok(INDEXED_EVENT_KINDS.includes(k), `missing ${k}`);
  }
});

test("INGESTED_EVENT_KINDS accepts PrometheusServed for kind filters", () => {
  assert.ok(INGESTED_EVENT_KINDS.includes("PrometheusServed"));
});

test("INGESTED_EVENT_KINDS accepts AxonInfoRemoved for kind filters", () => {
  assert.ok(INGESTED_EVENT_KINDS.includes("AxonInfoRemoved"));
});

test("INGESTED_EVENT_KINDS accepts BurnSet (subnet registration cost) for kind filters", () => {
  assert.ok(INGESTED_EVENT_KINDS.includes("BurnSet"));
});

test("INGESTED_EVENT_KINDS accepts expanded Subtensor lifecycle event filters", () => {
  for (const kind of [
    "NeuronDeregistered",
    "RegistrationAllowed",
    "PowRegistrationAllowed",
    "SubnetOwnerHotkeySet",
  ]) {
    assert.ok(INGESTED_EVENT_KINDS.includes(kind), `missing ${kind}`);
  }
});

test("INGESTED_EVENT_KINDS accepts ColdkeySwapScheduled for kind filters", () => {
  assert.ok(INGESTED_EVENT_KINDS.includes("ColdkeySwapScheduled"));
});

test("INGESTED_EVENT_KINDS accepts Faucet for testnet account credit filters", () => {
  assert.ok(INGESTED_EVENT_KINDS.includes("Faucet"));
});

test("INGESTED_EVENT_KINDS accepts StakeTransferred (cross-coldkey stake move) for kind filters", () => {
  assert.ok(INGESTED_EVENT_KINDS.includes("StakeTransferred"));
});

test("INGESTED_EVENT_KINDS accepts the kinds found by the 2026-07-14/15 exhaustive decode audit (indexer-rs has always curated these; the JS allowlist never learned their names)", () => {
  for (const kind of [
    "CRV3WeightsCommitted",
    "CRV3WeightsRevealed",
    "TimelockedWeightsCommitted",
    "TimelockedWeightsRevealed",
    "AutoStakeAdded",
    "StakeSwapped",
    "Deposit",
    "Withdraw",
    "Reserved",
    "Unreserved",
    "Endowed",
    "DustLost",
    "Issued",
  ]) {
    assert.ok(INGESTED_EVENT_KINDS.includes(kind), `missing ${kind}`);
  }
});

test("INGESTED_EVENT_KINDS accepts subnet leasing + crowdloan kinds (#6718)", () => {
  for (const kind of [
    "SubnetLeaseCreated",
    "SubnetLeaseTerminated",
    "SubnetLeaseDividendsDistributed",
    "Contributed",
    "Withdrew",
  ]) {
    assert.ok(INGESTED_EVENT_KINDS.includes(kind), `missing ${kind}`);
  }
});

test("INGESTED_EVENT_KINDS accepts child-hotkey delegation kinds (#6722)", () => {
  for (const kind of ["SetChildrenScheduled", "ChildKeyTakeSet"]) {
    assert.ok(INGESTED_EVENT_KINDS.includes(kind), `missing ${kind}`);
  }
});

test("INGESTED_EVENT_KINDS accepts the Gamma and Services kinds (#13164)", () => {
  // Forward-compat like AxonInfoRemoved: the structured decode lands with
  // the engine, and ?kind= must accept a kind the runtime demonstrably
  // fires instead of 400ing on it.
  for (const kind of [
    "GammaMinted",
    "GammaMoved",
    "GammaDepositClosed",
    "GammaDepositSpenderSet",
    "GammaDepositDailySpendCapSet",
    "GammaSpent",
    "GammaSpendSkipped",
    "SubnetGammaEmissionSet",
    "GammaEmissionMinted",
    "ServiceSet",
    "ServiceRemoved",
  ]) {
    assert.ok(INGESTED_EVENT_KINDS.includes(kind), `missing ${kind}`);
  }
});

test("INGESTED_EVENT_KINDS accepts spec 498's Gamma balance kinds", () => {
  // GammaBalances' three movers: the poller decodes their accounts and
  // netuid into account events, so ?kind= must accept each.
  for (const kind of ["GammaDeposited", "GammaWithdrawn", "GammaTransferred"]) {
    assert.ok(INGESTED_EVENT_KINDS.includes(kind), `missing ${kind}`);
  }
});

test("INGESTED_EVENT_KINDS accepts the lock and identity kinds", () => {
  // The poller's decode names their accounts and subnet, so ?kind= must
  // accept each instead of 400ing on a kind the runtime fires.
  for (const kind of [
    "StakeLocked",
    "StakeUnlocked",
    "LockMoved",
    "PerpetualLockUpdated",
    "ChainIdentitySet",
    "ArbitrationPeriodExtended",
    "SubnetIdentitySet",
    "SubnetIdentityRemoved",
  ]) {
    assert.ok(INGESTED_EVENT_KINDS.includes(kind), `missing ${kind}`);
  }
});

test("Lending holder filters keep policy and transfer totals separate", () => {
  const kinds = INGESTED_EVENT_KINDS.filter(
    (kind) => EVENT_KIND_CATEGORIES[kind] === "lending",
  );
  assert.equal(kinds.length, 26);
  assert.equal(new Set(kinds).size, kinds.length);
  assert.ok(kinds.includes("PositionClosed"));
  assert.ok(kinds.includes("LongOpened"));
  assert.ok(kinds.includes("BuyLongDefaulted"));
  assert.ok(kinds.includes("ShortRootCollateralLocked"));
  assert.ok(kinds.includes("ShortRootCollateralDrawn"));
  assert.ok(kinds.includes("ShortRootCollateralReleased"));
  assert.ok(!INGESTED_EVENT_KINDS.includes("ShortFundingSet"));
  const out = buildSubnetEventSummary(
    kinds.map((event_kind) => ({ event_kind, event_count: 1 })),
    [],
    77,
  );
  assert.equal(out.categories.length, 1);
  assert.equal(out.categories[0].category, "lending");
  assert.equal(out.categories[0].event_count, kinds.length);
  assert.equal(out.categories[0].amount_tao, 0);
});

test("runtime 601 and 602 events that name an account are kinds, and chain-wide policy is not", () => {
  const categories = {
    BasketRedeemed: "stake",
    SubnetOwnerRemark: "identity",
    LendingBuyLongLockReduced: "stake",
  };
  for (const [kind, category] of Object.entries(categories)) {
    assert.ok(INGESTED_EVENT_KINDS.includes(kind), kind);
    assert.equal(EVENT_KIND_CATEGORIES[kind], category);
  }
  for (const policy of ["DefaultFeeRateSet", "MaxPositionsPerHolderSet"])
    assert.ok(!INGESTED_EVENT_KINDS.includes(policy), policy);
});

test("INGESTED_EVENT_KINDS accepts spec 499's HotkeyDisassociated", () => {
  // disassociate_hotkey's one event names the coldkey and the hotkey it
  // released; the poller decodes both, so ?kind= must accept it and file it
  // with the other key-ownership changes.
  assert.ok(INGESTED_EVENT_KINDS.includes("HotkeyDisassociated"));
  const out = buildSubnetEventSummary(
    [{ event_kind: "HotkeyDisassociated", event_count: 1 }],
    [],
    7,
  );
  assert.equal(out.event_kinds[0]?.category, "identity");
});

test("INGESTED_EVENT_KINDS accepts FeeRateSet (#13165)", () => {
  // Same forward-compat footing as the Gamma kinds: the v490 Swap pallet's
  // one event lands raw-only today, and ?kind= must accept a kind the
  // runtime demonstrably fires instead of 400ing on it.
  assert.ok(INGESTED_EVENT_KINDS.includes("FeeRateSet"), "missing FeeRateSet");
});

test("INGESTED_EVENT_KINDS accepts the nine LimitOrders kinds (#13165)", () => {
  // Same forward-compat footing: OrderExecuted has 8.4M-block-range live
  // history already, and the structured decode lands with the engine.
  for (const kind of [
    "OrderExecuted",
    "OrderSkipped",
    "OrderCancelled",
    "OrderApproved",
    "GroupExecutionSummary",
    "LimitOrdersPalletStatusChanged",
    "LinkedOutputRecorded",
    "LinkedOutputConsumed",
    "LinkedOutputPruned",
  ]) {
    assert.ok(INGESTED_EVENT_KINDS.includes(kind), `missing ${kind}`);
  }
});

test("INGESTED_EVENT_KINDS accepts EvmKeyAssociated (#13165)", () => {
  // Same forward-compat footing: the associations themselves are read from
  // state.evm_associations (migration 0095).
  assert.ok(
    INGESTED_EVENT_KINDS.includes("EvmKeyAssociated"),
    "missing EvmKeyAssociated",
  );
});

test("INGESTED_EVENT_KINDS accepts TaoUsdPriceFed (#13164)", () => {
  // Same forward-compat footing as the Gamma kinds: the oracle-feed decode
  // lands with the engine.
  assert.ok(INGESTED_EVENT_KINDS.includes("TaoUsdPriceFed"));
});

test("INGESTED_EVENT_KINDS accepts the coldkey-swap v2 kinds (#13166)", () => {
  // Same forward-compat footing: the structured decode (into
  // app.coldkey_swap_announcements / app.key_successors) lands with the
  // engine. Every name verified against live Finney v490 metadata.
  for (const kind of [
    "ColdkeySwapAnnounced",
    "ColdkeySwapReset",
    "ColdkeySwapDisputed",
    "ColdkeySwapCleared",
    "ColdkeySwapAnnouncementDelaySet",
    "ColdkeySwapReannouncementDelaySet",
    "AllBalanceUnstakedAndTransferredToNewColdkey",
    "HotkeySwappedOnSubnet",
  ]) {
    assert.ok(INGESTED_EVENT_KINDS.includes(kind), `missing ${kind}`);
  }
});

test("INGESTED_EVENT_KINDS accepts the Proxy and Multisig pallet kinds (#13166)", () => {
  // Same forward-compat footing: the structured decode (into app.proxies)
  // lands with the engine. Every name verified against live
  // Finney v490 metadata.
  for (const kind of [
    "ProxyAdded",
    "ProxyRemoved",
    "PureCreated",
    "PureKilled",
    "NewMultisig",
    "MultisigApproval",
    "MultisigExecuted",
    "MultisigCancelled",
  ]) {
    assert.ok(INGESTED_EVENT_KINDS.includes(kind), `missing ${kind}`);
  }
});

test("basket and collateral kinds support public filters and meaningful summary categories", () => {
  const categories = {
    BasketDeposited: "stake",
    BasketStakedIn: "stake",
    BasketClaimed: "stake",
    BasketHoldingConverted: "stake",
    BetaBaselineStamped: "stake",
    BasketAlphaWrittenOff: "stake",
    SubnetLeaseDividendSkipped: "governance",
    SharePoolDenominatorReconciled: "stake",
    BasketSwapped: "stake",
    BasketClaimDustSkipped: "stake",
    CollateralLocked: "stake",
    MinCollateralSet: "governance",
    LiquidAlphaConsensusModeSet: "governance",
  };
  for (const kind of Object.keys(categories))
    assert.ok(INGESTED_EVENT_KINDS.includes(kind), kind);
  const result = buildSubnetEventSummary(
    Object.keys(categories).map((event_kind) => ({
      event_kind,
      event_count: 1,
    })),
    [],
    7,
  );
  assert.deepEqual(
    Object.fromEntries(
      result.event_kinds.map((row) => [row.event_kind, row.category]),
    ),
    categories,
  );
});

test("buildSubnetEventSummary categorizes subnet leasing + crowdloan kinds as governance, not other (#6718)", () => {
  const out = buildSubnetEventSummary(
    [
      { event_kind: "SubnetLeaseCreated", event_count: 4 },
      { event_kind: "SubnetLeaseTerminated", event_count: 1 },
      { event_kind: "SubnetLeaseDividendsDistributed", event_count: 6 },
      { event_kind: "Contributed", event_count: 9 },
      { event_kind: "Withdrew", event_count: 2 },
    ],
    [],
    7,
  );
  const byKind = Object.fromEntries(
    out.event_kinds.map((row) => [row.event_kind, row.category]),
  );
  assert.equal(byKind.SubnetLeaseCreated, "governance");
  assert.equal(byKind.SubnetLeaseTerminated, "governance");
  assert.equal(byKind.SubnetLeaseDividendsDistributed, "governance");
  assert.equal(byKind.Contributed, "governance");
  assert.equal(byKind.Withdrew, "governance");
  assert.ok(
    !out.categories.some((row) => row.category === "other"),
    "none of these kinds should fall into the other category",
  );
});

test("buildSubnetEventSummary categorizes child-hotkey delegation kinds as delegation, not other (#6722)", () => {
  const out = buildSubnetEventSummary(
    [
      { event_kind: "SetChildrenScheduled", event_count: 3 },
      { event_kind: "ChildKeyTakeSet", event_count: 1 },
    ],
    [],
    7,
  );
  const byKind = Object.fromEntries(
    out.event_kinds.map((row) => [row.event_kind, row.category]),
  );
  assert.equal(byKind.SetChildrenScheduled, "delegation");
  assert.equal(byKind.ChildKeyTakeSet, "delegation");
  assert.ok(
    !out.categories.some((row) => row.category === "other"),
    "neither kind should fall into the other category",
  );
});

test("buildSubnetEventSummary categorizes the newly-added kinds instead of dumping them in other (2026-07-14/15 audit fix)", () => {
  const out = buildSubnetEventSummary(
    [
      { event_kind: "TimelockedWeightsCommitted", event_count: 5 },
      { event_kind: "AutoStakeAdded", event_count: 3 },
      { event_kind: "Deposit", event_count: 2 },
    ],
    [],
    7,
  );
  const byKind = Object.fromEntries(
    out.event_kinds.map((row) => [row.event_kind, row.category]),
  );
  assert.equal(byKind.TimelockedWeightsCommitted, "consensus");
  assert.equal(byKind.AutoStakeAdded, "stake");
  assert.equal(byKind.Deposit, "transfer");
  assert.ok(
    !out.categories.some((row) => row.category === "other"),
    "none of these kinds should fall into the other category",
  );
});

test("formatAccountEvent maps a store row to an API event (ISO time)", () => {
  const out = formatAccountEvent({
    block_number: 1000,
    event_index: 3,
    event_kind: "StakeAdded",
    hotkey: "5Hk",
    coldkey: "5Co",
    netuid: 1,
    uid: null,
    amount_tao: 12.5,
    alpha_amount: 9.25,
    observed_at: 1750000000000,
    extrinsic_index: 2,
  })!;
  assert.equal(out.event_kind, "StakeAdded");
  assert.equal(out.amount_tao, 12.5);
  assert.equal(out.alpha_amount, 9.25);
  assert.equal(out.observed_at, new Date(1750000000000).toISOString());
  assert.equal(out.extrinsic_index, 2);
});

test("only native transfers expose sender and recipient aliases", () => {
  const keys = { hotkey: "5A", coldkey: "5B" };
  const sent = formatAccountEvent({ ...keys, event_kind: "Transfer" })!;
  assert.equal(sent.from, "5A");
  assert.equal(sent.to, "5B");
  assert.equal(sent.hotkey, sent.from);
  assert.equal(sent.coldkey, sent.to);
  const sparse = formatAccountEvent({ event_kind: "Transfer" })!;
  assert.equal(sparse.from, null);
  assert.equal(sparse.to, null);
  for (const event_kind of ["StakeTransferred", "GammaTransferred"]) {
    const other = formatAccountEvent({ ...keys, event_kind })!;
    assert.equal("from" in other, false);
    assert.equal("to" in other, false);
  }
});

test("formatAccountEvent is null-safe on junk + sparse rows", () => {
  assert.equal(formatAccountEvent(null), null);
  assert.equal(formatAccountEvent("x" as unknown as null), null);
  const out = formatAccountEvent({ block_number: 1 })!;
  assert.equal(out.hotkey, null);
  assert.equal(out.observed_at, null);
});

test("formatAccountEvent coerces string-typed observed_at cells to ISO timestamps", () => {
  const out = formatAccountEvent({
    block_number: 1,
    event_kind: "Transfer",
    observed_at: "1750000000000",
  })!;
  assert.equal(out.observed_at, new Date(1750000000000).toISOString());
});

test("formatAccountEvent preserves null observed_at as null (not epoch 1970)", () => {
  const out = formatAccountEvent({
    block_number: 1,
    event_kind: "Transfer",
    observed_at: null,
  })!;
  assert.equal(out.observed_at, null);
});

test("formatAccountEvent drops invalid observed_at strings to null", () => {
  const out = formatAccountEvent({
    block_number: 1,
    event_kind: "Transfer",
    observed_at: "not-a-timestamp",
  })!;
  assert.equal(out.observed_at, null);
});

test("formatAccountEvent drops zero/blank observed_at to null (not epoch 1970)", () => {
  for (const observed_at of [0, "0", "", "   "]) {
    const out = formatAccountEvent({
      block_number: 1,
      event_kind: "Transfer",
      observed_at,
    })!;
    assert.equal(
      out.observed_at,
      null,
      `observed_at=${JSON.stringify(observed_at)} must not become epoch 1970`,
    );
  }
});

test("formatAccountEvent drops out-of-range observed_at to null", () => {
  for (const observed_at of ["8640000000000001", 8640000000000001]) {
    const out = formatAccountEvent({
      block_number: 1,
      event_kind: "Transfer",
      observed_at,
    })!;
    assert.equal(
      out.observed_at,
      null,
      `observed_at=${JSON.stringify(observed_at)} must not leak an invalid ISO string`,
    );
  }
});

test("buildAccountTransfers coerces string-typed observed_at cells to ISO timestamps", () => {
  const out = buildAccountTransfers(
    [
      {
        hotkey: "5A",
        coldkey: "5B",
        amount_tao: 1,
        observed_at: "1750000000000",
      },
    ],
    "5A",
  );
  assert.equal(
    out.transfers[0].observed_at,
    new Date(1750000000000).toISOString(),
  );
});

test("formatAccountActivity coerces string-typed last_tx_at to ISO timestamps", () => {
  const out = formatAccountActivity({ last_tx_at: "1750000000000" }, []);
  assert.equal(out.last_tx_at, new Date(1750000000000).toISOString());
  assert.equal(out.modules_called_capped, false);
});

// #8822: modules_called covers only the newest ACCOUNT_ACTIVITY_MODULES_WINDOW;
// the flag is true exactly when all-time tx_count exceeds that window (`>`, not
// `>=` — an account with EXACTLY WINDOW extrinsics is complete).
test("formatAccountActivity modules_called_capped is false at tx_count 0 and at the window boundary", () => {
  assert.equal(
    formatAccountActivity({ tx_count: 0 }, []).modules_called_capped,
    false,
  );
  assert.equal(
    formatAccountActivity({ tx_count: ACCOUNT_ACTIVITY_MODULES_WINDOW }, [])
      .modules_called_capped,
    false,
  );
  assert.equal(
    formatAccountActivity({ tx_count: ACCOUNT_ACTIVITY_MODULES_WINDOW + 1 }, [])
      .modules_called_capped,
    true,
  );
});

test("buildAccountSummary coerces string-typed first/last seen timestamps", () => {
  const out = buildAccountSummary("5Hk", {
    agg: { fo: "1750000000000", lo: "1750009000000" },
  });
  assert.equal(out.first_seen_at, new Date(1750000000000).toISOString());
  assert.equal(out.last_seen_at, new Date(1750009000000).toISOString());
});

test("formatAccountEvent coerces string-typed netuid and uid cells to Numbers", () => {
  // the store can return an INTEGER column as a numeric string ("7" not 7); the bare
  // `?? null` pass-through this replaced would have leaked strings into the API
  // payload. Mirrors the coercion in blocks.ts (#2435) and extrinsics.ts
  // (#2439) — and the block_number / event_index / extrinsic_index coercion
  // already applied in this same function.
  const out = formatAccountEvent({ netuid: "7", uid: "42", block_number: 1 })!;
  assert.equal(out.netuid, 7);
  assert.equal(typeof out.netuid, "number");
  assert.equal(out.uid, 42);
  assert.equal(typeof out.uid, "number");
});

test("formatAccountEvent rejects non-integer or negative netuid/uid cells to null", () => {
  // Guard the toBlockNumber helper for these fields: netuids are never negative
  // on-chain, and a uid above Number.MAX_SAFE_INTEGER would lose precision.
  assert.equal(formatAccountEvent({ netuid: -1 })!.netuid, null);
  assert.equal(formatAccountEvent({ uid: 1.5 })!.uid, null);
  assert.equal(formatAccountEvent({ netuid: "abc" })!.netuid, null);
});

test("formatAccountEvent rejects blank integer cells that coerce to 0 (not block 0 / subnet 0 / uid 0)", () => {
  // Mirrors the blank-cell guard in blocks.ts (#2879): Number("") and
  // Number("   ") are 0, which would fabricate genesis height / subnet / uid 0.
  for (const blank of ["", "   "]) {
    const out = formatAccountEvent({
      block_number: blank,
      event_index: blank,
      netuid: blank,
      uid: blank,
      extrinsic_index: blank,
    })!;
    assert.equal(
      out.block_number,
      null,
      `block_number for ${JSON.stringify(blank)}`,
    );
    assert.equal(
      out.event_index,
      null,
      `event_index for ${JSON.stringify(blank)}`,
    );
    assert.equal(out.netuid, null, `netuid for ${JSON.stringify(blank)}`);
    assert.equal(out.uid, null, `uid for ${JSON.stringify(blank)}`);
    assert.equal(
      out.extrinsic_index,
      null,
      `extrinsic_index for ${JSON.stringify(blank)}`,
    );
  }
});

test("formatAccountEvent coerces string-typed amount_tao and alpha_amount cells to Numbers", () => {
  // D1 can return a REAL column as a numeric string; the bare `?? null`
  // pass-through this replaced would have leaked strings into the JSON payload.
  // Mirrors the coercion in blocks.ts (#2435), extrinsics.ts (#2439), and
  // metagraph-neurons.ts (#2503). Rounded to rao precision (9 dp) so the
  // IEEE-754 float noise from SUM() never carries into the payload.
  const out = formatAccountEvent({
    block_number: 1,
    amount_tao: "1.5",
    alpha_amount: "2.25",
  })!;
  assert.equal(out.amount_tao, 1.5);
  assert.equal(typeof out.amount_tao, "number");
  assert.equal(out.alpha_amount, 2.25);
  assert.equal(typeof out.alpha_amount, "number");
});

test("formatAccountEvent coerces null amount_tao and alpha_amount to null (not 0)", () => {
  // amount_tao / alpha_amount are nullable REAL columns. Null must surface
  // as null, never coerced to 0 by the bare `?? null` fallback this replaced.
  const out = formatAccountEvent({ block_number: 1 })!;
  assert.equal(out.amount_tao, null);
  assert.equal(out.alpha_amount, null);
});

test("formatAccountEvent rejects blank amount_tao/alpha_amount cells that coerce to 0", () => {
  // Mirrors the blank-cell guard in extrinsics.ts (#3030): Number("") is 0.
  for (const blank of ["", "   "]) {
    const out = formatAccountEvent({
      block_number: 1,
      amount_tao: blank,
      alpha_amount: blank,
    })!;
    assert.equal(
      out.amount_tao,
      null,
      `amount_tao for ${JSON.stringify(blank)}`,
    );
    assert.equal(
      out.alpha_amount,
      null,
      `alpha_amount for ${JSON.stringify(blank)}`,
    );
  }
  // A literal zero amount is still valid — only blank strings are rejected.
  const zero = formatAccountEvent({
    block_number: 1,
    amount_tao: 0,
    alpha_amount: "0",
  })!;
  assert.equal(zero.amount_tao, 0);
  assert.equal(zero.alpha_amount, 0);
});

test("formatAccountEvent rounds amount_tao and alpha_amount to rao precision", () => {
  // The rao is the smallest TAO unit (1e-9). A SUM() over many REAL rows
  // accumulates IEEE-754 noise below the rao floor; toTaoOrNull rounds to
  // 9 dp so the payload never carries a long floating-point tail.
  const out = formatAccountEvent({
    block_number: 1,
    amount_tao: 1.1234567899,
    alpha_amount: 2.9876543211,
  })!;
  assert.equal(out.amount_tao, 1.12345679);
  assert.equal(out.alpha_amount, 2.987654321);
});

test("formatRegistration coerces flags + is null-safe (#1347)", () => {
  const r = formatRegistration({
    netuid: 7,
    uid: 3,
    stake_tao: 100,
    validator_permit: 1,
    active: 0,
  })!;
  assert.equal(r.netuid, 7);
  assert.equal(r.validator_permit, true);
  assert.equal(r.active, false);
  assert.equal(formatRegistration(null), null);
});

test("formatRegistration coerces D1 numeric-string cells to schema types", () => {
  const out = formatRegistration({
    netuid: "7",
    uid: "3",
    stake_tao: "100.5",
    validator_permit: 1,
    active: 1,
  })!;
  assert.equal(typeof out.netuid, "number");
  assert.equal(typeof out.uid, "number");
  assert.equal(typeof out.stake_tao, "number");
  assert.equal(out.netuid, 7);
  assert.equal(out.uid, 3);
  assert.equal(out.stake_tao, 100.5);
});

test("formatRegistration coerces D1 string flag cells to booleans", () => {
  const out = formatRegistration({
    netuid: 1,
    uid: 0,
    stake_tao: null,
    validator_permit: "0",
    active: "1",
  })!;
  assert.equal(out.validator_permit, false);
  assert.equal(out.active, true);
});

test("formatRegistration drops invalid netuid and uid cells instead of leaking strings", () => {
  const out = formatRegistration({
    netuid: "not-a-netuid",
    uid: "-1",
    stake_tao: "not-a-number",
    validator_permit: 0,
    active: 0,
  })!;
  assert.equal(out.netuid, null);
  assert.equal(out.uid, null);
  assert.equal(out.stake_tao, null);
});

test("buildAccountSummary and buildAccountSubnets keep coerced registration types", () => {
  const row = {
    netuid: "14",
    uid: "2",
    stake_tao: "12.25",
    validator_permit: 1,
    active: 1,
  };
  const summary = buildAccountSummary("5Hk", { registrations: [row] });
  const subnets = buildAccountSubnets([row], "5Hk");
  for (const reg of [summary.registrations[0], subnets.subnets[0]]) {
    assert.equal(typeof reg.netuid, "number");
    assert.equal(typeof reg.uid, "number");
    assert.equal(typeof reg.stake_tao, "number");
    assert.equal(reg.netuid, 14);
    assert.equal(reg.uid, 2);
    assert.equal(reg.stake_tao, 12.25);
  }
});

test("buildAccountSummary joins aggregates + registrations (#1347)", () => {
  const out = buildAccountSummary("5Hk", {
    agg: { c: 5, sc: 2, fb: 1, lb: 9, fo: 1750000000000, lo: 1750009000000 },
    kinds: [{ kind: "StakeAdded", count: 5 }, { kind: null }],
    registrations: [
      { netuid: 7, uid: 1, stake_tao: 10, validator_permit: 1, active: 1 },
    ],
    recent: [
      { block_number: 9, event_kind: "StakeAdded", observed_at: 1750009000000 },
    ],
  });
  assert.equal(out.ss58, "5Hk");
  assert.equal(out.event_count, 5);
  assert.equal(out.subnet_count, 2);
  assert.equal(out.first_seen_at, new Date(1750000000000).toISOString());
  assert.equal(out.event_kinds.length, 1); // the {kind:null} row is dropped
  assert.equal(out.registrations[0].validator_permit, true);
  assert.equal(out.recent_events[0].event_kind, "StakeAdded");
});

test("buildAccountSummary is schema-stable with no data", () => {
  const out = buildAccountSummary("5Hk");
  assert.equal(out.event_count, 0);
  assert.equal(out.subnet_count, 0);
  assert.deepEqual(out.registrations, []);
  assert.deepEqual(out.event_kinds, []);
  assert.equal(out.first_seen_at, null);
  // Activity sub-object (#1847) is always present + schema-stable.
  assert.equal(out.activity.tx_count, 0);
  assert.equal(out.activity.last_tx_block, null);
  assert.equal(out.activity.last_tx_at, null);
  assert.equal(out.activity.total_fee_tao, null);
  assert.deepEqual(out.activity.modules_called, []);
  assert.equal(out.activity.modules_called_capped, false);
});

test("buildAccountSummary threads the signing activity sub-object (#1847)", () => {
  const out = buildAccountSummary("5Hk", {
    activity: {
      tx_count: 4,
      last_tx_block: 200,
      last_tx_at: 1750009000000,
      total_fee_tao: 0.02,
    },
    modules: [
      { call_module: "SubtensorModule", count: 3 },
      { call_module: null, count: 1 },
    ],
  });
  assert.equal(out.activity.tx_count, 4);
  assert.equal(out.activity.last_tx_block, 200);
  assert.equal(out.activity.last_tx_at, new Date(1750009000000).toISOString());
  assert.equal(out.activity.total_fee_tao, 0.02);
  // the {call_module:null} row is dropped
  assert.equal(out.activity.modules_called.length, 1);
  assert.equal(out.activity.modules_called[0].call_module, "SubtensorModule");
  assert.equal(out.activity.modules_called_capped, false);
});

test("buildAccountSummary rounds activity.total_fee_tao to rao precision (#2351)", () => {
  // A D1 SUM(fee_tao) over many REAL cells accumulates float noise; the activity
  // shaper must round it to 9 dp (rao) like toTao does for /chain/signers +
  // /chain/fees, instead of leaking the long fractional tail.
  const noisy = 0.1 + 0.2; // 0.30000000000000004
  const out = buildAccountSummary("5Hk", {
    activity: { tx_count: 2, total_fee_tao: noisy },
  });
  assert.equal(out.activity.total_fee_tao, 0.3);

  // A sub-rao tail is rounded away, not preserved verbatim.
  const out2 = buildAccountSummary("5Hk", {
    activity: { tx_count: 1, total_fee_tao: 0.0123456789012 },
  });
  assert.equal(out2.activity.total_fee_tao, 0.012345679);

  // Absent aggregate stays null (cold store), never coerced to 0.
  const cold = buildAccountSummary("5Hk", {
    activity: { tx_count: 0, total_fee_tao: null },
  });
  assert.equal(cold.activity.total_fee_tao, null);

  // A non-finite aggregate (e.g. a non-numeric cell) is nulled, not NaN.
  const bad = buildAccountSummary("5Hk", {
    activity: { tx_count: 1, total_fee_tao: "not-a-number" },
  });
  assert.equal(bad.activity.total_fee_tao, null);
});

test("account builders null invalid block heights and indices", () => {
  const event = formatAccountEvent({
    block_number: -1,
    event_index: -2,
    extrinsic_index: -3,
    event_kind: "StakeAdded",
    observed_at: 1,
  })!;
  assert.equal(event.block_number, null);
  assert.equal(event.event_index, null);
  assert.equal(event.extrinsic_index, null);

  const summary = buildAccountSummary("5Hk", {
    agg: { fb: -5, lb: "nope" },
    activity: { last_tx_block: -99 },
  });
  assert.equal(summary.first_block, null);
  assert.equal(summary.last_block, null);
  assert.equal(summary.activity.last_tx_block, null);

  const day = formatAccountDay({
    day: "2026-01-01",
    first_block: -1,
    last_block: 100,
  })!;
  assert.equal(day.first_block, null);
  assert.equal(day.last_block, 100);

  const transfers = buildAccountTransfers(
    [
      {
        block_number: -5,
        event_index: -1,
        hotkey: "5A",
        coldkey: "5B",
        amount_tao: 1,
        observed_at: null,
      },
      {
        block_number: Infinity,
        event_index: NaN,
        hotkey: "5A",
        coldkey: "5B",
        amount_tao: 2,
        observed_at: null,
      },
      {
        block_number: 10,
        event_index: 2,
        hotkey: "5A",
        coldkey: "5B",
        amount_tao: 3,
        observed_at: null,
      },
    ],
    "5A",
  );
  assert.equal(transfers.transfers[0].block_number, null);
  assert.equal(transfers.transfers[0].event_index, null);
  assert.equal(transfers.transfers[1].block_number, null);
  assert.equal(transfers.transfers[1].event_index, null);
  assert.equal(transfers.transfers[2].block_number, 10);
  assert.equal(transfers.transfers[2].event_index, 2);
  assert.equal(transfers.transfers[2].amount_tao, 3);
  assert.equal(transfers.transfers[2].direction, "sent");

  // Null block_number and event_index are preserved as null in the output.
  const nullTransfers = buildAccountTransfers(
    [{ block_number: null, event_index: null, hotkey: "5A", coldkey: "5B" }],
    "5A",
  );
  assert.equal(nullTransfers.transfers[0].block_number, null);
  assert.equal(nullTransfers.transfers[0].event_index, null);

  // Fractional values are non-integer and therefore treated as malformed (null).
  const fracTransfers = buildAccountTransfers(
    [{ block_number: 3.7, event_index: 1.9, hotkey: "5A", coldkey: "5B" }],
    "5A",
  );
  assert.equal(fracTransfers.transfers[0].block_number, null);
  assert.equal(fracTransfers.transfers[0].event_index, null);
});

test("buildAccountTransfers labels a self-transfer by the requested side (#2362)", () => {
  // A self-transfer (from === to === ss58, i.e. hotkey === coldkey === ss58) is
  // returned by BOTH the sent-side and received-side queries. Without the
  // requested direction the hotkey-first per-row derivation always labels it
  // "sent" — so a ?direction=received page would contain a row whose direction
  // contradicts the filter. The requested side must win.
  const selfRow = {
    block_number: 5,
    event_index: 0,
    hotkey: "5SELF",
    coldkey: "5SELF",
    amount_tao: 1,
    observed_at: null,
  };

  // received-side query → labeled "received" (was "sent" before the fix).
  const received = buildAccountTransfers([selfRow], "5SELF", {
    direction: "received",
  });
  assert.equal(received.transfers[0].direction, "received");

  // sent-side query → labeled "sent".
  const sent = buildAccountTransfers([selfRow], "5SELF", { direction: "sent" });
  assert.equal(sent.transfers[0].direction, "sent");

  // No side filter (both/all/omitted) keeps the per-row hotkey-first derivation.
  const both = buildAccountTransfers([selfRow], "5SELF");
  assert.equal(both.transfers[0].direction, "sent");
  // Only the exact strings "sent"/"received" force a label; every other value
  // ("all", "both", junk) falls back to the per-row hotkey-first derivation.
  for (const value of ["all", "both", "BOTH", "", "weird"]) {
    const out = buildAccountTransfers([selfRow], "5SELF", { direction: value });
    assert.equal(out.transfers[0].direction, "sent");
  }
});

test("buildAccountTransfers coerces string-typed amount_tao cells to Numbers", () => {
  const out = buildAccountTransfers(
    [
      {
        block_number: 1,
        event_index: 0,
        hotkey: "5A",
        coldkey: "5B",
        amount_tao: "4.2",
        observed_at: null,
      },
    ],
    "5A",
  );
  assert.equal(typeof out.transfers[0].amount_tao, "number");
  assert.equal(out.transfers[0].amount_tao, 4.2);
});

test("buildAccountTransfers preserves null amount_tao as null (not 0)", () => {
  const out = buildAccountTransfers(
    [{ hotkey: "5A", coldkey: "5B", amount_tao: null }],
    "5A",
  );
  assert.equal(out.transfers[0].amount_tao, null);
});

test("buildAccountTransfers rounds amount_tao to rao precision", () => {
  const out = buildAccountTransfers(
    [
      {
        hotkey: "5A",
        coldkey: "5B",
        amount_tao: "1.0000000004",
        observed_at: null,
      },
    ],
    "5A",
  );
  assert.equal(out.transfers[0].amount_tao, 1);
});

test("buildAccountTransfers drops invalid amount_tao strings", () => {
  const out = buildAccountTransfers(
    [{ hotkey: "5A", coldkey: "5B", amount_tao: "not-a-number" }],
    "5A",
  );
  assert.equal(out.transfers[0].amount_tao, null);
});

test("buildAccountTransfers explicit side never flips a normal row (#2362)", () => {
  // For a non-self transfer the requested side already matches the per-row
  // derivation, so forcing the label is a no-op — the fix only changes the
  // self-transfer edge, never a genuine counterparty row.
  const out = buildAccountTransfers(
    [
      {
        block_number: 9,
        event_index: 1,
        hotkey: "5SENDER",
        coldkey: "5ME",
        amount_tao: 2,
        observed_at: null,
      },
    ],
    "5ME",
    { direction: "received" },
  );
  assert.equal(out.transfers[0].direction, "received");
  assert.equal(out.transfers[0].from, "5SENDER");
  assert.equal(out.transfers[0].to, "5ME");
});

// loadAccountTransfers (the account_events store reader) was deleted
// (2026-07-17, D1 fully eliminated) -- see src/account-events.ts's own
// comment. Coverage for buildAccountTransfers direction-labeling / cursor
// shaping lives in the tests above this block (calling buildAccountTransfers
// directly with hand-built rows).

test("formatRegistration defaults every sparse field to null/false (null-safe)", () => {
  // A registration row with NONE of the optional fields must still produce a
  // fully-shaped object (nulls + coerced false), never undefined — the
  // cold/partial-neurons-row contract the account routes depend on.
  const out = formatRegistration({})!;
  assert.equal(out.netuid, null);
  assert.equal(out.uid, null);
  assert.equal(out.stake_tao, null);
  assert.equal(out.validator_permit, false);
  assert.equal(out.active, false);
});

test("buildAccountSummary defaults a missing event-kind count to 0", () => {
  // A kinds row with a kind but no count must surface count:0, not undefined,
  // so an agent always gets a numeric tally.
  const out = buildAccountSummary("5Hk", {
    kinds: [{ kind: "StakeAdded" }],
  });
  assert.deepEqual(out.event_kinds, [{ kind: "StakeAdded", count: 0 }]);
});

test("buildAccountSummary coerces D1 numeric-string aggregates to integers", () => {
  const out = buildAccountSummary("5Hk", {
    agg: { c: "42", sc: "3", fb: "100", lb: "200" },
    scanned: "42",
    kinds: [{ kind: "Transfer", count: "7" }],
    activity: { tx_count: "9", last_tx_block: "500" },
    modules: [{ call_module: "Balances", count: "4" }],
  });
  assert.equal(out.event_count, 42);
  assert.equal(out.subnet_count, 3);
  assert.equal(out.first_block, 100);
  assert.equal(out.last_block, 200);
  assert.equal(out.event_scan_capped, false);
  assert.deepEqual(out.event_kinds, [{ kind: "Transfer", count: 7 }]);
  assert.equal(out.activity.tx_count, 9);
  assert.equal(out.activity.last_tx_block, 500);
  assert.deepEqual(out.activity.modules_called, [
    { call_module: "Balances", count: 4 },
  ]);
});

test("buildAccountSummary rejects junk D1 count cells to 0/null", () => {
  const out = buildAccountSummary("5Hk", {
    agg: { c: "nope", sc: "-1" },
    kinds: [{ kind: "Transfer", count: "abc" }],
    activity: { tx_count: "x" },
    modules: [{ call_module: "Balances", count: null }],
  });
  assert.equal(out.event_count, 0);
  assert.equal(out.subnet_count, 0);
  assert.deepEqual(out.event_kinds, [{ kind: "Transfer", count: 0 }]);
  assert.equal(out.activity.tx_count, 0);
  assert.equal(out.activity.modules_called[0].count, 0);
});

test("buildAccountSummary coerces a string scanned probe for the cap flag", () => {
  const capped = buildAccountSummary("5Hk", {
    agg: { c: 100 },
    scanned: String(ACCOUNT_EVENT_SUMMARY_SCAN_CAP + 1),
  });
  assert.equal(capped.event_scan_capped, true);
  assert.equal(capped.first_block, null);
});

test("buildAccountSummary treats a junk scanned probe as zero for cap detection", () => {
  // scanned is present but non-numeric → toBlockNumber returns null → ?? 0,
  // so the cap probe does not false-positive from a garbage cell.
  const out = buildAccountSummary("5Hk", {
    agg: { c: "42" },
    scanned: "nope",
  });
  assert.equal(out.event_count, 42);
  assert.equal(out.event_scan_capped, false);
});

test("buildAccountSummary uses coerced event_count when scanned is omitted", () => {
  const out = buildAccountSummary("5Hk", { agg: { c: "12", sc: "2" } });
  assert.equal(out.event_count, 12);
  assert.equal(out.subnet_count, 2);
  assert.equal(out.event_scan_capped, false);
});

test("account rows retain all matching fields on the summary and feed", () => {
  const recent = [
    { event_kind: "Transfer", hotkey: "A", coldkey: "B" },
    { event_kind: "Transfer", hotkey: "B", coldkey: "A" },
    { event_kind: "Transfer", hotkey: "A", coldkey: "A" },
    { event_kind: "StakeAdded", hotkey: "A", coldkey: "B" },
    { event_kind: "StakeAdded", hotkey: "B", coldkey: "A" },
    { event_kind: "StakeAdded", hotkey: "A", coldkey: "A" },
    { event_kind: "Unknown" },
  ];
  for (const events of [
    buildAccountEvents(recent, "A").events,
    buildAccountSummary("A", { recent }).recent_events,
  ]) {
    assert.deepEqual(
      events.map((event) => event.matched_fields),
      [
        ["from"],
        ["to"],
        ["from", "to"],
        ["hotkey"],
        ["coldkey"],
        ["hotkey", "coldkey"],
        [],
      ],
    );
  }
  assert.equal(formatAccountEvent(recent[0])!.matched_fields, undefined);
});

test("buildAccountEvents defaults rows/limit/offset when called bare", () => {
  // No rows array + no options object → an empty, schema-stable feed with
  // null pagination markers (exercises the rows||[] and ?? null defaults).
  const out = buildAccountEvents(undefined, "5Hk");
  assert.equal(out.event_count, 0);
  assert.deepEqual(out.events, []);
  assert.equal(out.limit, null);
  assert.equal(out.offset, null);
});

test("buildAccountEvents + buildAccountSubnets shape their artifacts", () => {
  const ev = buildAccountEvents(
    [{ block_number: 2, event_kind: "WeightsSet", observed_at: 1750000000000 }],
    "5Hk",
    { limit: 100, offset: 0 },
  );
  assert.equal(ev.event_count, 1);
  assert.equal(ev.limit, 100);
  assert.equal(ev.events[0].event_kind, "WeightsSet");

  const sn = buildAccountSubnets(
    [{ netuid: 7, uid: 1, stake_tao: 10, validator_permit: 0, active: 1 }],
    "5Hk",
  );
  assert.equal(sn.subnet_count, 1);
  assert.equal(sn.subnets[0].netuid, 7);
  assert.deepEqual(buildAccountSubnets(null, "5Hk").subnets, []);
});

test("buildAccountSummary nulls all-time first_* when the event scan is capped", async () => {
  // The probe (scanned) found a row past the cap, so the account genuinely has
  // more than CAP events: the aggregate window (agg.c === CAP) is a lower bound and
  // MIN(block)/MIN(observed) are its floor, not the account's true first — null them.
  const capped = buildAccountSummary("5Hk", {
    agg: {
      c: ACCOUNT_EVENT_SUMMARY_SCAN_CAP,
      sc: 3,
      fb: 100,
      lb: 900,
      fo: 1000,
      lo: 9000,
    },
    scanned: ACCOUNT_EVENT_SUMMARY_SCAN_CAP + 1,
  });
  // event_count is exactly the CAP window (not CAP+1); event_scan_capped labels it
  // so a consumer never reads it as an all-time total.
  assert.equal(capped.event_count, ACCOUNT_EVENT_SUMMARY_SCAN_CAP);
  assert.equal(capped.event_scan_capped, true);
  assert.equal(capped.first_block, null);
  assert.equal(capped.first_seen_at, null);
  // last_* stay exact — the newest events include the latest.
  assert.equal(capped.last_block, 900);

  // Boundary: an account with EXACTLY CAP events — the probe found no extra row
  // (scanned === CAP) — is complete, so not capped and first_* are the true first.
  const exactlyCap = buildAccountSummary("5Hk", {
    agg: {
      c: ACCOUNT_EVENT_SUMMARY_SCAN_CAP,
      sc: 3,
      fb: 100,
      lb: 900,
      fo: 1000,
    },
    scanned: ACCOUNT_EVENT_SUMMARY_SCAN_CAP,
  });
  assert.equal(exactlyCap.event_scan_capped, false);
  assert.equal(exactlyCap.first_block, 100);
  assert.ok(exactlyCap.first_seen_at);

  // Well under the cap the aggregate spans the account's full history, so the
  // totals are exact all-time values and first_* are reported.
  const full = buildAccountSummary("5Hk", {
    agg: { c: 10, sc: 2, fb: 100, lb: 900, fo: 1000, lo: 9000 },
    scanned: 10,
  });
  assert.equal(full.event_scan_capped, false);
  assert.equal(full.first_block, 100);
  assert.ok(full.first_seen_at);
});

test("a COMPLETE aggregate is not capped, however large it is", () => {
  // #11468. `scanned > CAP` was only ever a proxy for "the lakehouse probe
  // stopped at CAP + 1", and it stopped holding when the projection began
  // answering above the cap: those totals are running sums folded forward
  // associatively from a 2020 floor, so a 208,423-event account is EXACT rather
  // than truncated.
  //
  // Inferring truncation from size would null `first_block`/`first_seen_at` on
  // precisely the accounts whose whole history is known -- a block explorer
  // reporting "first seen: unknown" for an account it has fully counted.
  const complete = buildAccountSummary("5Hk", {
    agg: { c: 208_423, sc: 42, fb: 100, lb: 900, fo: 1000, lo: 9000 },
    scanned: 208_423,
    complete: true,
  });
  assert.equal(complete.event_scan_capped, false);
  assert.equal(
    complete.event_count,
    208_423,
    "the lifetime total is published, not clamped to the cap",
  );
  assert.equal(complete.subnet_count, 42);
  assert.equal(complete.first_block, 100, "the real first event, not a floor");
  assert.ok(complete.first_seen_at);

  // The SAME numbers without the claim keep the old reading: a caller with no
  // evidence of completeness still gets the conservative answer.
  const unclaimed = buildAccountSummary("5Hk", {
    agg: { c: 208_423, sc: 42, fb: 100, lb: 900, fo: 1000, lo: 9000 },
    scanned: 208_423,
  });
  assert.equal(unclaimed.event_scan_capped, true);
  assert.equal(unclaimed.first_block, null);

  // And `complete: false` is not a way to CLEAR a cap the probe really hit.
  const stillCapped = buildAccountSummary("5Hk", {
    agg: { c: ACCOUNT_EVENT_SUMMARY_SCAN_CAP, sc: 3, fb: 100, fo: 1000 },
    scanned: ACCOUNT_EVENT_SUMMARY_SCAN_CAP + 1,
    complete: false,
  });
  assert.equal(stillCapped.event_scan_capped, true);
  assert.equal(stillCapped.first_block, null);
});

test("buildSubnetEventSummary groups event kinds into coarse categories", () => {
  const out = buildSubnetEventSummary(
    [
      {
        event_kind: "StakeAdded",
        event_count: "3",
        hotkey_count: "2",
        coldkey_count: "1",
        amount_tao: 1.1 + 2.2,
        alpha_amount: "0.4",
        first_block: "100",
        last_block: "120",
        first_observed_at: 1_750_000_000_000,
        last_observed_at: 1_750_000_010_000,
      },
      {
        event_kind: "WeightsSet",
        event_count: 2,
        hotkey_count: 1,
        coldkey_count: 0,
        amount_tao: null,
        alpha_amount: null,
        first_block: 90,
        last_block: 119,
        first_observed_at: 1_749_999_000_000,
        last_observed_at: 1_750_000_005_000,
      },
      { event_kind: "", event_count: 99 },
    ],
    [
      {
        block_number: 120,
        event_index: 2,
        event_kind: "StakeAdded",
        netuid: 7,
        observed_at: 1_750_000_010_000,
      },
    ],
    7,
    { window: "7d", limit: 5 },
  );
  assert.equal(out.total_events, 5);
  assert.equal(out.kind_count, 2);
  assert.equal(out.category_count, 2);
  assert.equal(out.event_kinds[0].event_kind, "StakeAdded");
  assert.equal(out.event_kinds[0].amount_tao, 3.3);
  assert.equal(out.categories[0].category, "stake");
  assert.equal(out.categories[0].event_count, 3);
  assert.equal(out.recent_event_count, 1);
  assert.equal(out.observed_at, "2025-06-15T15:06:50.000Z");
});

test("buildSubnetEventSummary merges same-category bounds and tie-sorts deterministically", () => {
  const out = buildSubnetEventSummary(
    [
      {
        event_kind: "StakeAdded",
        event_count: 2,
        amount_tao: 1,
        alpha_amount: 0.1,
        first_block: 200,
        last_block: 210,
        first_observed_at: 1_750_000_200_000,
        last_observed_at: 1_750_000_210_000,
      },
      {
        event_kind: "StakeRemoved",
        event_count: 2,
        amount_tao: 2,
        alpha_amount: 0.2,
        first_block: null,
        last_block: null,
        first_observed_at: null,
        last_observed_at: null,
      },
      {
        event_kind: "StakeMoved",
        event_count: 2,
        amount_tao: 3,
        alpha_amount: 0.3,
        first_block: 150,
        last_block: 250,
        first_observed_at: 1_750_000_150_000,
        last_observed_at: 1_750_000_260_000,
      },
      {
        event_kind: "WeightsSet",
        event_count: 2,
        first_block: 180,
        last_block: 181,
      },
      {
        event_kind: "AxonServed",
        event_count: 2,
        first_block: 190,
        last_block: 191,
      },
    ],
    [{ block_number: 250, event_index: 0, event_kind: "StakeMoved" }],
    7,
    { window: "30d", limit: 1 },
  );
  assert.deepEqual(
    out.event_kinds.map((row) => row.event_kind),
    ["WeightsSet", "AxonServed", "StakeAdded", "StakeMoved", "StakeRemoved"],
  );
  assert.deepEqual(
    out.categories.map((row) => row.category),
    ["stake", "consensus", "serving"],
  );
  assert.deepEqual(
    {
      event_count: out.categories[0].event_count,
      amount_tao: out.categories[0].amount_tao,
      alpha_amount: out.categories[0].alpha_amount,
      first_block: out.categories[0].first_block,
      last_block: out.categories[0].last_block,
      first_observed_at: out.categories[0].first_observed_at,
      last_observed_at: out.categories[0].last_observed_at,
    },
    {
      event_count: 6,
      amount_tao: 6,
      alpha_amount: 0.6,
      first_block: 150,
      last_block: 250,
      first_observed_at: "2025-06-15T15:09:10.000Z",
      last_observed_at: "2025-06-15T15:11:00.000Z",
    },
  );
});

test("buildSubnetEventSummary is schema-stable for malformed cold inputs", () => {
  const out = buildSubnetEventSummary(null, null, 7);
  assert.equal(out.window, null);
  assert.equal(out.observed_at, null);
  assert.equal(out.total_events, 0);
  assert.equal(out.limit, null);
  assert.deepEqual(out.categories, []);
  assert.deepEqual(out.event_kinds, []);
  assert.deepEqual(out.recent_events, []);
});

test("buildSubnetEventSummary keeps unknown future kinds in the other category", () => {
  const out = buildSubnetEventSummary(
    [{ event_kind: "FutureRuntimeEvent", event_count: 1 }],
    [],
    7,
  );
  assert.equal(out.event_kinds[0].event_kind, "FutureRuntimeEvent");
  assert.equal(out.event_kinds[0].category, "other");
  assert.equal(out.categories[0].category, "other");
});

test("loadAccountHistory is schema-stable when no tier can answer", async () => {
  // With no bound lakehouse the cold tier declines (r2SqlQuery returns null on
  // an unconfigured env), so this still yields the schema-stable empty shape --
  // the property MCP and GraphQL depend on for their non-null contracts.
  const out = await loadAccountHistory(null, "5Hk", {
    limit: 25,
    offset: 0,
  });
  assert.equal(out.schema_version, 1);
  assert.equal(out.ss58, "5Hk");
  assert.equal(out.day_count, 0);
  assert.deepEqual(out.days, []);
  assert.equal(out.limit, 25);
  assert.equal(out.offset, 0);
});

// #9537: EVENTS_CSV_COLUMNS is the ONLY declaration of the CSV projection for
// all three event feeds (account, subnet, block), and it is written by hand
// beside a row shape that grows independently. price_at_tx/price_basis were
// added to formatAccountEvent and never to the list, so every ?format=csv
// export silently dropped two fields the JSON contract kept publishing.
//
// Deriving the expectation from formatAccountEvent's own output, rather than
// restating the column names, is the point: a restated list would have to be
// updated by the same hand that forgot the first time.
test("the events CSV projection covers every field the SERVED row emits", () => {
  // The served row is the formatter's output PLUS the fiat overlay (#8602):
  // withUsdAtTx is what the handler applies before csvResponse sees it, so
  // comparing against formatAccountEvent alone would have declared usd_at_tx
  // and usd_basis "columns with no source field" -- and comparing the other
  // direction would have let a real dropped field through. The invariant is
  // about what is SERVED, so the fixture has to be the served shape.
  const formatted = formatAccountEvent({
    block_number: 8454388,
    event_index: 3,
    event_kind: "StakeAdded",
    hotkey: "5Hot",
    coldkey: "5Cold",
    netuid: 7,
    uid: 3,
    amount_tao: 12.5,
    alpha_amount: 440,
    observed_at: 1_751_500_800_000,
    extrinsic_index: 2,
  });
  assert.ok(formatted);
  const row = withUsdAtTx(
    [formatted as unknown as Record<string, unknown>],
    new Map([
      [Date.parse(String(formatted.observed_at)), { usd_per_tao: 200 }],
    ]),
  )[0];
  const emitted = Object.keys(row);
  const missing = emitted.filter((key) => !EVENTS_CSV_COLUMNS.includes(key));
  assert.deepEqual(
    missing,
    [],
    `formatAccountEvent emits field(s) the CSV export drops: ${missing.join(", ")}`,
  );
  // And nothing in the list that the row never emits -- a stale column would
  // write a blank cell forever and read as "always null" to a consumer.
  const orphaned = EVENTS_CSV_COLUMNS.filter((key) => !emitted.includes(key));
  assert.deepEqual(
    orphaned,
    [],
    `CSV columns with no source field: ${orphaned.join(", ")}`,
  );
  // The derived pair specifically, since they are what regressed.
  assert.equal(row.price_at_tx, 0.028409091);
  assert.equal(row.price_basis, "trade_exact");
  // And the fiat pair, which must ride the same projection.
  assert.equal(row.usd_at_tx, 0.028409091 * 200);
  assert.equal(row.usd_basis, "index_at_or_before");
});

// Every kind the poller writes is filed on purpose. Before this, 52 ingested
// kinds (gamma, limit orders, proxies, multisigs, locks, the coldkey-swap
// lifecycle, identities, services, fees) had no entry and every subnet's
// event summary counted them as "other".
test("every ingested kind has a category, and only the oracle feed is other", () => {
  const unfiled = INGESTED_EVENT_KINDS.filter(
    (kind) => !Object.hasOwn(EVENT_KIND_CATEGORIES, kind),
  );
  assert.deepEqual(unfiled, []);
  const other = Object.entries(EVENT_KIND_CATEGORIES)
    .filter(([, category]) => category === "other")
    .map(([kind]) => kind);
  assert.deepEqual(other, ["TaoUsdPriceFed"]);
  // Every entry still names a kind the poller writes, so the map holds no
  // kind that was dropped from ingestion.
  const stale = Object.keys(EVENT_KIND_CATEGORIES).filter(
    (kind) => !INGESTED_EVENT_KINDS.includes(kind),
  );
  assert.deepEqual(stale, []);
});

// The explorer groups events client-side with its own copy of the map
// (apps/ui/src/lib/metagraphed/event-kinds.ts). Read both ways: every backend
// entry in the UI with the same category, and nothing in the UI the backend
// does not file.
test("the UI's event-kind categories equal the backend's", () => {
  const ui = readFileSync(
    new URL("../apps/ui/src/lib/metagraphed/event-kinds.ts", import.meta.url),
    "utf8",
  );
  const block = /export const EVENT_KIND_CATEGORIES[^{]*\{([\s\S]*?)\n\};/.exec(
    ui,
  );
  assert.ok(block, "the UI map was not found");
  const entries = [...block[1].matchAll(/^ {2}(\w+): "(\w+)",$/gm)].map((m) => [
    m[1],
    m[2],
  ]);
  assert.deepEqual(Object.fromEntries(entries), { ...EVENT_KIND_CATEGORIES });
  assert.equal(entries.length, Object.keys(EVENT_KIND_CATEGORIES).length);
});
