-- Earlier System.Account records had two independent locks. Keep both
-- unsigned values without reinterpreting either as the later frozen field.
-- Leave existing rows in place and enforce the layout on future writes.
ALTER TABLE state.balance_days
    ADD COLUMN misc_frozen numeric(20,0),
    ADD COLUMN fee_frozen numeric(20,0),
    ALTER COLUMN frozen DROP NOT NULL,
    ADD CONSTRAINT balance_day_locks CHECK (
        (frozen IS NOT NULL AND misc_frozen IS NULL AND fee_frozen IS NULL)
        OR (frozen IS NULL AND block_number BETWEEN 1 AND 3014339
            AND misc_frozen IS NOT NULL AND fee_frozen IS NOT NULL
            AND misc_frozen BETWEEN 0 AND 18446744073709551615
            AND fee_frozen BETWEEN 0 AND 18446744073709551615)
    ) NOT VALID;
