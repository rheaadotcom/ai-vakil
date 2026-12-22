-- name: match-document-chunks-with-threshold
-- Description: Retrieve document chunks similar to a query embedding, optionally filtered by a minimum similarity threshold.
-- Uses the existing ivfflat index with vector_l2_ops distance operator (<->).
-- similarity = 1 / (1 + l2_distance) is the conversion used in the API layer.
-- The threshold is specified as an L2 distance maximum inside PostgreSQL.
-- result_count is enforced to be between 1 and 10 inclusive.

create or replace function match_document_chunks_with_threshold(
  query_embedding vector(1536),
  result_count integer default 5,
  document_ids uuid[] default null,
  similarity_threshold float default null
)
returns table (
  chunk_id uuid,
  document_id uuid,
  content text,
  page_number integer,
  l2_distance float,
  similarity float
)
language plpgsql
set search_path = public
as $$
declare
  l2_threshold float;
  effective_result_count integer;
begin
  -- Validate result_count: must be between 1 and 10 inclusive.
  -- If an invalid value is passed, clamp it to the nearest valid bound.
  if result_count < 1 then
    effective_result_count := 1;
  elsif result_count > 10 then
    effective_result_count := 10;
  else
    effective_result_count := result_count;
  end if;

  -- Convert similarity threshold (0-1) to L2 distance maximum.
  -- similarity = 1 / (1 + l2_distance)  =>  l2_distance = (1 / similarity) - 1
  -- We filter for chunks where l2_distance <= threshold, i.e. similarity >= requested threshold.
  if similarity_threshold is not null and (similarity_threshold <= 0 or similarity_threshold > 1) then
    -- Invalid threshold – return empty result set.
    return query
    select
      dc.id as chunk_id,
      dc.document_id as document_id,
      dc.content as content,
      dc.page_number as page_number,
      null::float as l2_distance,
      null::float as similarity
    where false;
  end if;

  -- Compute L2 distance threshold if a similarity threshold was provided.
  -- similarity in (0,1] maps to l2_distance in [0,inf).
  --   similarity = 1 / (1 + l2_distance)
  --   l2_distance = (1 / similarity) - 1
  if similarity_threshold is not null then
    l2_threshold := (1 / similarity_threshold) - 1;
  else
    l2_threshold := null;
  end if;

  return query
  select
    dc.id as chunk_id,
    dc.document_id as document_id,
    dc.content as content,
    dc.page_number as page_number,
    de.embedding <-> query_embedding as l2_distance,
    -- similarity computed here for convenience; the API layer may recompute.
    1 / (1 + (de.embedding <-> query_embedding)) as similarity
  from document_embeddings de
  join document_chunks dc on dc.id = de.document_chunk_id
  join documents d on d.id = dc.document_id
  -- Document‑ID filter (when supplied).
  where (document_ids is null or d.id = any(document_ids))
  -- Similarity‑threshold filter (applied inside PostgreSQL).
  and (similarity_threshold is null or (de.embedding <-> query_embedding) <= l2_threshold)
  order by de.embedding <-> query_embedding
  limit effective_result_count;
end;
$$;