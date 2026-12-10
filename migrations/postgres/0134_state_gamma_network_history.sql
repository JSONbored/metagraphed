-- The chain-wide Gamma switch and oracle account before the gamma capture
-- began: GammaEnabled and TaoUsdPriceOracle from the first block the runtime
-- defined them to the block the capture first observed, posted by the
-- producer's history walk through
-- POST /api/v1/internal/state-sync/gamma-network-history (0070's walk
-- protocol, one pass per walk).
--
-- The walk's rows land in state.gamma_network (0074) as closed validity
-- ranges, every one ending at or before the floor: the first block the
-- forward writer holds. That writer only ever writes at its own
-- observations, after the floor, and only touches the current row, so a
-- history row and a forward row never meet. The floor is fixed when the
-- history first lands (state.gamma_network_history), so a later walk replaces
-- exactly the range an earlier one wrote.
--
-- The walk reads storage at sampled blocks and bisects each change to its
-- block, so a change undone inside one sample interval can be missed.
-- complete_from is the first block the walk read: the history is whole from
-- there. Each boundary block's time lands in state.block_times (0128).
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
            SELECT DISTINCT f
            FROM unnest(families || ARRAY['gamma_network_history']) AS f
            ORDER BY f
        );
        EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', relation, check_name);
        EXECUTE format(
            'ALTER TABLE %s ADD CONSTRAINT %I CHECK (family = ANY (%L::text[]))',
            relation, check_name, families
        );
    END LOOP;
END $$;

-- One row: the history's floor, fixed when it first lands, and the span the
-- newest walk read.
CREATE TABLE state.gamma_network_history (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    -- The first block state.gamma_network held when the history first
    -- landed: every history row ends at or before it.
    floor bigint NOT NULL CHECK (floor >= 0),
    -- The first block the walk read.
    complete_from bigint NOT NULL CHECK (complete_from >= 0),
    -- The block the walk read up to.
    block_number bigint NOT NULL CHECK (block_number >= complete_from)
);
