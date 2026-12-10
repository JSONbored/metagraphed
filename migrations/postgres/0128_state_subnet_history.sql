-- A subnet's history before the state lanes began: the registrations, owners,
-- token names and identities of every netuid from genesis to the block the
-- subnets and subnet-identities lanes first observed, posted by the producer's
-- history walk through POST /api/v1/internal/state-sync/subnet-history (0070's
-- walk protocol, one pass per walk).
--
-- The walk's rows land in state.subnets and state.subnet_identities as closed
-- validity ranges, every one ending at or before its netuid's floor: the
-- first block the forward lanes hold for it. Those lanes only ever write at
-- their own observations, after the floor, and only touch current rows, so a
-- history row and a forward row never meet. The floor is fixed when a netuid's
-- history first lands (state.subnet_history), so a later walk replaces exactly
-- the range an earlier one wrote.
--
-- The walk reads storage at sampled blocks and bisects each change to its
-- block, so a change undone inside one sample interval can be missed; from
-- exact_from on, the change blocks are the chain's own events. complete_from
-- is the first block the walk read: the history is whole from there.
--
-- SubtensorModule.SubnetOwnerHotkey arrived after the first registrations, so
-- a history row may hold no owner hotkey. Every current row still does: the
-- forward lane reads one at every pass.
SET LOCAL lock_timeout = '10s';

-- Several migrations in flight widen the walk and observation families; this
-- one adds its own to whatever each check admits when it runs.
DO $$
DECLARE
    check_name text;
    relation regclass;
    families text[];
BEGIN
    FOR check_name, relation IN
        VALUES ('walks_family_check', 'state.walks'::regclass),
               ('observations_family_check', 'state.observations'::regclass)
    LOOP
        -- The check reads back as ANY (ARRAY['a'::text, ...]) after an IN
        -- list (0073) and as ANY ('{a,...}'::text[]) after a rewrite such as
        -- 0077's, so the names are read from inside ANY (...) in either form.
        SELECT array_agg(DISTINCT m[1] ORDER BY m[1]) INTO families
        FROM pg_constraint c,
             regexp_matches(
                 substring(pg_get_constraintdef(c.oid) FROM 'ANY \((.*)\)'),
                 '([a-z][a-z_]*)', 'g'
             ) AS m
        WHERE c.conname = check_name AND c.conrelid = relation
          AND m[1] <> 'text';
        IF families IS NULL THEN
            RAISE EXCEPTION '% on % names no family', check_name, relation;
        END IF;
        families := ARRAY(
            SELECT DISTINCT f FROM unnest(families || ARRAY['subnet_history']) AS f
            ORDER BY f
        );
        EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', relation, check_name);
        EXECUTE format(
            'ALTER TABLE %s ADD CONSTRAINT %I CHECK (family = ANY (%L::text[]))',
            relation, check_name, families
        );
    END LOOP;
END $$;

ALTER TABLE state.subnets ALTER COLUMN owner_hotkey DROP NOT NULL;
ALTER TABLE state.subnets ADD CONSTRAINT subnets_current_owner_hotkey
    CHECK (valid_to IS NOT NULL OR owner_hotkey IS NOT NULL);

CREATE TABLE state.subnet_history (
    netuid integer PRIMARY KEY CHECK (netuid BETWEEN 0 AND 65535),
    -- The first block each forward table held for the netuid when its
    -- history first landed: every history row ends at or before it.
    subnets_floor bigint NOT NULL CHECK (subnets_floor >= 0),
    identities_floor bigint NOT NULL CHECK (identities_floor >= 0),
    -- The first block the walk read, and the first from which its change
    -- blocks are the chain's events rather than a bisection of samples.
    complete_from bigint NOT NULL CHECK (complete_from >= 0),
    exact_from bigint CHECK (exact_from IS NULL OR exact_from >= complete_from),
    -- The block the walk read up to.
    block_number bigint NOT NULL CHECK (block_number >= 0)
);

-- The time of each block a history row begins or ends at, for the blocks the
-- chain core's headers do not reach yet.
CREATE TABLE state.block_times (
    block_number bigint PRIMARY KEY CHECK (block_number >= 0),
    block_time timestamptz NOT NULL
);
