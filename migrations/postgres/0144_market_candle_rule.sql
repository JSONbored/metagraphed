-- Candles counted stake that only changed hotkey or coldkey inside one subnet
-- as a sale and a buy (#14425). Bins built from now on leave it out, and the
-- bins already held are built again, newest first. rule_from is where that
-- has reached: every bin from it to until_time follows the rule, and every
-- held bin before it does not yet. NULL is none of them.
SET LOCAL lock_timeout = '10s';
ALTER TABLE market.coverage
    ADD COLUMN rule_from timestamptz,
    ADD CONSTRAINT coverage_rule_from_check
        CHECK (rule_from IS NULL OR (from_time <= rule_from AND rule_from <= until_time));
