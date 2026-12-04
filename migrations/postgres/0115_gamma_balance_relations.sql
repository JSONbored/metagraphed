-- Spec 498's coldkey Gamma ledger in the relations feed: the three events
-- that move gamma into or out of SubtensorModule.GammaBalances.
--
-- GammaDeposited moves a coldkey's balance into its deposit at a hotkey,
-- GammaWithdrawn moves it back, and GammaTransferred sends it from one
-- coldkey to another (each side's hotkey optional: none is the coldkey's
-- balance). Field names from opentensor/subtensor at spec 498 (pallets/
-- subtensor src/macros/events.rs), as the runtime's metadata states them.
--
-- 0095 derives a kind it knows as its events arrive, and its fill derived
-- only the kinds it knew, so this file derives the events of these three
-- held before it once: every one since spec 498 went live at block
-- 9,638,795, bounded by their kinds' index. What is already derived stays as
-- it is.
SET LOCAL lock_timeout = '10s';

INSERT INTO state.relation_event_kinds
  (pallet, name, family, account_arg, counterparty_arg, netuid_arg, item_arg, amount_arg) VALUES
  ('SubtensorModule', 'GammaDeposited', 'gamma', 'coldkey', 'hotkey', 'netuid', NULL, 'amount'),
  ('SubtensorModule', 'GammaWithdrawn', 'gamma', 'coldkey', 'hotkey', 'netuid', NULL, 'amount'),
  ('SubtensorModule', 'GammaTransferred', 'gamma', 'origin_coldkey', 'destination_coldkey', 'netuid', NULL,
    'amount')
ON CONFLICT DO NOTHING;

INSERT INTO state.relation_events
SELECT r.* FROM chain.events e
JOIN chain.event_kinds k ON k.kind = e.kind
JOIN state.relation_event_kinds m ON m.pallet = k.pallet AND m.name = k.name
CROSS JOIN LATERAL state.relation_row(e.network_id, e.block_number, e.event_index, e.extrinsic_index,
  e.kind, e.args, m) r
WHERE e.kind = ANY (ARRAY(SELECT k2.kind FROM chain.event_kinds k2
  WHERE k2.pallet = 'SubtensorModule' AND k2.name IN ('GammaDeposited', 'GammaWithdrawn', 'GammaTransferred')))
ORDER BY 1, 2, 3
ON CONFLICT DO NOTHING;
