-- What each Finney runtime declared about itself, and its difference from the
-- runtime before it, for the upgrade timeline (GET /api/v1/runtime).
--
-- runtime_metadata holds one row per upgrade: the bytes state_getMetadata
-- returned at the block the version went live at, as the producer read them,
-- gzipped, with their SHA-256. A row is keyed by that block and used only
-- while chain.blocks still names the same hash and spec version there, so an
-- upgrade can never be described by another block's metadata.
--
--   compared_block      the block of the version compared with, or NULL while
--                       nothing has been compared
--   comparison_version  RUNTIME_COMPARISON_VERSION (src/runtime-metadata.ts)
--                       when it was made; an older one is made again from the
--                       stored bytes, with no new read of the chain
--   changes             every declaration added, removed or changed
--   summary             their counts and the pallets they touch, for the list
--
-- runtime_releases holds the upstream releases whose tag names a spec version,
-- as the release watcher saw them, so a link outlives the watcher's own
-- snapshot of the newest hundred.
CREATE TABLE chain.runtime_metadata (
    network_id text NOT NULL REFERENCES chain.networks,
    block_number bigint NOT NULL CHECK (block_number >= 0),
    block_hash bytea NOT NULL CHECK (octet_length(block_hash) = 32),
    spec_version integer NOT NULL CHECK (spec_version >= 0),
    metadata_sha256 bytea NOT NULL CHECK (octet_length(metadata_sha256) = 32),
    metadata_bytes integer NOT NULL CHECK (metadata_bytes > 0),
    metadata_gzip bytea NOT NULL,
    stored_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
    compared_block bigint CHECK (compared_block < block_number),
    comparison_version smallint,
    changes jsonb,
    summary jsonb,
    PRIMARY KEY (network_id, block_number),
    CHECK (num_nulls(compared_block, comparison_version, changes, summary) IN (0, 4))
);
-- The bytes are compressed already.
ALTER TABLE chain.runtime_metadata ALTER COLUMN metadata_gzip SET STORAGE EXTERNAL;

CREATE TABLE chain.runtime_releases (
    tag text COLLATE "C" PRIMARY KEY CHECK (length(tag) BETWEEN 1 AND 128),
    spec_version integer NOT NULL CHECK (spec_version >= 0),
    name text CHECK (length(name) <= 300),
    url text NOT NULL CHECK (url ~ '^https://github\.com/' AND length(url) <= 500),
    published_at timestamptz NOT NULL,
    prerelease boolean NOT NULL
);
CREATE INDEX runtime_releases_spec ON chain.runtime_releases (spec_version);
