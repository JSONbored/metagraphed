-- State before live capture began: where each family's live rows start, what
-- a walk of older blocks has landed below that, and how far down from there
-- the history is whole (src/db/state-history.ts).
--
-- The state families were captured from the block their live lane first read.
-- A separate walk reads older blocks and posts what it found to the same
-- state-sync route, marked historical. Its rows land in the families' own
-- tables, always below the floor, so a live row and a history row never meet:
--
--   - history_floors fixes the first live block once, before the first history
--     row, and it never moves;
--   - a walk declares the blocks it answers for as a segment and cuts it into
--     chunks. A segment is whole once every chunk has landed, and only then
--     says anything about its blocks;
--   - complete_from is the lowest block whole segments reach from the floor
--     without a gap. Public reads use history from it on and no further, so a
--     segment that is unfinished, or has a gap above it, never reads as the
--     chain's whole history.
SET LOCAL lock_timeout = '10s';

CREATE TABLE state.history_floors (
    family text COLLATE "C" NOT NULL CHECK (family ~ '^[a-z][a-z-]{0,62}$'),
    -- '' is the whole family. A subnet's own floor is named by its netuid (or
    -- storage index), a storage item's by Pallet.Item.
    scope text COLLATE "C" NOT NULL DEFAULT '' CHECK (length(scope) <= 200),
    -- The first live block: every history row ends at or before it.
    floor bigint NOT NULL CHECK (floor >= 0),
    floor_time timestamptz,
    complete_from bigint NOT NULL CHECK (complete_from BETWEEN 0 AND floor),
    complete_from_time timestamptz,
    PRIMARY KEY (family, scope)
);

CREATE TABLE state.history_segments (
    family text COLLATE "C" NOT NULL,
    scope text COLLATE "C" NOT NULL DEFAULT '',
    from_block bigint NOT NULL CHECK (from_block >= 0),
    to_block bigint NOT NULL,
    -- The blocks between two readings: a change is known only to the readings
    -- around it. 1 is every block.
    sample_interval integer NOT NULL CHECK (sample_interval > 0),
    chunks integer NOT NULL CHECK (chunks > 0),
    received integer NOT NULL CHECK (received BETWEEN 0 AND chunks),
    row_count bigint NOT NULL CHECK (row_count >= 0),
    started_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz,
    CHECK (to_block > from_block),
    CHECK ((completed_at IS NOT NULL) = (received = chunks)),
    PRIMARY KEY (family, scope, from_block)
);
-- The walk down from the floor, one whole segment at a time.
CREATE UNIQUE INDEX history_segments_to
    ON state.history_segments (family, scope, to_block);

-- What each landed chunk carried, so the same chunk again is known by its
-- receipt before any row is compared.
CREATE TABLE state.history_chunks (
    family text COLLATE "C" NOT NULL,
    scope text COLLATE "C" NOT NULL,
    from_block bigint NOT NULL,
    chunk integer NOT NULL CHECK (chunk >= 0),
    row_count integer NOT NULL CHECK (row_count >= 0),
    payload_hash bytea NOT NULL CHECK (octet_length(payload_hash) = 32),
    PRIMARY KEY (family, scope, from_block, chunk),
    FOREIGN KEY (family, scope, from_block)
        REFERENCES state.history_segments ON DELETE CASCADE
);

-- An epoch a walk read below the floor and the live lane already holds, read
-- after it: nothing is stored for it, and the segment's count includes it.
CREATE TABLE state.history_held (
    family text COLLATE "C" NOT NULL,
    row_key text COLLATE "C" NOT NULL CHECK (length(row_key) <= 200),
    block_number bigint NOT NULL CHECK (block_number >= 0),
    PRIMARY KEY (family, row_key)
);
