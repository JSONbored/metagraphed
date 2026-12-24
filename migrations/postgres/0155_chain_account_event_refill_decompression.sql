-- The account event refill (0150) runs past TimescaleDB's row limit on a
-- statement over compressed chunks.
--
-- Its delete of a second mechanism's rows opens every compressed batch its
-- slice's blocks touch, up to 1,000 rows each. Where blocks hold many account
-- events, 250 of them are more than the 100,000 rows TimescaleDB lets one
-- statement open by default, so the slice failed the same way on every run and
-- the refill stopped there.
--
-- The slice's blocks already bound what it opens. So this function alone runs
-- without that limit, for its delete and for the insert after it; the limit
-- stands for every other statement. The function's body, slices, locks and
-- checks are unchanged.
ALTER FUNCTION chain.fill_account_event_refill(integer)
  SET timescaledb.max_tuples_decompressed_per_dml_transaction = 0;
