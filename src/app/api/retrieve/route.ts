import { NextResponse } from "next/server";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { embedQuery } from "@/lib/embeddings";

// Runtime configuration: similarity threshold used when the client does not supply one.
// Defaults to 0.5 if the environment variable is absent or invalid.
// This value is never sent to the client; it only applies when threshold is omitted from the request.
function getDefaultSimilarityThreshold(): number {
  const env = process.env.RAG_SIMILARITY_THRESHOLD;
  if (env === undefined || env === null || env === "") {
    return 0.5; // heuristic default
  }
  const parsed = Number(env);
  if (Number.isNaN(parsed) || parsed <= 0 || parsed > 1) {
    // Invalid configuration – treat as if the variable is absent, using the heuristic default.
    // We log the error server-side only; the value never leaves the process.
    console.error(`[RAG] Invalid RAG_SIMILARITY_THRESHOLD value: "${env}". Using default 0.5.`);
    return 0.5;
  }
  return parsed;
}

type RetrieveBody = {
  question: string;
  /** Optional list of document UUIDs to limit the search to. Each must belong to the authenticated user. */
  documentIds?: string[];
  /** Optional similarity threshold in range (0, 1].
   *  When omitted, the server-side default from RAG_SIMILARITY_THRESHOLD is used.
   *  Invalid values (missing, zero, negative, >1, non-numeric) cause HTTP 400. */
  threshold?: number;
  /** requested number of results. Default 5 when omitted.
   * Accept only integer values from 1 to 10.
   * Return HTTP 400 for values below 1, above 10, non-integers, or invalid types. Do not clamp. */
  resultCount?: number;
};

type SearchResult = {
  chunkId: string;
  documentId: string;
  content: string;
  pageNumber: number | null;
  similarity: number;
};

type RpcRow = {
  chunk_id: string;
  document_id: string;
  content: string;
  page_number: number | null;
  l2_distance: number;
  similarity: number;
};

export async function POST(request: Request) {
  try {
    // Authenticate using the existing server-side supabase client
    const supabase = await createServerSupabaseClient();

    // Get the authenticated user
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json(
        { success: false, error: "Unauthenticated" },
        { status: 401 }
      );
    }

    // Parse request body
    let body: RetrieveBody;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { success: false, error: "Invalid JSON body" },
        { status: 400 }
      );
    }

    const { question, documentIds, threshold, resultCount } = body;

    // ---- Validate question ----
    if (!question || typeof question !== "string") {
      return NextResponse.json(
        { success: false, error: "Missing or invalid 'question' field" },
        { status: 400 }
      );
    }

    // Trim question
    const cleanQuestion = question.trim();
    if (cleanQuestion === "") {
      return NextResponse.json(
        { success: false, error: "Question cannot be empty" },
        { status: 400 }
      );
    }

    // ---- Validate documentIds if supplied ----
    if (documentIds && !Array.isArray(documentIds)) {
      return NextResponse.json(
        { success: false, error: "'documentIds' must be an array of strings" },
        { status: 400 }
      );
    }

    // When documentIds are supplied, validate that every requested document belongs to the authenticated user
    if (documentIds) {
      const { data: docs } = await supabase
        .from("documents")
        .select("id")
        .in("id", documentIds)
        .eq("user_id", user.id);

      const docIdSet = new Set(
        (docs as Array<{ id: string }> | null)?.map((d: { id: string }) => d.id) ?? []
      );

      for (const id of documentIds) {
        if (!docIdSet.has(id)) {
          return NextResponse.json(
            {
              success: false,
              error: `Document ID ${id} does not belong to the authenticated user`,
            },
            { status: 403 }
          );
        }
      }
    }

    // ---- Generate query embedding ----
    let embedding: number[];
    try {
      embedding = await embedQuery(cleanQuestion);
    } catch {
      return NextResponse.json(
        { success: false, error: "Failed to generate query embedding" },
        { status: 500 }
      );
    }

    // ---- Validate and resolve similarity threshold ----
    // Missing threshold: use server-side default (RAG_SIMILARITY_THRESHOLD, default 0.5).
    // Valid threshold: accept values in (0, 1].
    // Zero, negative, >1, strings, NaN, non-numeric: return HTTP 400.
    let thresholdParam: number | null = null;
    if (threshold !== undefined) {
      if (typeof threshold !== "number") {
        // Non-numeric payload – 400
        return NextResponse.json(
          { success: false, error: "'threshold' must be a number in (0, 1]" },
          { status: 400 }
        );
      }
      if (threshold <= 0 || threshold > 1) {
        // Out-of-range numeric value – 400, never silently fall back.
        return NextResponse.json(
          { success: false, error: "'threshold' must be a number in (0, 1]" },
          { status: 400 }
        );
      }
      thresholdParam = threshold;
    } else {
      // No threshold supplied – use the server-side default.
      // The default is read once at the start of the request; it does not count as a client-supplied threshold.
      thresholdParam = getDefaultSimilarityThreshold();
    }

    // ---- Validate resultCount ----
    // Default: 5 when omitted.
    // Accept only integer values from 1 to 10.
    // Return HTTP 400 for values below 1, above 10, non-integers, or invalid types. Do not clamp.
    let resultCountParam = 5; // default when omitted
    if (resultCount !== undefined) {
      if (typeof resultCount !== "number") {
        // Non-numeric payload – 400
        return NextResponse.json(
          { success: false, error: "'resultCount' must be an integer from 1 to 10" },
          { status: 400 }
        );
      }
      // Check that it's an integer (not a float)
      if (!Number.isInteger(resultCount)) {
        return NextResponse.json(
          { success: false, error: "'resultCount' must be an integer from 1 to 10" },
          { status: 400 }
        );
      }
      if (resultCount < 1 || resultCount > 10) {
        // Out-of-range integer – 400, never clamp
        return NextResponse.json(
          { success: false, error: "'resultCount' must be an integer from 1 to 10" },
          { status: 400 }
        );
      }
      resultCountParam = resultCount;
    } else {
      // Use default 5 when omitted
      resultCountParam = 5;
    }

    // ---- Determine the document_ids parameter for the RPC ----
    const documentIdsParam: unknown =
      documentIds && documentIds.length > 0 ? documentIds : null;

    // ---- Execute similarity search via Supabase RPC ----
    let results: SearchResult[] = [];

    try {
      const {
        data,
        error,
      } = await supabase.rpc("match_document_chunks_with_threshold", {
        query_embedding: embedding,
        result_count: resultCountParam,
        document_ids: documentIdsParam,
        similarity_threshold: thresholdParam,
      });

      if (error) {
        console.error("RPC error:", error);
        return NextResponse.json(
          { success: false, error: "Database search error" },
          { status: 500 }
        );
      }

      // data is an array of { chunk_id, document_id, content, page_number, l2_distance, similarity }
      if (data && Array.isArray(data)) {
        results = (data as Array<RpcRow>).map((row) => ({
          chunkId: row.chunk_id,
          documentId: row.document_id,
          content: row.content,
          pageNumber: row.page_number ?? null,
          similarity: Math.min(row.similarity ?? 1, 1),
        }));
      }
    } catch (err) {
      console.error("Search error:", err);
      return NextResponse.json(
        { success: false, error: "Failed to perform similarity search" },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      results,
      count: results.length,
    });
  } catch (_err) {
    console.error("Unexpected error:", _err);
    return NextResponse.json(
      { success: false, error: "Internal server error" },
      { status: 500 }
    );
  }
}