/**
 * Server‑side batch embedding script for AI‑Vakil.
 *
 * Usage (run via `npx ts-node scripts/batch-embed.ts` or add to package.json scripts):
 *   npx ts-node scripts/batch-embed.ts
 *
 * The script:
 *   1. Fetches document chunks that lack embeddings.
 *   2. Processes them in configurable batches.
 *   3. Generates embeddings with text‑embedding‑3‑small.
 *   4. Stores each embedding in Supabase.
 *   5. Logs progress and handles errors/retries.
 *
 * Important: This script must be executed on the server (e.g., locally or in a CI job)
 * and should NOT be run in the browser.
 */

import { fetchChunksMissingEmbeddings, storeEmbedding, embedChunk, verifyEmbeddingDimension } from "@/lib/embeddings";

// Configuration
const BATCH_SIZE = Number(process.env.EMBED_BATCH_SIZE) || 10; // number of chunks per embedding round
const MAX_RETRIES = Number(process.env.EMBED_MAX_RETRIES) || 3;

async function main() {
  console.log("🚀 Starting batch embedding process...");

  // Ensure OpenAI key is available
  if (!process.env.OPENAI_API_KEY) {
    console.error("❌ OPENAI_API_KEY environment variable is not set. Exiting.");
    process.exit(1);
  }

  // Fetch chunks missing embeddings
  let chunks;
  try {
    chunks = await fetchChunksMissingEmbeddings();
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("❌ Failed to fetch chunks missing embeddings:", message);
    process.exit(1);
  }

  if (chunks.length === 0) {
    console.log("✅ No chunks missing embeddings. All done.");
    process.exit(0);
  }

  console.log(`📦 Found ${chunks.length} chunks without embeddings.`);

  let processed = 0;
  let succeeded = 0;
  let failed = 0;

  while (processed < chunks.length) {
    const batch = chunks.slice(processed, processed + BATCH_SIZE);
    console.log(`🔄 Processing batch ${Math.floor(processed / BATCH_SIZE) + 1} (${batch.length} chunks)...`);

    for (const chunk of batch) {
      let retryCount = 0;
      let embedded = false;

      while (retryCount < MAX_RETRIES && !embedded) {
        try {
          // Generate embedding
          const embedding = await embedChunk(chunk.content);
          verifyEmbeddingDimension(embedding);

          // Store in DB
          await storeEmbedding(chunk.id, embedding);

          embedded = true;
          succeeded++;
        } catch (err: unknown) {
          retryCount++;
          const message = err instanceof Error ? err.message : String(err);
          const isRateLimit = message?.includes("rate limit");
          console.error(
            `⚠️ Chunk ${chunk.id} error (attempt ${retryCount}/${MAX_RETRIES}): ${message}`,
          );

          if (isRateLimit && retryCount < MAX_RETRIES) {
            // Simple exponential backoff
            const waitMs = 1000 * Math.pow(2, retryCount);
            console.log(`   → Waiting ${waitMs}ms before retry...`);
            await new Promise((r) => setTimeout(r, waitMs));
            continue;
          }

          // Permanent failure or exhausted retries
          failed++;
          // Continue to next chunk
          break;
        }
      }
    }

    processed += BATCH_SIZE;
    console.log(`📈 Progress: ${processed}/${chunks.length} processed, ${succeeded} succeeded, ${failed} failed.`);
  }

  console.log("✅ Batch embedding complete.");
  console.log(`   Total chunks: ${chunks.length}`);
  console.log(`   Succeeded: ${succeeded}`);
  console.log(`   Failed: ${failed}`);
}

// Run main and exit on unhandled rejection
main().catch((err) => {
  console.error("❌ Unhandled error in batch-embed:", err);
  process.exit(1);
});
