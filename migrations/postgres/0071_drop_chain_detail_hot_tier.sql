-- The chain-detail lane's D1-era hot tier retires (ADR 0029 phase 1).
--
-- The lane writes the chain core alone, and every reader answers from it: the
-- block, extrinsic and event routes, the producer's resume head, the
-- indexer-lag card, the staleness watchdog and the health heartbeat. The five
-- tables 0016 declared for the old tier are read and written by nothing.
-- Their rows (backfilled history the core also holds) go with the tables,
-- which releases their storage at once; no bulk DELETE walks them. No view,
-- function or trigger depends on them, so nothing cascades.
DROP TABLE IF EXISTS app.chain_detail_account_events;
DROP TABLE IF EXISTS app.chain_detail_chain_events;
DROP TABLE IF EXISTS app.chain_detail_extrinsics;
DROP TABLE IF EXISTS app.chain_detail_blocks;
DROP TABLE IF EXISTS app.chain_detail_payload_chunks;
