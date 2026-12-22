/** Server‑side embedding service for AI‑Vakil.
 * Uses OpenAI's text‑embedding‑3‑small model.
 * The OpenAI API key must never be sent to the browser.
 */
import OpenAI from "openai";
import { createServerSupabaseClient } from "@/lib/supabase/server";

// Guard: ensure we only run on the server (Next.js server‑only)
// This module is imported only from server‑side code or API routes.
if (typeof window !== "undefined") {
  throw new Error("embeddings.ts must be imported on the server only.");
}

/** Initialise the OpenAI client using the secret API key from the environment.
 * The key is read from process.env.OPENAI_API_KEY and is never exposed to the browser.
 */
function getOpenAI(): OpenAI {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY environment variable is not set.");
  }
  return new OpenAI({ apiKey });
}

/** Embed a single text chunk using text‑embedding‑3‑small.
 * Returns the embedding vector as number[]. Throws on empty/invalid input or API errors.
 */
export async function embedChunk(text: string): Promise<number[]> {
  if (typeof text !== "string" || text.trim() === "") {
    throw new Error("embedChunk received an empty or non‑string input.");
  }

  const openai = getOpenAI();
  try {
    const response = await openai.embeddings.create({
      model: "text-embedding-3-small",
      input: text,
    });
    // response.data is an array; for a single input it contains one object
    const embedding = response.data[0]?.embedding;
    if (!Array.isArray(embedding)) {
      throw new Error("Unexpected embedding response format.");
    }
    return embedding;
  } catch (err: unknown) {
    // Type‑narrow to access OpenAI‑specific properties
    const error = err as { status?: number; message?: string } | Error;
    // Translate known OpenAI errors
    if ((error as { status?: number }).status === 429) {
      // Rate limit – re‑throw with a clear message; caller can implement retry
      throw new Error("OpenAI rate limit exceeded. Please retry after a backoff.");
    }
    if (error.message?.includes("max_tokens") || error.message?.includes("context")) {
      throw new Error(`Embedding input too long or contains disallowed content: ${error.message}`);
    }
    throw new Error(`Failed to generate embedding: ${error.message}`);
  }
}

/** Embed a query string using text‑embedding‑3‑small.
 * Reuses the same model and dimension configuration as embedChunk.
 * Validates empty input and dimension of the returned vector.
 * Keeps OPENAI_API_KEY server‑side only.
 */
export async function embedQuery(question: string): Promise<number[]> {
  if (typeof question !== "string" || question.trim() === "") {
    throw new Error("embedQuery received an empty or non‑string input.");
  }

  const openai = getOpenAI();
  try {
    const response = await openai.embeddings.create({
      model: "text-embedding-3-small",
      input: question,
    });
    const embedding = response.data[0]?.embedding;
    if (!Array.isArray(embedding)) {
      throw new Error("Unexpected embedding response format.");
    }
    if (embedding.length !== 1536) {
      throw new Error(`Embedding dimension expected 1536, got ${embedding.length}`);
    }
    return embedding;
  } catch (err: unknown) {
    // Type‑narrow to access OpenAI‑specific properties
    const error = err as { status?: number; message?: string } | Error;
    // Translate known OpenAI errors
    if ((error as { status?: number }).status === 429) {
      // Rate limit – re‑throw with a clear message; caller can implement retry
      throw new Error("OpenAI rate limit exceeded. Please retry after a backoff.");
    }
    if (error.message?.includes("max_tokens") || error.message?.includes("context")) {
      throw new Error(`Embedding input too long or contains disallowed content: ${error.message}`);
    }
    throw new Error(`Failed to generate embedding: ${error.message}`);
  }
}

/** Interface describing a chunk record that already exists in the database. */
export interface ChunkRecord {
  id: string; // uuid as string
  user_id: string; // uuid as string
  content: string; // the chunk text (optional, not stored in embeddings table)
}

/** Upsert (insert or update) an embedding for a document chunk.
 * Uses the Supabase server client so the API key stays on the server.
 *
 * @param documentChunkId The UUID of the document_chunk (must already exist and belong to the user).
 * @param embedding The 1536‑dimension embedding vector.
 * @param model Optional model name; defaults to "text-embedding-3-small".
 */
export async function storeEmbedding(
  documentChunkId: string,
  embedding: number[],
  model?: string,
): Promise<void> {
  if (typeof documentChunkId !== "string" || documentChunkId.trim() === "") {
    throw new Error("documentChunkId must be a non‑empty string.");
  }
  if (!Array.isArray(embedding) || embedding.length !== 1536) {
    throw new Error("embedding must be a 1536‑dimensional vector.");
  }
  const effectiveModel = model || "text-embedding-3-small";

  const supabase = await createServerSupabaseClient();

  const { error } = await supabase.from("document_embeddings").upsert(
    {
      document_chunk_id: documentChunkId,
      model: effectiveModel,
      embedding: embedding, // supabase‑js will serialize the vector column
      created_at: new Date().toISOString(),
    },
    {
      onConflict: "document_chunk_id",
    }
  );

  if (error) {
    throw new Error(`Failed to store embedding: ${error.message}`);
  }
}

/** Fetch all document chunks for the current user that do NOT yet have an embedding.
 * This function is intended for use by the batch embedding script.
 *
 * @returns An array of { id, content } objects for chunks missing embeddings.
 */
export async function fetchChunksMissingEmbeddings(): Promise<
  Array<{ id: string; content: string }>
> {
  const supabase = await createServerSupabaseClient();

  // First, get all chunks for the authenticated user.
  // Assuming a table called document_chunks exists with columns: id, user_id, content.
  const { data, error } = await supabase
    .from("document_chunks")
    .select("id, content")
    .eq(
      "user_id",
      (await supabase.auth.getUser()).data.user?.id
    ); // simple placeholder; real usage may differ

  if (error) {
    throw new Error(`Failed to fetch document chunks: ${error.message}`);
  }

  if (!data) {
    return [];
  }

  // Now fetch which chunk_ids already have embeddings.
  const { data: existing } = await supabase
    .from("document_embeddings")
    .select("document_chunk_id");

  const embeddedIds = new Set<
    string
  >(existing?.map((r: { document_chunk_id: string }) => r.document_chunk_id) ?? []);

  // Return only chunks not yet embedded.
  return data
    .filter((chunk: { id: string; content: string }) => !embeddedIds.has(chunk.id))
    .map((chunk: { id: string; content: string }) => ({
      id: chunk.id,
      content: chunk.content,
    }));
}

/** No‑op helper to verify that the embedding dimension is correct.
 * Can be used in tests.
 */
export function verifyEmbeddingDimension(embedding: number[]): asserts embedding is number[] {
  if (!Array.isArray(embedding) || embedding.length !== 1536) {
    throw new Error("Embedding must be a 1536‑dimensional vector.");
  }
}