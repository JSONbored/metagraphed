-- The chain core's extrinsics by signer, by hash and by call, kept beside the
-- columnstore (ADR 0033).
--
-- A compressed chunk keeps no btree index. A lookup by signer, call or hash
-- checks a Bloom filter on every compressed batch of every chunk it may
-- touch, and TimescaleDB stores a single-column Bloom filter out of line
-- (TYPSTORAGE_EXTERNAL), so a value that is rare in the window reads the
-- whole window from TOAST: an account's extrinsics, the sudo calls and the
-- governance changes took 3 to 13 s warm and ran into the 30 s statement
-- timeout cold (2026-12-01), and the window only grows toward genesis.
--
-- These three ordinary tables answer the same lookups through their own
-- btrees, at a cost that does not grow with the window:
--   extrinsic_signers     every signed extrinsic's key, by signer
--   extrinsic_hashes      every extrinsic's key, by the first 8 bytes of its
--                         hash (a reader confirms the whole hash on the row)
--   extrinsic_call_spans  each 100-block span that holds a call: a call is
--                         too common for a key per extrinsic and too rare for
--                         the window, and a span is one or two compressed
--                         batches
--
-- One statement trigger on chain.extrinsics writes them from each insert's
-- own rows. The writer inserts ON CONFLICT DO NOTHING, and a transition table
-- holds only the rows a statement inserted, so every writer keeps the tables
-- whole without naming them. 0065 fills them from the rows held before this
-- file; both write ON CONFLICT DO NOTHING, so the overlap is harmless.
--
-- No foreign keys: every row is derived from an extrinsic that already
-- references its network, account and call, and a check per derived row
-- would only slow the writer.

CREATE TABLE chain.extrinsic_signers (
  network_id text NOT NULL,
  signer bigint NOT NULL,
  block_number bigint NOT NULL,
  extrinsic_index integer NOT NULL,
  PRIMARY KEY (network_id, signer, block_number, extrinsic_index)
);

CREATE TABLE chain.extrinsic_hashes (
  network_id text NOT NULL,
  hash_prefix bigint NOT NULL,
  block_number bigint NOT NULL,
  extrinsic_index integer NOT NULL,
  PRIMARY KEY (network_id, hash_prefix, block_number, extrinsic_index)
);

CREATE TABLE chain.extrinsic_call_spans (
  network_id text NOT NULL,
  call smallint NOT NULL,
  span integer NOT NULL CHECK (span >= 0),
  PRIMARY KEY (network_id, call, span)
);

-- A hash's first 8 bytes as a signed bigint, the key extrinsic_hashes holds.
CREATE FUNCTION chain.hash_prefix(hash bytea) RETURNS bigint
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
SET search_path = pg_catalog
RETURN ('x' || encode(substring(hash FROM 1 FOR 8), 'hex'))::bit(64)::bigint;

CREATE FUNCTION chain.index_extrinsics() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, chain
AS $$
BEGIN
  INSERT INTO chain.extrinsic_signers (network_id, signer, block_number, extrinsic_index)
  SELECT network_id, signer, block_number, extrinsic_index FROM inserted
  WHERE signer IS NOT NULL
  ON CONFLICT DO NOTHING;
  INSERT INTO chain.extrinsic_hashes (network_id, hash_prefix, block_number, extrinsic_index)
  SELECT network_id, chain.hash_prefix(extrinsic_hash), block_number, extrinsic_index FROM inserted
  WHERE extrinsic_hash IS NOT NULL
  ON CONFLICT DO NOTHING;
  INSERT INTO chain.extrinsic_call_spans (network_id, call, span)
  SELECT DISTINCT network_id, call, (block_number / 100)::integer FROM inserted
  WHERE call IS NOT NULL
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;

CREATE TRIGGER index_extrinsics AFTER INSERT ON chain.extrinsics
REFERENCING NEW TABLE AS inserted
FOR EACH STATEMENT EXECUTE FUNCTION chain.index_extrinsics();
