-- The bytes of every call argument too long to keep in its row.
--
-- The producer writes a byte string over 65,536 bytes as its length and
-- BLAKE2b-256 alone ({"elided_bytes": n, "blake2_256": "0x..."}), since as a
-- JSON array it would pass the request limits: every runtime upgrade's code,
-- and any other argument as long. The bytes were left to the chain. Here they
-- are kept too, once for each hash however many calls carry them.
--
--   blobs       the bytes by their BLAKE2b-256, which the application computes
--               itself before it stores them
--   blob_uses   each call that carries one: where it is, the hash and the length
--   blob_scans  the blocks of chain.extrinsics read for them. The scan and
--               the live chain are one walk: it goes on as blocks land, so no
--               writer has a part in it. Where the core comes to hold blocks
--               below the first one read, it begins again from there.
--
-- GET /api/v1/internal/chain-blobs-sync moves the scan on and names what is
-- missing with the block to read it from; POST stores one (src/chain-blobs-sync.ts).
SET LOCAL lock_timeout = '10s';

CREATE TABLE chain.blobs (
  hash bytea PRIMARY KEY CHECK (octet_length(hash) = 32),
  bytes bytea NOT NULL,
  stored_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);

CREATE TABLE chain.blob_uses (
  network_id text NOT NULL REFERENCES chain.networks,
  block_number bigint NOT NULL CHECK (block_number >= 0),
  extrinsic_index integer NOT NULL CHECK (extrinsic_index >= 0),
  hash bytea NOT NULL CHECK (octet_length(hash) = 32),
  byte_length integer NOT NULL CHECK (byte_length > 0),
  PRIMARY KEY (network_id, block_number, extrinsic_index, hash)
);
CREATE INDEX blob_uses_hash ON chain.blob_uses (hash);

CREATE TABLE chain.blob_scans (
  network_id text PRIMARY KEY REFERENCES chain.networks,
  scanned_from bigint NOT NULL CHECK (scanned_from >= 0),
  scanned_through bigint NOT NULL CHECK (scanned_through >= scanned_from - 1)
);
