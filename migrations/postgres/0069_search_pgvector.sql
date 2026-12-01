-- The registry's semantic index on pgvector. 0029 stored each vector as real[]
-- and scored a query by unnesting every stored vector against it, which costs
-- seconds at the index's cap (10,000 vectors of 768 or 1024 floats). The
-- column becomes pgvector's vector, so a query is ranked by the extension's
-- compiled cosine distance instead. Retrieval stays exact: an index is capped
-- at 10,000 vectors and a query may be scoped by type, so a full ranked scan
-- returns the same ranking 0029's reader did, with no approximate graph to
-- tune or rebuild.
--
-- The extension is created by the deployment as the superuser before this
-- file runs (pgvector is not a trusted extension), in schema public, which no
-- application search_path names: every use below and in the reader is
-- schema-qualified. The stored rows are carried across by pgvector's real[]
-- cast, which refuses a NaN or infinite element as 0029's check did.
DO $$
BEGIN
  IF to_regtype('public.vector') IS NULL THEN
    RAISE EXCEPTION 'semantic index: the vector extension is not installed in schema public';
  END IF;
END $$;

ALTER TABLE search.vectors DROP COLUMN norm;
ALTER TABLE search.vectors DROP CONSTRAINT vectors_embedding_check;
ALTER TABLE search.vectors
  ALTER COLUMN embedding TYPE public.vector USING embedding::public.vector;
ALTER TABLE search.vectors ADD CONSTRAINT vectors_embedding_check
  CHECK (public.vector_dims(embedding) BETWEEN 1 AND 4096);
DROP FUNCTION search.vector_valid(real[]);
DROP FUNCTION search.vector_norm(real[]);

CREATE OR REPLACE FUNCTION search.validate_entry() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, search, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.index_name <> OLD.index_name OR NEW.id <> OLD.id) THEN
    RAISE EXCEPTION 'Semantic vector identity is immutable';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM search.indexes i WHERE i.name = NEW.index_name
    AND i.dimensions = public.vector_dims(NEW.embedding)) THEN
    RAISE EXCEPTION 'Semantic vector dimensions differ from its index';
  END IF;
  RETURN NEW;
END;
$$;
