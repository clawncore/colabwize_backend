import { OpenAIEmbeddings } from "@langchain/openai";
import { Document } from "@langchain/core/documents";
import { prisma } from "../lib/prisma";
import { SecretsService } from "./secrets-service";

const EMBEDDING_MODEL = "text-embedding-3-small";

/** Documents whose chunks are known to use EMBEDDING_MODEL in this process. */
const verifiedDocuments = new Set<string>();

const KEYWORD_STOP_WORDS = new Set([
  "about", "also", "and", "are", "been", "but", "can", "could", "did", "does", "for", "from",
  "had", "has", "have", "how", "into", "its", "may", "might", "not", "our", "paper", "should",
  "that", "the", "their", "them", "there", "these", "they", "this", "those", "was", "were",
  "what", "when", "where", "which", "who", "why", "will", "with", "would", "you", "your",
]);

/** Plain lowercase terms safe to join into a to_tsquery OR expression. */
export function keywordTerms(query: string): string[] {
  const words = query.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? [];
  return [...new Set(words.filter((w) => !KEYWORD_STOP_WORDS.has(w)))].slice(0, 12);
}

/** Bibliography chunks match almost any query on keywords but rarely answer anything. */
export function looksLikeReferenceList(content: string): boolean {
  const markers = content.match(/PMID|dx\.doi\.org|doi:\s*10\.|\bet al\.,?\s*\d{4}|\[\d{1,3}\]\s*$/gim) ?? [];
  return markers.length >= 3;
}

export class VectorStoreService {
  /**
   * Stores documents in the vector store using direct Prisma inserts.
   * @param documents The documents to store.
   */
  static async storeDocuments(documents: Document[]): Promise<void> {
    const apiKey = await SecretsService.getOpenAiApiKey();
    if (!apiKey) {
      throw new Error("OPENAI_API_KEY not configured");
    }

    const embeddings = new OpenAIEmbeddings({
      openAIApiKey: apiKey,
      modelName: "text-embedding-3-small",
    });

    console.log(`Storing ${documents.length} documents...`);

    for (const doc of documents) {
      try {
        // Generate embedding for the document
        console.log("Generating embedding for document...");
        const embedding = await embeddings.embedQuery(doc.pageContent);
        console.log("Embedding generated, length:", embedding.length);

        // Insert directly using Prisma raw SQL to insert into documents table
        console.log("Inserting into database...");
        await prisma.$executeRawUnsafe(
          `INSERT INTO documents (content, metadata, embedding) VALUES ($1, $2::jsonb, $3::vector)`,
          doc.pageContent,
          JSON.stringify({ ...doc.metadata, embeddingModel: EMBEDDING_MODEL }),
          `[${embedding.join(",")}]`, // Convert array to PostgreSQL vector format
        );
        console.log("Document inserted successfully");
      } catch (error) {
        console.error("Error storing document:", error);
        throw error;
      }
    }

    console.log("All documents stored successfully");
  }

  /**
   * Searches for similar documents based on a query.
   * @param query The search query.
   * @param filter Optional metadata filter. MUST include userId for tenant isolation.
   * @returns Array of matching documents with scores.
   */
  static async search(
    query: string,
    filter?: any,
    k: number = 5,
  ): Promise<Document[]> {
    const apiKey = await SecretsService.getOpenAiApiKey();
    if (!apiKey) {
      throw new Error("OPENAI_API_KEY not configured");
    }

    // Enforce tenant isolation: filter must include userId
    if (!filter || !filter.userId) {
      throw new Error("VectorStoreService.search requires filter.userId for tenant isolation");
    }

    const embeddings = new OpenAIEmbeddings({
      openAIApiKey: apiKey,
      modelName: "text-embedding-3-small", // Ensure consistent model
    });

    // Generate embedding for the query
    const queryEmbedding = await embeddings.embedQuery(query);
    const vectorString = `[${queryEmbedding.join(",")}]`;

    // Construct metadata filter query with mandatory userId scoping
    const combinedFilter = {
      ...filter,
      userId: filter.userId, // Ensure userId is always present
    };

    const results = await prisma.$queryRaw`
      SELECT id, content, metadata, 1 - (embedding <=> ${vectorString}::vector) as similarity
      FROM documents
      WHERE 1 - (embedding <=> ${vectorString}::vector) > 0.5
      AND metadata @> ${JSON.stringify(combinedFilter)}::jsonb
      ORDER BY similarity DESC
      LIMIT ${k}
    `;

    // Convert results to Document format
    // F-22/F-31: Row type from $queryRaw — content and metadata are text/jsonb columns.
    return (results as Array<{ content: string; metadata: Record<string, unknown> }>).map(
      (row) =>
        new Document({
          pageContent: row.content,
          metadata: row.metadata,
        }),
    );
  }

  /**
   * Retrieves the best-matching passages for a specific uploaded PDF, plus the opening
   * section for document framing, without dropping broad analytical queries below 0.5.
   */
  static async searchDocumentPassages(
    documentId: string,
    userId: string,
    query: string,
    k: number = 6,
  ): Promise<Array<{ id: number | string; content: string; similarity: number; metadata: Record<string, unknown> }>> {
    return this.searchDocumentPassagesMulti(documentId, userId, [query], k, k);
  }
  /**
   * Older uploads were embedded with text-embedding-ada-002, whose vectors are meaningless next to
   * text-embedding-3-small queries. Re-embed any chunk of this document not tagged with the current
   * model, once.
   */
  static async ensureCurrentEmbeddings(documentId: string, userId: string): Promise<number> {
    if (verifiedDocuments.has(documentId)) return 0;

    const filterJson = JSON.stringify({ documentId, userId });
    const modelTag = JSON.stringify({ embeddingModel: EMBEDDING_MODEL });
    const stale = (await prisma.$queryRaw`
      SELECT id, content FROM documents
      WHERE metadata @> ${filterJson}::jsonb AND NOT (metadata @> ${modelTag}::jsonb)
      ORDER BY id ASC
    `) as Array<{ id: number | string; content: string }>;

    if (stale.length > 0) {
      const apiKey = await SecretsService.getOpenAiApiKey();
      if (!apiKey) throw new Error("OPENAI_API_KEY not configured");
      const embeddings = new OpenAIEmbeddings({ openAIApiKey: apiKey, modelName: EMBEDDING_MODEL });

      for (let i = 0; i < stale.length; i += 64) {
        const batch = stale.slice(i, i + 64);
        const vectors = await embeddings.embedDocuments(batch.map((row) => row.content));
        await Promise.all(
          batch.map((row, j) =>
            prisma.$executeRawUnsafe(
              `UPDATE documents SET embedding = $1::vector, metadata = metadata || $2::jsonb WHERE id = $3`,
              `[${vectors[j].join(",")}]`,
              modelTag,
              row.id,
            ),
          ),
        );
      }
    }

    verifiedDocuments.add(documentId);
    return stale.length;
  }

  /**
   * Hybrid retrieval for one uploaded PDF. Each query runs both a vector search and a Postgres
   * full-text search; results are fused by reciprocal rank, reference-list chunks are pushed down,
   * and the opening chunks are kept for framing.
   */
  static async searchDocumentPassagesMulti(
    documentId: string,
    userId: string,
    queries: string[],
    perQuery: number = 5,
    maxTotal: number = 10,
  ): Promise<Array<{ id: number | string; content: string; similarity: number; metadata: Record<string, unknown> }>> {
    const cleaned = [...new Set(queries.map((q) => q.trim()).filter(Boolean))].slice(0, 4);
    if (cleaned.length === 0) return [];

    const apiKey = await SecretsService.getOpenAiApiKey();
    if (!apiKey) {
      throw new Error("OPENAI_API_KEY not configured");
    }

    try {
      await this.ensureCurrentEmbeddings(documentId, userId);
    } catch (error) {
      console.error("Re-embedding stale chunks failed; keyword search still applies:", error);
    }

    const embeddings = new OpenAIEmbeddings({ openAIApiKey: apiKey, modelName: EMBEDDING_MODEL });
    const vectors = await embeddings.embedDocuments(cleaned);
    const filterJson = JSON.stringify({ documentId, userId });

    type Row = { id: number | string; content: string; similarity: number; metadata: Record<string, unknown> };
    const depth = Math.max(perQuery * 2, 8);

    const semanticLists = await Promise.all(
      vectors.map(async (vector) => {
        const vectorString = `[${vector.join(",")}]`;
        return (await prisma.$queryRaw`
          SELECT id, content, metadata, 1 - (embedding <=> ${vectorString}::vector) as similarity
          FROM documents
          WHERE metadata @> ${filterJson}::jsonb
          ORDER BY similarity DESC
          LIMIT ${depth}
        `) as Row[];
      }),
    );

    const keywordLists = await Promise.all(
      cleaned.map(async (query) => {
        const terms = keywordTerms(query);
        if (terms.length === 0) return [] as Row[];
        const tsQuery = terms.join(" | ");
        try {
          return (await prisma.$queryRaw`
            SELECT id, content, metadata, ts_rank_cd(to_tsvector('english', content), to_tsquery('english', ${tsQuery})) as similarity
            FROM documents
            WHERE metadata @> ${filterJson}::jsonb
              AND to_tsvector('english', content) @@ to_tsquery('english', ${tsQuery})
            ORDER BY similarity DESC
            LIMIT ${depth}
          `) as Row[];
        } catch {
          return [] as Row[];
        }
      }),
    );

    const fused = new Map<string, { row: Row; score: number; similarity: number }>();
    const addList = (rows: Row[], semantic: boolean) => {
      rows.forEach((row, rank) => {
        const key = String(row.id);
        const entry = fused.get(key) ?? { row, score: 0, similarity: 0 };
        entry.score += 1 / (60 + rank);
        if (semantic) entry.similarity = Math.max(entry.similarity, Number(row.similarity) || 0);
        fused.set(key, entry);
      });
    };
    semanticLists.forEach((rows) => addList(rows, true));
    keywordLists.forEach((rows) => addList(rows, false));

    for (const entry of fused.values()) {
      if (looksLikeReferenceList(entry.row.content)) entry.score *= 0.35;
    }

    const ranked: Row[] = [...fused.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, maxTotal)
      .map(({ row, similarity }) => ({ ...row, similarity }));

    const openingRows = (await prisma.$queryRaw`
      SELECT id, content, metadata, 0.4::float8 as similarity
      FROM documents
      WHERE metadata @> ${filterJson}::jsonb
      ORDER BY id ASC
      LIMIT 2
    `) as Row[];
    const seen = new Set(ranked.map((r) => String(r.id)));
    for (const row of openingRows) {
      if (!seen.has(String(row.id))) {
        seen.add(String(row.id));
        ranked.push(row);
      }
    }

    return ranked.map((row) => ({
      id: row.id,
      content: row.content,
      similarity: Number(row.similarity) || 0,
      metadata: row.metadata || {},
    }));
  }

  /**
   * Generates an embedding for a given text.
   * Centralized method to ensure consistency and single configuration.
   * @param text The text to generate an embedding for.
   * @returns The embedding vector.
   */
  static async generateEmbedding(text: string): Promise<number[]> {
    const apiKey = await SecretsService.getOpenAiApiKey();
    if (!apiKey) {
      throw new Error("OPENAI_API_KEY not configured");
    }

    const embeddings = new OpenAIEmbeddings({
      openAIApiKey: apiKey,
      modelName: "text-embedding-3-small", // Explicitly set model for consistency
    });

    return await embeddings.embedQuery(text);
  }

  /**
   * Stores project content in the vector store.
   * @param projectId The ID of the project
   * @param userId The ID of the user who owns the project
   * @param content The project content (JSON or HTML string)
   */
  static async storeProjectContent(
    projectId: string,
    userId: string,
    content: any,
  ): Promise<void> {
    const apiKey = await SecretsService.getOpenAiApiKey();
    if (!apiKey) {
      throw new Error("OPENAI_API_KEY not configured");
    }

    // Extract text from content (handle both JSON and HTML)
    let textContent = "";
    if (typeof content === "string") {
      // HTML string - strip tags for basic text extraction
      textContent = content.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    } else if (content && typeof content === "object") {
      // Tiptap JSON - extract text recursively
      textContent = this.extractTextFromTiptapJSON(content);
    }

    if (!textContent || textContent.length < 50) {
      console.log(`Project ${projectId} content too short, skipping vectorization`);
      return;
    }

    // Split text into chunks
    const { RecursiveCharacterTextSplitter } = await import("@langchain/textsplitters");
    const splitter = new RecursiveCharacterTextSplitter({
      chunkSize: 1000,
      chunkOverlap: 200,
    });

    const chunks = await splitter.splitText(textContent);
    console.log(`Storing ${chunks.length} chunks for project ${projectId}`);

    const embeddings = new OpenAIEmbeddings({
      openAIApiKey: apiKey,
      modelName: "text-embedding-3-small",
    });

    // First, delete any existing vectors for this project
    await prisma.$executeRawUnsafe(
      `DELETE FROM documents WHERE metadata->>'type' = 'project' AND metadata->>'projectId' = $1`,
      projectId,
    );

    // Store each chunk with metadata
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const embedding = await embeddings.embedQuery(chunk);

      const metadata = {
        type: "project",
        projectId,
        userId,
        chunkIndex: i,
        totalChunks: chunks.length,
      };

      await prisma.$executeRawUnsafe(
        `INSERT INTO documents (content, metadata, embedding) VALUES ($1, $2::jsonb, $3::vector)`,
        chunk,
        JSON.stringify({ ...metadata, embeddingModel: EMBEDDING_MODEL }),
        `[${embedding.join(",")}]`,
      );
    }

    console.log(`Project ${projectId} vectorized successfully`);
  }

  /**
   * Searches for relevant content within a specific project.
   * @param projectId The ID of the project to search within
   * @param query The search query
   * @param k Number of results to return (default: 5)
   * @returns Array of relevant document chunks
   */
  static async searchProjectContext(
    projectId: string,
    userId: string,
    query: string,
    k: number = 5,
  ): Promise<Document[]> {
    const filter = {
      type: "project",
      projectId,
      userId,
    };

    return this.search(query, filter, k);
  }

  /**
   * Extracts plain text from Tiptap JSON content recursively.
   * @param node Tiptap JSON node
   * @returns Extracted text
   */
  private static extractTextFromTiptapJSON(node: any): string {
    if (!node) return "";

    let text = "";

    if (node.text) {
      text += node.text;
    }

    if (node.content && Array.isArray(node.content)) {
      for (const child of node.content) {
        text += this.extractTextFromTiptapJSON(child) + " ";
      }
    }

    return text.trim();
  }

  /**
   * Deletes all vectorized content for a project.
   * @param projectId The ID of the project
   */
  static async deleteProjectVectors(projectId: string): Promise<void> {
    await prisma.$executeRawUnsafe(
      `DELETE FROM documents WHERE metadata->>'type' = 'project' AND metadata->>'projectId' = $1`,
      projectId,
    );
    console.log(`Deleted vectors for project ${projectId}`);
  }
}
