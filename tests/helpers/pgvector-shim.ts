/**
 * The part of pgvector the semantic index uses (migration 0069 and
 * src/semantic-index-pg.ts), in plain SQL for PGlite, which ships no vector
 * extension: the type as a domain over real[], its dimension count, and its
 * cosine distance (NaN for a zero vector, the similarity held to [-1, 1]).
 *
 * The in-process suite runs the real migration and reader over it. The
 * extension itself is exercised by the pgvector job of the PostgreSQL runtime
 * workflow (tests/*.pgvector.ts), on the release the fleet's database builds.
 */
export const PGVECTOR_SHIM = `
CREATE DOMAIN public.vector AS real[];
CREATE FUNCTION public.vector_dims(public.vector) RETURNS integer
  LANGUAGE sql IMMUTABLE STRICT AS 'SELECT array_length($1::real[], 1)';
CREATE FUNCTION public.cosine_distance(public.vector, public.vector)
  RETURNS double precision LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE WHEN na = 0 OR nb = 0 THEN 'NaN'::double precision
    ELSE 1 - greatest(-1::double precision, least(1::double precision, dot / sqrt(na * nb))) END
  FROM (SELECT sum(a::double precision * b::double precision) AS dot,
      sum(a::double precision * a::double precision) AS na,
      sum(b::double precision * b::double precision) AS nb
    FROM unnest($1::real[], $2::real[]) AS t(a, b)) s
$$;`;
