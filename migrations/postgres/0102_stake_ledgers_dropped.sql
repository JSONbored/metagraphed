-- The retired stake ledgers (migration 0014, widened by 0045), dropped with
-- their rows (owner approval, 2026-12-02): app.hotkey_alpha,
-- app.nominator_positions and app.validator_nominator_counts with their pass
-- ledgers and app.nominator_scan_receipts. Their sync lanes retired (#13474,
-- MET-7467) and their readers answer from the chain-derived state tables
-- (state.stake_shares, state.hotkey_alpha_epochs); no code, view, function
-- or trigger outside these tables' own names them, and no native source
-- declares them.
-- The four app._migration_* staging tables 0014 created for the one-time copy
-- out of D1 are dropped with them: nothing has read or written them since.
--
-- Unlike 0094 this drops stored rows, so no emptiness is checked: the rows
-- are a retired copy the state tables supersede. Each table's own triggers
-- (0041's export revision owners) go with it, and the three export families'
-- revision rows are removed so the ledger names no family that has no table;
-- ops.export_revisions follows by its own trigger (0086). Idempotent: a table
-- already gone is skipped. A dependent object this file does not know about
-- refuses the whole file, since nothing here cascades.
SET LOCAL lock_timeout = '10s';

DROP TABLE IF EXISTS app.hotkey_alpha;
DROP TABLE IF EXISTS app.hotkey_alpha_passes;
DROP TABLE IF EXISTS app.nominator_positions;
DROP TABLE IF EXISTS app.nominator_positions_passes;
DROP TABLE IF EXISTS app.nominator_scan_receipts;
DROP TABLE IF EXISTS app.validator_nominator_counts;
DROP TABLE IF EXISTS app.validator_nominator_counts_passes;
DROP TABLE IF EXISTS app._migration_capture_governance;
DROP TABLE IF EXISTS app._migration_capture_governance_phase;
DROP TABLE IF EXISTS app._migration_user_state;
DROP TABLE IF EXISTS app._migration_user_state_phase;

DO $$
BEGIN
  IF to_regclass('app.native_export_revisions') IS NOT NULL THEN
    DELETE FROM app.native_export_revisions
    WHERE family IN ('hotkey_alpha', 'nominator_positions', 'validator_nominator_counts');
  END IF;
END $$;
