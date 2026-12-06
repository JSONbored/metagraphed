-- Spec 499's hotkey release in the relations feed: SubtensorModule.
-- HotkeyDisassociated { coldkey, hotkey }, emitted when a coldkey releases a
-- hotkey it owns through disassociate_hotkey (call 178), refused while
-- anything still refers to the hotkey. Field names from opentensor/subtensor
-- at spec 499 (pallets/subtensor src/macros/events.rs).
--
-- A key_swap relation like HotkeySwapped: the coldkey is the account and the
-- hotkey its counterparty, so the release reaches both accounts' relations.
--
-- 0095 derives a kind it knows as its events arrive, so this file derives
-- the events of this kind held before it once, bounded by the kind's index.
-- Spec 499 is not live on mainnet as this is written, so on a database that
-- has not seen the kind that is no rows; what is already derived stays as it
-- is.
SET LOCAL lock_timeout = '10s';

INSERT INTO state.relation_event_kinds
  (pallet, name, family, account_arg, counterparty_arg, netuid_arg, item_arg, amount_arg) VALUES
  ('SubtensorModule', 'HotkeyDisassociated', 'key_swap', 'coldkey', 'hotkey', NULL, NULL, NULL)
ON CONFLICT DO NOTHING;

INSERT INTO state.relation_events
SELECT r.* FROM chain.events e
JOIN chain.event_kinds k ON k.kind = e.kind
JOIN state.relation_event_kinds m ON m.pallet = k.pallet AND m.name = k.name
CROSS JOIN LATERAL state.relation_row(e.network_id, e.block_number, e.event_index, e.extrinsic_index,
  e.kind, e.args, m) r
WHERE e.kind = ANY (ARRAY(SELECT k2.kind FROM chain.event_kinds k2
  WHERE k2.pallet = 'SubtensorModule' AND k2.name = 'HotkeyDisassociated'))
ORDER BY 1, 2, 3
ON CONFLICT DO NOTHING;
