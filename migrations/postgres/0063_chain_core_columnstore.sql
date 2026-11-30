-- The chain core holds every chain family from genesis in this one database,
-- compressed in place (ADR 0033).
--
-- extrinsics, events and account_events become TimescaleDB hypertables on
-- block_number, one chunk per 50,400 blocks (the span 0057's range partitions
-- used). A chunk behind the newest two moves into the columnstore: rows stored
-- column by column, segmented by network and ordered newest first, with bloom
-- sparse indexes on the keys a route looks a row up by. The tables, columns,
-- keys and the views over them keep their names, so every reader and the
-- writer read and write them as before.
--
-- The rows 0057's partitions held (the window from 9,535,639 up) are not
-- carried across: moving them would rebuild every key and index inside this
-- file's one transaction, holding every chain route for minutes. They are
-- re-read from the chain instead. Coverage is cleared, so the follower's next
-- block starts the record again and the backfill walks down from it to
-- genesis; chain.blocks keeps its rows, which the writer's ON CONFLICT leaves
-- as they are.
--
-- blocks stays an ordinary table: one row a block, and its hash key cannot
-- include the chunking column.
--
-- The extension is created by the deployment as the superuser before this
-- file runs (it is not a trusted extension), and the job that compresses
-- chunks (chain.compress_covered_chunks) is scheduled by it too: TimescaleDB
-- runs a job as the role that adds it, and the schema owner has no login.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_extension WHERE extname = 'timescaledb') THEN
    RAISE EXCEPTION 'chain core columnstore: the timescaledb extension is not installed';
  END IF;
END $$;

DROP VIEW chain.extrinsic_rows, chain.chain_event_rows, chain.account_event_rows;
DO $$
DECLARE
  family text;
BEGIN
  FOREACH family IN ARRAY ARRAY['extrinsics', 'events', 'account_events'] LOOP
    EXECUTE format('DROP TABLE %I.%I CASCADE', 'chain', family);
  END LOOP;
END $$;
DELETE FROM chain.coverage;

-- "Now" in the hypertables' unit: the newest block the chain core holds on
-- any network, one backward step of the blocks key per network.
CREATE FUNCTION chain.newest_block() RETURNS bigint
LANGUAGE sql STABLE PARALLEL SAFE
SET search_path = pg_catalog, chain
RETURN (SELECT coalesce(max(newest), 0) FROM chain.networks n
  CROSS JOIN LATERAL (SELECT max(b.block_number) AS newest FROM chain.blocks b
    WHERE b.network_id = n.network_id) held);

CREATE TABLE chain.extrinsics (
  network_id text NOT NULL REFERENCES chain.networks,
  block_number bigint NOT NULL CHECK (block_number >= 0),
  extrinsic_index integer NOT NULL CHECK (extrinsic_index >= 0),
  -- NULL where the decoder could not say: an undecoded call, an unknown
  -- outcome, an unrendered hash or arguments.
  extrinsic_hash bytea CHECK (octet_length(extrinsic_hash) = 32),
  signer bigint REFERENCES chain.accounts,
  call smallint REFERENCES chain.calls,
  success boolean,
  fee_rao bigint CHECK (fee_rao >= 0),
  tip_rao bigint CHECK (tip_rao >= 0),
  args jsonb,
  PRIMARY KEY (network_id, block_number, extrinsic_index)
);
SELECT create_hypertable('chain.extrinsics', by_range('block_number', 50400));
SELECT set_integer_now_func('chain.extrinsics', 'chain.newest_block');
CREATE INDEX extrinsics_hash ON chain.extrinsics (extrinsic_hash) WHERE extrinsic_hash IS NOT NULL;
CREATE INDEX extrinsics_signer ON chain.extrinsics (signer, block_number DESC, extrinsic_index DESC)
  WHERE signer IS NOT NULL;
CREATE INDEX extrinsics_call ON chain.extrinsics (call, block_number DESC, extrinsic_index DESC);
ALTER TABLE chain.extrinsics SET (
  timescaledb.enable_columnstore,
  timescaledb.segmentby = 'network_id',
  timescaledb.orderby = 'block_number DESC, extrinsic_index DESC',
  timescaledb.sparse_index = 'bloom(extrinsic_hash), bloom(signer), bloom(call)'
);

-- phase: 0 initialization, 1 an extrinsic's, 2 finalization.
CREATE TABLE chain.events (
  network_id text NOT NULL REFERENCES chain.networks,
  block_number bigint NOT NULL CHECK (block_number >= 0),
  event_index integer NOT NULL CHECK (event_index >= 0),
  kind smallint NOT NULL REFERENCES chain.event_kinds,
  phase smallint NOT NULL CHECK (phase IN (0, 1, 2)),
  extrinsic_index integer CHECK (extrinsic_index >= 0),
  args jsonb,
  CHECK ((phase = 1) = (extrinsic_index IS NOT NULL)),
  PRIMARY KEY (network_id, block_number, event_index)
);
SELECT create_hypertable('chain.events', by_range('block_number', 50400));
SELECT set_integer_now_func('chain.events', 'chain.newest_block');
CREATE INDEX events_kind ON chain.events (kind, block_number DESC, event_index DESC);
ALTER TABLE chain.events SET (
  timescaledb.enable_columnstore,
  timescaledb.segmentby = 'network_id',
  timescaledb.orderby = 'block_number DESC, event_index DESC',
  timescaledb.sparse_index = 'bloom(kind)'
);

-- The account index: one row per staking-domain event that names an account,
-- with its typed amounts. Pallet accounts' Deposit and Withdraw rows are not
-- indexed; the events themselves stay in chain.events.
CREATE TABLE chain.account_events (
  network_id text NOT NULL REFERENCES chain.networks,
  block_number bigint NOT NULL CHECK (block_number >= 0),
  event_index integer NOT NULL CHECK (event_index >= 0),
  extrinsic_index integer CHECK (extrinsic_index >= 0),
  kind smallint NOT NULL REFERENCES chain.event_kinds,
  coldkey bigint REFERENCES chain.accounts,
  hotkey bigint REFERENCES chain.accounts,
  netuid integer CHECK (netuid BETWEEN 0 AND 65535),
  uid integer CHECK (uid BETWEEN 0 AND 65535),
  amount_rao bigint,
  alpha_rao bigint,
  CHECK (coldkey IS NOT NULL OR hotkey IS NOT NULL),
  PRIMARY KEY (network_id, block_number, event_index)
);
SELECT create_hypertable('chain.account_events', by_range('block_number', 50400));
SELECT set_integer_now_func('chain.account_events', 'chain.newest_block');
CREATE INDEX account_events_coldkey ON chain.account_events (coldkey, block_number DESC, event_index DESC)
  WHERE coldkey IS NOT NULL;
CREATE INDEX account_events_hotkey ON chain.account_events (hotkey, block_number DESC, event_index DESC)
  WHERE hotkey IS NOT NULL;
ALTER TABLE chain.account_events SET (
  timescaledb.enable_columnstore,
  timescaledb.segmentby = 'network_id',
  timescaledb.orderby = 'block_number DESC, event_index DESC',
  timescaledb.sparse_index = 'bloom(coldkey), bloom(hotkey), bloom(kind), minmax(netuid)'
);

-- The views 0059 defined, over the hypertables (columns, names and types
-- unchanged).
CREATE VIEW chain.extrinsic_rows AS
SELECT x.network_id, x.block_number, x.extrinsic_index,
  '0x' || encode(x.extrinsic_hash, 'hex') AS extrinsic_hash, a.ss58 AS signer,
  c.pallet AS call_module, c.name AS call_function, x.success,
  chain.tao_text(x.fee_rao) AS fee_tao, chain.tao_text(x.tip_rao) AS tip_tao,
  x.args::text AS call_args, chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) AS observed_at
FROM chain.extrinsics x
JOIN chain.blocks b ON b.network_id = x.network_id AND b.block_number = x.block_number
LEFT JOIN chain.accounts a ON a.account = x.signer
LEFT JOIN chain.calls c ON c.call = x.call;

CREATE VIEW chain.chain_event_rows AS
SELECT e.network_id, e.block_number, e.event_index, k.pallet, k.name AS method,
  e.args::text AS args,
  CASE e.phase WHEN 0 THEN 'Initialization' WHEN 1 THEN 'ApplyExtrinsic' ELSE 'Finalization' END AS phase,
  e.extrinsic_index, chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) AS observed_at
FROM chain.events e
JOIN chain.blocks b ON b.network_id = e.network_id AND b.block_number = e.block_number
JOIN chain.event_kinds k ON k.kind = e.kind;

CREATE VIEW chain.account_event_rows AS
SELECT e.network_id, e.block_number, e.event_index, e.extrinsic_index, k.name AS event_kind,
  h.ss58 AS hotkey, c.ss58 AS coldkey, e.netuid, e.uid,
  chain.tao_text(e.amount_rao) AS amount_tao, chain.tao_text(e.alpha_rao) AS alpha_amount,
  chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) AS observed_at,
  e.coldkey AS coldkey_account, e.hotkey AS hotkey_account
FROM chain.account_events e
JOIN chain.blocks b ON b.network_id = e.network_id AND b.block_number = e.block_number
JOIN chain.event_kinds k ON k.kind = e.kind
LEFT JOIN chain.accounts h ON h.account = e.hotkey
LEFT JOIN chain.accounts c ON c.account = e.coldkey;

-- A chunk moves into the columnstore once the chain core holds it whole and
-- two newer chunks exist (100,800 blocks behind coverage's top). The backfill
-- fills a chunk down to its first block before the chunk is compressed, so no
-- chunk is compressed and then rewritten by rows that are still arriving: a
-- stock time-based policy would compress the chunk the backfill is filling.
-- Scheduled by the deployment's superuser as a TimescaleDB job (a job runs as
-- the role that adds it, and the schema owner cannot log in). One run is one
-- transaction: it runs every ten minutes, so it finds a chunk or two at most.
CREATE PROCEDURE chain.compress_covered_chunks(job_id integer, config jsonb)
LANGUAGE plpgsql
SET search_path = pg_catalog, chain, public
AS $$
DECLARE
  part record;
BEGIN
  FOR part IN
    SELECT c.chunk_schema, c.chunk_name
    FROM timescaledb_information.chunks c
    JOIN (SELECT family, max(complete_from) AS held_from, min(complete_through) AS held_through
          FROM chain.coverage GROUP BY family) held ON held.family = c.hypertable_name
    WHERE c.hypertable_schema = 'chain' AND NOT c.is_compressed
      AND c.range_start_integer >= held.held_from
      AND c.range_end_integer - 1 <= held.held_through - 100800
    ORDER BY c.range_start_integer DESC
  LOOP
    PERFORM compress_chunk(format('%I.%I', part.chunk_schema, part.chunk_name)::regclass, true);
  END LOOP;
END $$;

-- TimescaleDB makes a hypertable's chunks as rows arrive, so the writer's
-- call before each batch only checks its arguments now. Its signature and
-- grant are unchanged.
CREATE OR REPLACE FUNCTION chain.ensure_partitions(p_network text, p_first bigint, p_last bigint)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, chain
AS $$
BEGIN
  IF p_network IS NULL OR p_network !~ '^[a-z][a-z0-9]{0,30}$' THEN
    RAISE EXCEPTION 'chain.ensure_partitions: invalid network';
  END IF;
  IF NOT EXISTS (SELECT FROM chain.networks WHERE network_id = p_network) THEN
    RAISE EXCEPTION 'chain.ensure_partitions: unknown network %', p_network;
  END IF;
  IF p_first IS NULL OR p_last IS NULL OR p_first < 0 OR p_last < p_first
     OR p_last / 50400 - p_first / 50400 > 64 THEN
    RAISE EXCEPTION 'chain.ensure_partitions: invalid block range';
  END IF;
  RETURN 0;
END $$;

-- Retention is retired: the chain core holds all of history, so nothing may
-- drop a range of it.
DROP FUNCTION chain.drop_partitions_below(text, text, bigint);
