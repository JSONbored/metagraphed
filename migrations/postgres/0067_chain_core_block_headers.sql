-- A block's parent hash and author, which the chain core did not keep (ADR
-- 0033). The archive tier served both, and it retires once the chain core
-- reaches genesis, so a block the core serves carries them too.
--
-- The writer stores both from the producer's header fields: the parent hash,
-- and the author, the Aura authority the header's PreRuntime slot names (the
-- fields the archive lane already sends). A re-sent block fills a field it
-- lacks and never rewrites one it holds. For a block stored before this file:
--
--   parent_hash  is the previous block's hash, which the core already holds,
--                so chain.block_rows renders that row's hash while the stored
--                column is null, and no held row is rewritten here;
--   author       cannot be derived from what the core holds (the slot is in
--                the header's digest, and the authority set is chain state at
--                the block), so the producer re-reads each such block's header
--                and authorities and posts them back through the sync route's
--                header repair, a bounded batch a request.
--
-- The columns take no default, so the table is not rewritten, and their
-- constraints are NOT VALID, so the rows already held are not scanned under
-- this file's lock: every value written from here on is checked. The lock
-- waits at most ten seconds, so a long read cannot queue every block read
-- behind this file; a file that gives up is applied by the next dispatch.
SET LOCAL lock_timeout = '10s';

ALTER TABLE chain.blocks ADD COLUMN parent_hash bytea, ADD COLUMN author bigint;
ALTER TABLE chain.blocks
  ADD CONSTRAINT blocks_parent_hash_check CHECK (octet_length(parent_hash) = 32) NOT VALID,
  ADD CONSTRAINT blocks_author_fkey FOREIGN KEY (author) REFERENCES chain.accounts NOT VALID;

-- 0059's view with both fields appended, in the API's rendering: the parent
-- hash as 0x hex, the author as its SS58 address.
CREATE OR REPLACE VIEW chain.block_rows AS
SELECT b.network_id, b.block_number, '0x' || encode(b.block_hash, 'hex') AS block_hash,
  b.spec_version, b.extrinsic_count, b.event_count AS chain_event_count, b.account_event_count,
  chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) AS observed_at, chain.epoch_ms(b.synced_at) AS synced_at,
  chain.tao_text(b.native_transfer_rao) AS native_transfer_tao,
  chain.tao_text(b.stake_flow_rao) AS stake_flow_tao,
  chain.tao_text(b.native_transfer_rao + b.stake_flow_rao) AS economic_activity_tao,
  chain.tao_text(b.fee_rao) AS fee_tao, chain.tao_text(b.tip_rao) AS tip_tao,
  chain.tao_text(b.issuance_rao) AS issuance_tao,
  array_to_json(b.subnet_ids)::text AS subnet_ids, b.economics_complete,
  chain.epoch_ms(b.produced_at) AS produced_at,
  '0x' || encode(COALESCE(b.parent_hash, (SELECT p.block_hash FROM chain.blocks p
    WHERE p.network_id = b.network_id AND p.block_number = b.block_number - 1)), 'hex') AS parent_hash,
  (SELECT a.ss58 FROM chain.accounts a WHERE a.account = b.author) AS author
FROM chain.blocks b;
