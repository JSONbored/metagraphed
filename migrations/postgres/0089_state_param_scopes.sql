-- The parameter dimension (state.hyperparams, 0070, widened by 0073) holds
-- two namespaces whose spellings meet: the names get_subnet_hyperparams_v3
-- answers with, which state.subnet_hyperparams logs per subnet, and
-- SubtensorModule storage item names, which state.chain_params and
-- state.subnet_account_epochs log. A shared spelling is not a shared
-- parameter: the runtime API's `min_childkey_take` is a subnet's effective
-- take (the larger of MinChildkeyTake and MinChildkeyTakePerSubnet, answered
-- as a U16), while the storage item of that name is the chain-wide PerU16;
-- its `gamma_enabled` is SubnetGammaEnabled, the storage item the chain-wide
-- switch. One row per spelling gave both one kind, so the chain-wide
-- PerU16 was refused as `min_childkey_take changed kind` and every
-- chain-params pass with it.
--
-- Each row now names its scope, and a name is unique within its scope. The
-- rows already held are classified by what refers to them: a row the
-- subnet hyperparameter log names is a hyperparameter, every other row a
-- storage item. A row both logs already name cannot be classified without
-- rewriting one log's history, so it stops the migration instead.
ALTER TABLE state.hyperparams ADD COLUMN scope text COLLATE "C";

UPDATE state.hyperparams h SET scope = CASE
    WHEN EXISTS (SELECT 1 FROM state.subnet_hyperparams p WHERE p.param = h.id)
        THEN 'hyperparameter'
    ELSE 'storage'
END;

DO $$
DECLARE
    shared text;
BEGIN
    SELECT string_agg(h.name, ', ' ORDER BY h.name) INTO shared
    FROM state.hyperparams h
    WHERE h.scope = 'hyperparameter' AND (
        EXISTS (SELECT 1 FROM state.chain_params p WHERE p.param = h.id)
        OR EXISTS (SELECT 1 FROM state.subnet_account_epochs e WHERE e.item = h.id)
    );
    IF shared IS NOT NULL THEN
        RAISE EXCEPTION 'parameter % is named by both the subnet hyperparameter log and a storage log', shared;
    END IF;
END
$$;

ALTER TABLE state.hyperparams ALTER COLUMN scope SET NOT NULL;
ALTER TABLE state.hyperparams ADD CONSTRAINT hyperparams_scope_check
    CHECK (scope IN ('hyperparameter', 'storage'));
ALTER TABLE state.hyperparams DROP CONSTRAINT hyperparams_name_key;
ALTER TABLE state.hyperparams ADD CONSTRAINT hyperparams_scope_name_key UNIQUE (scope, name);
