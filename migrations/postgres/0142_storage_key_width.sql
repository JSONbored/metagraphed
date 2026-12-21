-- AuthorityAccount and AuthorKeys can carry a 1,332-byte suffix. Keep
-- the complete bytes in the ordered indexes. The old check proves that
-- all existing rows already satisfy this wider bound, so enforce it on
-- writes without scanning the table under the schema lock.
ALTER TABLE state.storage_values
    DROP CONSTRAINT storage_values_key_check,
    ADD CONSTRAINT storage_values_key_check CHECK (octet_length(key) <= 2048) NOT VALID;
