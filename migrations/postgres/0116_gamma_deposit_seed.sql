-- The starting state of each subnet's gamma deposit history: every
-- SubtensorModule.GammaDeposits entry at block 9,638,795, read once by the
-- producer's gamma-seed lane and posted through
-- POST /api/v1/internal/state-sync/gamma-deposit-seed (0070's walk protocol,
-- one pass at that block only).
--
-- From that block on, every change of a deposit is one of the Gamma events
-- the relations feed holds (GammaMinted, GammaEmissionMinted, GammaSpent,
-- GammaMoved, GammaDeposited, GammaWithdrawn, GammaTransferred,
-- GammaDepositClosed): the archive's storage at 9,645,416 equals this seed
-- plus those events on every key (MET-7365). So a subnet's deposits on any
-- later day are the seed plus its events, and the history needs no other
-- read. The deposits held at the block are read rather than summed: no
-- reconciliation shows the events before spec 498 account for them.
--
-- Conventions as 0070 and 0074: accounts as their 32-byte public keys, gamma
-- as u64 numerics; the pass's block and time are its observation's.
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
            SELECT DISTINCT f FROM unnest(families || ARRAY['gamma_deposit_seed']) AS f
            ORDER BY f
        );
        EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', relation, check_name);
        EXECUTE format(
            'ALTER TABLE %s ADD CONSTRAINT %I CHECK (family = ANY (%L::text[]))',
            relation, check_name, families
        );
    END LOOP;
END $$;

CREATE TABLE state.gamma_deposit_seed (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 65535),
    hotkey bytea NOT NULL CHECK (octet_length(hotkey) = 32),
    coldkey bytea NOT NULL CHECK (octet_length(coldkey) = 32),
    balance numeric(20, 0) NOT NULL
        CHECK (balance BETWEEN 0 AND 18446744073709551615),
    PRIMARY KEY (netuid, hotkey)
);
