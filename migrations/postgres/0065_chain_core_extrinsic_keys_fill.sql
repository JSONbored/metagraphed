-- Fills 0064's tables from the extrinsics the chain core held before 0064's
-- trigger existed.
--
-- Its own file, so its own transaction: 0064 commits its trigger first, and
-- every insert after that commit writes its own keys while this reads. This
-- file takes only the share lock a read takes, so the live follower and the
-- backfill keep writing throughout; a row both write is kept once.
INSERT INTO chain.extrinsic_signers (network_id, signer, block_number, extrinsic_index)
SELECT network_id, signer, block_number, extrinsic_index FROM chain.extrinsics
WHERE signer IS NOT NULL
ON CONFLICT DO NOTHING;

INSERT INTO chain.extrinsic_hashes (network_id, hash_prefix, block_number, extrinsic_index)
SELECT network_id, chain.hash_prefix(extrinsic_hash), block_number, extrinsic_index
FROM chain.extrinsics
WHERE extrinsic_hash IS NOT NULL
ON CONFLICT DO NOTHING;

INSERT INTO chain.extrinsic_call_spans (network_id, call, span)
SELECT DISTINCT network_id, call, (block_number / 1000)::integer FROM chain.extrinsics
WHERE call IS NOT NULL
ON CONFLICT DO NOTHING;
