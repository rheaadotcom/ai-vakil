-- Enable pgvector extension
create extension if not exists vector;

-- Create document_embeddings table
create table if not exists document_embeddings (
  id uuid primary key default gen_random_uuid(),
  document_chunk_id uuid unique not null,
  model text not null default 'text-embedding-3-small',
  embedding vector(1536) not null,
  created_at timestamp with time zone default timezone('utc', now())
);

-- Comment for documentation
comment on table document_embeddings is 'Embeddings for document chunks, generated using text-embedding-3-small.';

-- Create ivfflat index for vector similarity search
-- (lists tuned; adjust after populating data)
create index if not exists document_embeddings_embedding_idx
  on document_embeddings using ivfflat (embedding vector_l2_ops)
  with (lists = 100);

-- Row-level security
alter table document_embeddings enable row level security;

-- Policy: authenticated users can insert embeddings only for their own document chunks
-- Ownership is established via: document_embeddings.document_chunk_id → document_chunks.id → document_chunks.document_id → documents.user_id
create policy "Users can insert own embeddings"
  on document_embeddings
  for insert
  to authenticated
  with check (exists (
    select 1 from document_chunks dc
    join documents d on d.id = dc.document_id
    where dc.id = document_embeddings.document_chunk_id
    and d.user_id = auth.uid()
  ));

-- Policy: authenticated users can view embeddings for their own document chunks
create policy "Users can view own embeddings"
  on document_embeddings
  for select
  to authenticated
  using (exists (
    select 1 from document_chunks dc
    join documents d on d.id = dc.document_id
    where dc.id = document_embeddings.document_chunk_id
    and d.user_id = auth.uid()
  ));

-- Policy: authenticated users can update their own embeddings only
create policy "Users can update own embeddings"
  on document_embeddings
  for update
  to authenticated
  with check (exists (
    select 1 from document_chunks dc
    join documents d on d.id = dc.document_id
    where dc.id = document_embeddings.document_chunk_id
    and d.user_id = auth.uid()
  ));