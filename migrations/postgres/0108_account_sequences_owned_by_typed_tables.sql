-- The account id sequences move to the typed tables (0083), so the old D1-
-- shaped tables can later be dropped without taking the sequences sign-ups
-- and blocks allocate from.
--
-- 0010 made app.rpc_accounts_id_seq, app.github_accounts_id_seq and
-- app.api_key_blocks_id_seq IDENTITY sequences of the old tables' id columns,
-- and 0083 had the typed tables share them: src/account-users-pg.ts allocates
-- a user's id with nextval('app.rpc_accounts_id_seq') or
-- nextval('app.github_accounts_id_seq') by name, and app.user_blocks.id
-- defaults to nextval('app.api_key_blocks_id_seq'). An identity sequence
-- cannot be given another owner (ALTER SEQUENCE ... OWNED BY refuses it) and
-- goes with its table, so each is replaced instead:
--
--   * the identity sequence is renamed <table>_identity_seq and stays its old
--     table's, which nothing allocates from any more (every old-table insert
--     since 0083 is a mirror that carries its id);
--   * a plain sequence takes the name the application allocates by, OWNED BY
--     the typed table's id column, and continues exactly where the identity
--     sequence stood (its last_value and is_called), so no id is reused and
--     none is skipped;
--   * app.user_blocks.id defaults to the new block sequence.
--
-- The tables are locked first, so no allocation lands between the read of a
-- sequence's position and its successor taking over. The serving role's grant
-- follows by ownership: serving_grants.sql grants every sequence owned by
-- app.users and app.user_blocks.
SET LOCAL lock_timeout = '10s';

LOCK TABLE app.users, app.user_blocks, app.rpc_accounts, app.github_accounts,
    app.api_key_blocks IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
  moved record;
  position bigint;
  called boolean;
BEGIN
  FOR moved IN SELECT * FROM (VALUES
    ('rpc_accounts', 'users'),
    ('github_accounts', 'users'),
    ('api_key_blocks', 'user_blocks')
  ) AS sequences(old_table, typed_table) LOOP
    IF pg_catalog.pg_get_serial_sequence(format('app.%I', moved.old_table), 'id')
       IS DISTINCT FROM format('app.%I', moved.old_table || '_id_seq') THEN
      RAISE EXCEPTION 'app.%_id_seq is not app.%''s identity sequence', moved.old_table, moved.old_table
        USING ERRCODE = '55000';
    END IF;
    EXECUTE format('SELECT last_value, is_called FROM app.%I', moved.old_table || '_id_seq')
      INTO position, called;
    EXECUTE format('ALTER SEQUENCE app.%I RENAME TO %I',
      moved.old_table || '_id_seq', moved.old_table || '_identity_seq');
    EXECUTE format('CREATE SEQUENCE app.%I AS bigint OWNED BY app.%I.id',
      moved.old_table || '_id_seq', moved.typed_table);
    PERFORM pg_catalog.setval(format('app.%I', moved.old_table || '_id_seq')::regclass,
      position, called);
  END LOOP;
END;
$$;

ALTER TABLE app.user_blocks ALTER COLUMN id SET DEFAULT nextval('app.api_key_blocks_id_seq');
