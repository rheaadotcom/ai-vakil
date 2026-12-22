-- name: match-document-chunks
-- Description: Retrieve the most similar document chunks to a query embedding.
-- Uses the existing ivfflat index with vector_l2_ops distance operator (<->).
-- Returns L2 distance; similarity conversion is handled in the API layer.
-- Optional document_ids filter: when supplied, only chunks from those documents (owned by the authenticated user) are returned.

create or replace function match_document_chunks(
  query_embedding vector(1536),
  result_count integer default 5,
  document_ids uuid[] default null
)
returns table (
  chunk_id uuid,
  document_id uuid,
  content text,
  page_number integer,
  l2_distance float
)
language plpgsql
set search_path = public
as $$
begin
  return query
  select
    dc.id as chunk_id,
    dc.document_id as document_id,
    dc.content as content,
    dc.page_number as page_number,
    de.embedding <-> query_embedding as l2_distance
  from document_embeddings de
  join document_chunks dc on dc.id = de.document_chunk_id
  join documents d on d.id = dc.document_id
  -- Filter by document IDs when supplied; RLS on documents will further restrict to the authenticated user.
  where (document_ids is null or d.id = any(document_ids))
  order by de.embedding <-> query_embedding
  limit result_count;
end;
$$;