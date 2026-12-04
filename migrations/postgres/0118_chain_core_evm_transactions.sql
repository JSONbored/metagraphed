-- The chain core's EVM transactions by hash, kept beside the columnstore
-- (ADR 0033).
--
-- /evm/transactions/{hash} finds one Ethereum transaction by its hash. The
-- hash is an argument of the transaction's Ethereum.Executed event, and
-- chain.events is indexed by kind and block alone, so a lookup would read
-- every Executed event the core holds (3,452 a day on finney, in 1,992 of
-- the 7,200 blocks to 9,646,208), decompressing each chunk.
--
--   evm_transactions      each Ethereum transaction: its hash, and the block
--                         and event index of its Executed event, from which a
--                         reader takes the event, the logs before it and the
--                         Ethereum.transact extrinsic it ran in. gas_used and
--                         logs_bloom are the transaction's receipt, which no
--                         event carries: the chain-core lane reads them from
--                         Ethereum.CurrentReceipts at the block and posts them
--                         beside its events, the writer upserts them by hash
--                         as it writes chain.events (src/chain-core-pg.ts
--                         writeEvmReceipts), and they stay NULL (unread, never
--                         0) until it has.
--   evm_transaction_fill  the writer's fill of the rows held before this
--                         file, as 0092's weight_set_fill.
--
-- The hash is read as the events hold it: a 0x-prefixed hex string, or 32
-- bytes, bare or as the one field of a newtype. Any other shape is no hash,
-- and the row is not kept.
--
-- One statement trigger on chain.events keeps the hashes from each insert's
-- own rows. The fill, its coordination with the trigger, SECURITY DEFINER,
-- and 0099's settings (each call planned with its own values, a slice's lock
-- waits bounded at 2 s) are 0092's and 0113's, unchanged: the trigger needs
-- no grant on these tables, a row the fill has not reached is the fill's to
-- index (or a receipt's upsert inserts it first, at the same position), and
-- a slice that fails is a warning, never the insert's failure. Readers
-- answer "no such hash" only once the fill is done; until then a hash not
-- yet indexed is a pending answer, not a miss.
--
-- No foreign keys: every row is derived from an event that already references
-- its network and kind. A hash is unique on a chain, so a re-posted block's
-- rows are the same rows, and the insert keeps the first.
SET LOCAL lock_timeout = '10s';

CREATE TABLE chain.evm_transactions (
  network_id text NOT NULL,
  tx_hash bytea NOT NULL CHECK (octet_length(tx_hash) = 32),
  block_number bigint NOT NULL CHECK (block_number >= 0),
  event_index integer NOT NULL CHECK (event_index >= 0),
  -- The receipt: the gas this transaction used (its cumulative gas less the
  -- previous transaction's), and its 2048-bit logs bloom.
  gas_used bigint CHECK (gas_used >= 0),
  logs_bloom bytea CHECK (octet_length(logs_bloom) = 256),
  PRIMARY KEY (network_id, tx_hash)
);

CREATE TABLE chain.evm_transaction_fill (
  network_id text PRIMARY KEY,
  first_block bigint NOT NULL,
  last_block bigint NOT NULL CHECK (last_block >= first_block),
  -- The fill has indexed (pending_through, last_block]; it is done once this
  -- is below first_block.
  pending_through bigint NOT NULL CHECK (pending_through BETWEEN first_block - 1 AND last_block)
);

-- 32 bytes as a JSON array of integers, or NULL for any other array.
CREATE FUNCTION chain.evm_bytes32(a jsonb) RETURNS bytea
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN (SELECT CASE WHEN count(*) = 32 AND bool_and(ok) THEN decode(string_agg(b, '' ORDER BY o), 'hex') END
  FROM (SELECT o,
      CASE WHEN jsonb_typeof(x) = 'number' AND x::text ~ '^[0-9]{1,3}$' THEN x::text::integer <= 255 ELSE false END AS ok,
      CASE WHEN jsonb_typeof(x) = 'number' AND x::text ~ '^[0-9]{1,3}$' AND x::text::integer <= 255
        THEN lpad(to_hex(x::text::integer), 2, '0') END AS b
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a) = 'array' THEN a ELSE '[]'::jsonb END)
      WITH ORDINALITY AS t(x, o)) p);

-- An Executed event's transaction hash, or NULL when it holds none.
CREATE FUNCTION chain.evm_transaction_hash(args jsonb) RETURNS bytea
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN (SELECT CASE
    WHEN jsonb_typeof(h) = 'string' AND (h #>> '{}') ~ '^0x[0-9a-fA-F]{64}$'
      THEN decode(substr(h #>> '{}', 3), 'hex')
    WHEN jsonb_typeof(h) = 'array' AND jsonb_typeof(h -> 0) = 'array' AND jsonb_array_length(h) = 1
      THEN chain.evm_bytes32(h -> 0)
    WHEN jsonb_typeof(h) = 'array'
      THEN chain.evm_bytes32(h)
  END
  FROM (SELECT CASE WHEN jsonb_typeof(args) = 'object' THEN args -> 'transaction_hash' END AS h) p);

-- The Ethereum.Executed kind, or NULL before the chain core has seen one.
CREATE FUNCTION chain.evm_executed_kind() RETURNS smallint
LANGUAGE sql STABLE PARALLEL SAFE
SET search_path = pg_catalog, chain
RETURN (SELECT kind FROM chain.event_kinds WHERE pallet = 'Ethereum' AND name = 'Executed');

-- One slice of the fill: the next 250 blocks below pending_through, indexed
-- from the table. Skipped rather than waited for when another transaction
-- holds the record, and a failure is a warning, as 0092's fill.
CREATE FUNCTION chain.fill_evm_transactions() RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, chain
SET plan_cache_mode = force_custom_plan
SET lock_timeout = '2s'
AS $$
DECLARE
  f chain.evm_transaction_fill;
  low bigint;
  ek smallint;
BEGIN
  SELECT * INTO f FROM chain.evm_transaction_fill
  WHERE pending_through >= first_block
  ORDER BY network_id LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  low := greatest(f.first_block, f.pending_through - 249);
  ek := chain.evm_executed_kind();
  INSERT INTO chain.evm_transactions (network_id, tx_hash, block_number, event_index)
  SELECT e.network_id, h.tx_hash, e.block_number, e.event_index
  FROM chain.events e
  CROSS JOIN LATERAL (SELECT chain.evm_transaction_hash(e.args) AS tx_hash) h
  WHERE e.network_id = f.network_id AND e.block_number BETWEEN low AND f.pending_through AND e.kind = ek
    AND h.tx_hash IS NOT NULL
  ORDER BY 1, 2
  ON CONFLICT (network_id, tx_hash) DO NOTHING;
  UPDATE chain.evm_transaction_fill SET pending_through = low - 1 WHERE network_id = f.network_id;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'chain.fill_evm_transactions: % (%)', SQLERRM, SQLSTATE;
END $$;
REVOKE ALL ON FUNCTION chain.fill_evm_transactions() FROM PUBLIC;

CREATE FUNCTION chain.index_evm_transactions() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, chain
SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  ek smallint;
BEGIN
  -- A row at or below a network's pending_through (and at or above its
  -- first_block) is the fill's to index. When this statement has one, the
  -- network's record is held FOR SHARE until commit, so no slice passes the
  -- row unseen, and a slice already running is waited for and read where it
  -- stopped. pending_through only falls, so a row outside the range now stays
  -- outside it.
  PERFORM FROM chain.evm_transaction_fill f
  WHERE f.pending_through >= f.first_block
    AND EXISTS (SELECT FROM inserted i WHERE i.network_id = f.network_id
      AND i.block_number BETWEEN f.first_block AND f.pending_through)
  ORDER BY f.network_id
  FOR SHARE;

  ek := chain.evm_executed_kind();
  -- Ordered by the key, so two writers whose hashes overlap queue on the
  -- first they share and never cycle.
  INSERT INTO chain.evm_transactions (network_id, tx_hash, block_number, event_index)
  SELECT i.network_id, h.tx_hash, i.block_number, i.event_index
  FROM inserted i
  CROSS JOIN LATERAL (SELECT chain.evm_transaction_hash(i.args) AS tx_hash) h
  WHERE i.kind = ek AND h.tx_hash IS NOT NULL
    AND NOT EXISTS (SELECT FROM chain.evm_transaction_fill f WHERE f.network_id = i.network_id
      AND i.block_number BETWEEN f.first_block AND f.pending_through)
  ORDER BY 1, 2
  ON CONFLICT (network_id, tx_hash) DO NOTHING;

  -- The writer's share of the fill, after its own rows.
  PERFORM chain.fill_evm_transactions();
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION chain.index_evm_transactions() FROM PUBLIC;

-- Created before the fill's record is read, so a writer that held the table
-- when this file began has committed by then: its rows are in the range the
-- record names, and every later insert meets the trigger.
CREATE TRIGGER index_evm_transactions AFTER INSERT ON chain.events
REFERENCING NEW TABLE AS inserted
FOR EACH STATEMENT EXECUTE FUNCTION chain.index_evm_transactions();

INSERT INTO chain.evm_transaction_fill (network_id, first_block, last_block, pending_through)
SELECT n.network_id, held.low, held.high, held.high
FROM chain.networks n
CROSS JOIN LATERAL (SELECT
  (SELECT min(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS low,
  (SELECT max(b.block_number) FROM chain.blocks b WHERE b.network_id = n.network_id) AS high) held
WHERE held.low IS NOT NULL;
