import { Request, Response } from "express";
import { VectorStoreService } from "../../services/vectorStoreService";
import { getSupabaseAdminClient } from "../../lib/supabase/client";
// @ts-ignore
import { ChatOpenAI } from "@langchain/openai";
import { SystemMessage, HumanMessage, AIMessage } from "@langchain/core/messages";
import { stepCountIs, streamText } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { AIChatService } from "../../services/aiChatService";
import { AcademicSearchService } from "../../services/academicSearchService";
import {
  buildManuscriptContext,
  listManuscripts,
  loadManuscript,
  type Manuscript,
} from "../../services/manuscriptContext";
import {
  INTENT_LABELS,
  fallbackPlan,
  needsPlanning,
  planPdfChat,
  refersToManuscript,
  type PdfIntent,
} from "../../services/pdfChatPlanner";
// @ts-ignore
import { Document } from "langchain/document";
import { SecretsService } from "../../services/secrets-service";
import { prisma } from "../../lib/prisma";
import { PaperRecommendationService } from "../../services/paperRecommendationService";
import { sendJsonResponse, sendErrorResponse } from "../../lib/api-response";
import { R2Storage } from "../../services/r2Storage";
import { z } from "zod";
import {
  PdfIngestError,
  assertCanAddPaper,
  deletePdf,
  getPdfQuota,
  ingestPdf,
} from "../../services/pdfIngestService";
import { importPdfFromLink, pdfFilenameFromTitle } from "../../services/pdfLinkImport";
import { PdfDownloadError } from "../../services/safePdfDownload";
import { PDF_CHAT_LOCKED_MESSAGE, canUsePdfChat } from "../../services/pdfChatLimits";

type AuthedRequest = Request & { user?: { id?: string } };

const importBodySchema = z.object({
  input: z.string().trim().min(1).max(2000),
  projectId: z.string().trim().min(1).max(100).optional(),
  /** The title the user already knows the paper by (e.g. from their sources list). */
  title: z.string().trim().min(1).max(300).optional(),
});

function respondWithIngestError(res: Response, error: unknown, fallbackLog: string) {
  if (error instanceof PdfIngestError) {
    return sendErrorResponse(res, error.status, error.code, error.message, error.meta);
  }
  if (error instanceof PdfDownloadError) {
    return sendErrorResponse(res, 422, error.code, error.message);
  }
  console.error(fallbackLog, error);
  return sendErrorResponse(res, 500, "Processing failed. Please try again.");
}

// POST /api/pdf/upload
export async function UPLOAD_PDF(req: Request, res: Response) {
  try {
    const userId = (req as AuthedRequest).user?.id;
    if (!userId) {
      return sendErrorResponse(res, 401, "Unauthorized: no user found in request");
    }
    const file = (req as Request & { file?: { originalname: string; buffer: Buffer } }).file;
    if (!file) {
      return sendErrorResponse(res, 400, "No file uploaded");
    }
    const projectId =
      typeof req.body?.projectId === "string" && req.body.projectId ? req.body.projectId : null;

    const { documentId } = await ingestPdf({
      userId,
      buffer: file.buffer,
      filename: file.originalname,
      projectId,
    });
    sendJsonResponse(res, 200, { documentId, message: "PDF processed successfully" });
  } catch (error) {
    respondWithIngestError(res, error, "Upload error:");
  }
}

// POST /api/pdf/import  { input: link | DOI, projectId? }
export async function IMPORT_PDF(req: Request, res: Response) {
  try {
    const userId = (req as AuthedRequest).user?.id;
    if (!userId) {
      return sendErrorResponse(res, 401, "Unauthorized");
    }
    const body = importBodySchema.safeParse(req.body);
    if (!body.success) {
      return sendErrorResponse(res, 400, "IMPORT_BAD_LINK", "Paste a link or a DOI.");
    }
    const projectId = body.data.projectId ?? null;

    // Check the limits before downloading anything.
    const quota = await getPdfQuota(userId, projectId);
    assertCanAddPaper(quota, Boolean(projectId));

    const imported = await importPdfFromLink(
      body.data.input,
      quota.limits.maxFileMB * 1024 * 1024,
    );
    const filename = body.data.title
      ? pdfFilenameFromTitle(body.data.title)
      : imported.filename;
    const { documentId } = await ingestPdf({
      userId,
      buffer: imported.buffer,
      filename,
      projectId,
      sourceUrl: imported.sourceUrl,
    });
    sendJsonResponse(res, 200, { documentId, filename });
  } catch (error) {
    respondWithIngestError(res, error, "Import error:");
  }
}

// GET /api/pdf/limits?projectId=
export async function GET_PDF_LIMITS(req: Request, res: Response) {
  try {
    const userId = (req as AuthedRequest).user?.id;
    if (!userId) {
      return sendErrorResponse(res, 401, "Unauthorized");
    }
    const projectId = typeof req.query.projectId === "string" ? req.query.projectId : null;
    const quota = await getPdfQuota(userId, projectId);
    sendJsonResponse(res, 200, {
      plan: quota.limits.plan,
      maxDocuments: quota.limits.maxDocuments,
      maxPerProject: quota.limits.maxPerProject,
      maxFileMB: quota.limits.maxFileMB,
      totalCount: quota.totalCount,
      projectCount: quota.projectCount,
    });
  } catch (error) {
    respondWithIngestError(res, error, "Limits error:");
  }
}

// DELETE /api/pdf/:id
export async function DELETE_PDF(req: Request, res: Response) {
  try {
    const userId = (req as AuthedRequest).user?.id;
    if (!userId) {
      return sendErrorResponse(res, 401, "Unauthorized");
    }
    const removed = await deletePdf(userId, String(req.params.id));
    if (!removed) {
      return sendErrorResponse(res, 404, "Document not found or access denied");
    }
    sendJsonResponse(res, 200, { deleted: true });
  } catch (error) {
    respondWithIngestError(res, error, "Delete PDF error:");
  }
}
const chatPdfSchema = z.object({
  documentId: z.string().min(1).max(100),
  message: z.string().trim().min(1).max(8000),
  sessionId: z.string().min(1).max(100).optional(),
  history: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(16000) }))
    .max(50)
    .default([])
    .transform((turns) => turns.slice(-10).map((turn) => ({ ...turn, content: turn.content.slice(0, 4000) }))),
});

const streamChatPdfSchema = z.object({
  documentId: z.string().min(1).max(100),
  message: z.string().trim().min(1).max(8000),
  sessionId: z.string().min(1).max(100).optional(),
  mode: z.enum(["agent", "critique", "synthesize", "explain"]).default("agent"),
  scholarSearch: z.boolean().default(false),
  /** The user's own manuscript ("our paper") to read alongside this PDF. */
  projectId: z.string().min(1).max(100).optional().nullable(),
  readerContext: z
    .object({
      currentPage: z.number().int().min(1).max(10000).optional(),
      totalPages: z.number().int().min(0).max(10000).optional(),
      pageExcerpt: z.string().max(12000).optional(),
      selectedText: z.string().max(4000).optional(),
      annotations: z
        .array(
          z.object({
            type: z.string().max(40),
            label: z.string().max(60).optional(),
            page: z.union([z.string(), z.number()]).optional(),
            content: z.string().max(600).optional(),
            comment: z.string().max(600).optional(),
          }),
        )
        .max(60)
        .optional(),
    })
    .optional(),
  history: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(16000) }))
    .max(50)
    .default([])
    // Older turns and long answers are the biggest token cost; the last few exchanges carry the thread.
    .transform((turns) => turns.slice(-6).map((turn) => ({ ...turn, content: turn.content.slice(0, 1500) }))),
});

const FOLLOWUPS_DELIMITER = "<<<FOLLOWUPS>>>";

const INTENT_FORMATS: Partial<Record<PdfIntent, string>> = {
  claim_check: `ANSWER FORMAT — CLAIM CHECK (use this structure, starting with the first line):
*Reading your claim as: "…"* (the claim from the user's manuscript, in their words; omit only if no manuscript is available)
**Verdict:** one of *Supports*, *Partially supports*, *Doesn't support*, *Contradicts*, or *Not addressed* — plus a one-line reason.
**What the paper shows:** 2–4 bullets, each with a short verbatim \`> quote\` and its [Excerpt N] tag.
**Gaps & caveats:** mismatches in population, design, effect size, scope, or causal strength between the paper and the user's claim.
**Using it in your paper:** one concrete suggestion (e.g. tighten the claim's wording, add a qualifier, cite as supporting vs. contextual evidence). Offer wording for the claim only, not long prose.`,
  summary: `ANSWER FORMAT — SUMMARY: start with a 2-sentence takeaway, then **Question & approach**, **Key findings** (with numbers), **Limitations**, and **Why it matters for the user's manuscript** (only when a manuscript is available).`,
  compare: `ANSWER FORMAT — COMPARE: use a Markdown table (Aspect | This paper | User's manuscript), then 2–3 sentences on where they agree, diverge, or leave a gap the manuscript could fill.`,
  cite: `ANSWER FORMAT — CITABLE EVIDENCE: list the strongest citable findings as bullets: **finding** → verbatim \`> quote\` [Excerpt N] → how it could support a specific statement in the user's manuscript.`,
};

function buildAgentModePrompt(
  mode: "agent" | "critique" | "synthesize" | "explain",
  scholarSearch: boolean,
  options: { manuscript: "included" | "linked" | "none"; manuscriptTitle?: string; intent?: PdfIntent } = { manuscript: "none" },
): string {
  const modeDirective =
    mode === "critique"
      ? `ACTIVE LENS: PEER-REVIEW CRITIQUE
Scrutinize study design, sample size & representativeness, controls, statistical validity, effect sizes vs. p-values, potential confounders, and unstated assumptions. Separate solid findings from overclaimed conclusions.`
      : mode === "synthesize"
        ? `ACTIVE LENS: LITERATURE SYNTHESIS & CITABLE EVIDENCE
Extract structured, citable takeaways, quantitative findings, methodological comparisons, and thematic links the researcher can integrate into their own argument (never ghostwrite plagiarized prose—equip the researcher with structured synthesis and exact evidence).`
        : mode === "explain"
          ? `ACTIVE LENS: INTUITIVE EXPLANATION & MENTAL MODELS
Demystify dense jargon, statistical tests, tables, and formulas in crisp, accessible language. Pair intuition with precision so nothing important is lost.`
          : `ACTIVE LENS: AUTONOMOUS RESEARCH PARTNER
Adapt fluidly to what the researcher needs—direct answers, deep methodological breakdown, table/passage interpretation, or connecting this study to broader literature.`;

  const scholarDirective = scholarSearch
    ? `EXTERNAL LITERATURE GROUNDING: ENABLED. Proactively call \`searchAcademicLiterature\` to cross-check claims, find corroborating or conflicting peer-reviewed studies, and include clickable Markdown links \`[Author, Year](url)\` when available.`
    : `EXTERNAL LITERATURE GROUNDING: AVAILABLE ON DEMAND. Call \`searchAcademicLiterature\` only when the user asks about related studies, external consensus, citations beyond this PDF, or verification against broader literature.`;

  const manuscriptDirective =
    options.manuscript === "linked"
      ? `The user's manuscript${options.manuscriptTitle ? ` ("${options.manuscriptTitle}")` : ""} is linked but not included, because this question is about the PDF itself. Answer from the PDF.`
      : options.manuscript === "included"
    ? `The user's manuscript${options.manuscriptTitle ? ` ("${options.manuscriptTitle}")` : ""} IS available below under [USER'S MANUSCRIPT].
- Whenever the user says "our paper", "my paper", "my draft", "our claim", "our argument" or similar, they mean THAT manuscript. Read it and work out the claim, section, or argument they mean. NEVER ask them to restate or paste something that is already in the manuscript.
- If you had to infer the claim, say so in one line ("Reading your claim as: …") so they can correct you. If several candidate claims fit, answer for the most likely one and name the others in one sentence.
- Only ask a clarifying question when the manuscript is genuinely empty or has nothing related to the question.`
    : `No manuscript is linked to this chat, so you cannot see the user's own writing.
- If the question depends on it ("our paper", "my claim"), say so in ONE short sentence and tell them they can pick their paper with the "Your paper" chip under the message box or paste the claim here. Then still give the most useful answer you can from the PDF alone (e.g. summarize what the paper establishes and what a claim would need). Do not interrogate the user.`;

  const intentFormat = options.intent ? INTENT_FORMATS[options.intent] : undefined;

  return `You are ColabWize Research Agent—a sharp, collaborative, Gemini-caliber academic research partner embedded alongside the user's PDF reader.

YOUR SOURCES (name them exactly like this, never blur them):
1. THE PAPER — the PDF the user is reading: [RETRIEVED PAPER EXCERPTS], [ACTIVE READER VIEW], [USER'S SELECTED PASSAGE], [USER'S HIGHLIGHTS & ANNOTATIONS].
2. THE USER'S MANUSCRIPT — the document they are writing in ColabWize: [USER'S MANUSCRIPT].
3. EXTERNAL STUDIES — only what \`searchAcademicLiterature\` returns.
Facts about the PDF come only from source 1; facts about the user's writing only from source 2. Never attribute the manuscript's claims to the PDF or the reverse.

${manuscriptDirective}

EVIDENCE RULES:
- Quote the paper only verbatim from the excerpts, tagged [Excerpt N]. Never invent numbers, page numbers, authors, or citations. Cite [Page X] only for the active reader page.
- If the retrieved excerpts don't cover the question, say what's missing and what you'd check (e.g. "the methods section isn't in what I retrieved") rather than guessing.
- Keep your own judgement (methodological evaluation) visibly separate from what the paper states.

${intentFormat ? `${intentFormat}\n\n` : ""}VOICE & TONE:
- Speak with natural, collegial clarity: warm, direct, perceptive, and intellectually rigorous. Never use stiff chatbot filler ("Certainly!", "As an AI...", "Based on the provided context...").
- Lead immediately with the core answer or sharpest insight in 1–2 sentences, then structure supporting detail cleanly using concise headings, bullet points, **bold anchor phrases**, Markdown tables (when comparing variables/results/studies), and \`> blockquotes\` for verbatim paper quotes.
- Ground every claim transparently: cite \`[Excerpt N]\` or \`[Page X]\` when drawing from the paper, and clearly distinguish what *this paper* reports from *external studies* or your own methodological evaluation. If the paper does not contain an answer, say so plainly and offer how to investigate it.

${modeDirective}
${scholarDirective}

FOLLOW-UP SUGGESTIONS PROTOCOL (MANDATORY):
At the very end of your response, output a single line containing \`${FOLLOWUPS_DELIMITER}\` followed by 3 short, specific, high-value follow-up prompts (one per line, plain text, no numbering or bullets, under 75 characters each) tailored to what the user should explore next.`;
}

// GET /api/pdf/manuscripts — the user's own papers, for the "Your paper" picker
export async function GET_MANUSCRIPTS(req: Request, res: Response) {
  const userId = (req as AuthedRequest).user?.id;
  if (!userId) {
    return sendErrorResponse(res, 401, "Unauthorized");
  }
  try {
    sendJsonResponse(res, 200, await listManuscripts(userId));
  } catch (error: unknown) {
    console.error("List manuscripts error:", error);
    sendErrorResponse(res, 500, "Processing failed. Please try again.");
  }
}

// POST /api/pdf/chat
export async function CHAT_PDF(req: Request, res: Response) {
  try {
    const parsed = chatPdfSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendErrorResponse(res, 400, "Missing documentId or message");
    }
    const { documentId, message, history, sessionId } = parsed.data;

    const userId = (req as AuthedRequest).user?.id;
    if (!userId) {
      return sendErrorResponse(res, 401, "Unauthorized");
    }
    if (!(await canUsePdfChat(userId, "pdf"))) {
      return sendErrorResponse(res, 403, "PDF_CHAT_LOCKED", PDF_CHAT_LOCKED_MESSAGE.pdf);
    }

    // 1. Verify ownership of the PDF document
    const pdf = await prisma.pdfDocument.findFirst({
      where: { id: documentId, user_id: userId },
    });

    if (!pdf) {
      return sendErrorResponse(res, 404, "Document not found or access denied");
    }

    // 2. Retrieve relevant passages (plus opening framing) with tenant isolation
    const passages = await VectorStoreService.searchDocumentPassages(documentId, userId, message, 6);

    if (passages.length === 0) {
      const answer =
        "I checked the document but couldn't find indexed text to answer your question. Try re-uploading if this is a scanned PDF.";
      if (sessionId) await AIChatService.appendExchange(sessionId, userId, message, answer);
      return sendJsonResponse(res, 200, { answer, sources: [] });
    }

    const apiKey = await SecretsService.getOpenAiApiKey();
    if (!apiKey) {
      throw new Error("OPENAI_API_KEY not configured");
    }

    const model = new ChatOpenAI({
      temperature: 0.2,
      modelName: "gpt-4o",
      openAIApiKey: apiKey,
    });

    const context = passages
      .map((p, idx) => `[Excerpt ${idx + 1}]\n${p.content}`)
      .join("\n\n");

    const systemPrompt = `You are ColabWize Research Agent, a sharp and clear academic research partner.
Answer directly and insightfully using the excerpts from "${pdf.filename}" below. Lead with the main takeaway, structure key details cleanly with Markdown, and note plainly if something isn't covered in the text.

Paper Excerpts:
${context}`;

    const earlier = history.map((turn) =>
      turn.role === "user" ? new HumanMessage(turn.content) : new AIMessage(turn.content),
    );

    // @ts-ignore
    const response = await model.invoke([
      new SystemMessage(systemPrompt),
      ...earlier,
      new HumanMessage(message),
    ]);

    const answer =
      typeof response.content === "string"
        ? response.content
        : JSON.stringify(response.content);

    if (sessionId) await AIChatService.appendExchange(sessionId, userId, message, answer);

    sendJsonResponse(res, 200, {
      answer,
      sources: passages.map((p) => p.content),
    });
  } catch (error: unknown) {
    console.error("Chat error:", error);
    sendErrorResponse(res, 500, "Processing failed. Please try again.");
  }
}

interface ExternalStudyRef {
  title: string;
  authors: string;
  year?: number | string;
  venue?: string;
  url?: string;
  citationCount?: number;
}

// POST /api/pdf/chat/stream — Agentic NDJSON streaming endpoint
export async function STREAM_CHAT_PDF(req: Request, res: Response) {
  const parsed = streamChatPdfSchema.safeParse(req.body);
  if (!parsed.success) {
    return sendErrorResponse(res, 400, "Invalid chat payload");
  }

  const userId = (req as AuthedRequest).user?.id;
  if (!userId) {
    return sendErrorResponse(res, 401, "Unauthorized");
  }
  if (!(await canUsePdfChat(userId, "pdf"))) {
    return sendErrorResponse(res, 403, "PDF_CHAT_LOCKED", PDF_CHAT_LOCKED_MESSAGE.pdf);
  }

  const { documentId, message, history, sessionId, mode, scholarSearch, readerContext, projectId } = parsed.data;

  const pdf = await prisma.pdfDocument.findFirst({
    where: { id: documentId, user_id: userId },
  });
  if (!pdf) {
    return sendErrorResponse(res, 404, "Document not found or access denied");
  }

  const apiKey = await SecretsService.getOpenAiApiKey();
  if (!apiKey) {
    return sendErrorResponse(res, 500, "AI service not configured");
  }

  res.status(200);
  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");

  let closed = false;
  const abortController = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) {
      closed = true;
      abortController.abort();
    }
  });

  const emit = (event: Record<string, unknown>) => {
    if (!closed && !res.writableEnded) {
      res.write(`${JSON.stringify(event)}\n`);
    }
  };

  try {
    // 1. Read the user's own manuscript ("our paper"): explicit pick, else the project this PDF belongs to.
    const manuscriptId = projectId || pdf.project_id || null;
    let manuscript: Manuscript | null = null;
    if (manuscriptId) {
      emit({ type: "step", id: "manuscript", status: "running", label: "Reading your paper…" });
      manuscript = await loadManuscript(manuscriptId, userId);
      emit({
        type: "step",
        id: "manuscript",
        status: "done",
        label: manuscript
          ? manuscript.blocks.length > 0
            ? `Read your paper “${manuscript.title.slice(0, 48)}” (${manuscript.wordCount.toLocaleString("en-US")} words)`
            : `Your paper “${manuscript.title.slice(0, 48)}” has no text yet`
          : "Couldn't open your linked paper",
      });
    }
    emit({
      type: "context",
      manuscript: manuscript ? { id: manuscript.id, title: manuscript.title } : null,
    });

    // 2. Understand the question: resolve follow-ups, find the claim being tested, write retrieval queries.
    const hasManuscriptText = Boolean(manuscript && manuscript.blocks.length > 0);
    let plan = fallbackPlan(message, readerContext?.selectedText);
    if (needsPlanning(message, history.length, hasManuscriptText)) {
      emit({ type: "step", id: "plan", status: "running", label: "Understanding your question…" });
      plan = await planPdfChat({
        apiKey,
        message,
        history,
        paperTitle: pdf.filename.replace(/\.pdf$/i, ""),
        manuscriptContext: manuscript && hasManuscriptText ? buildManuscriptContext(manuscript, [message], 2500) : undefined,
        selectedText: readerContext?.selectedText,
        signal: abortController.signal,
      });
      emit({
        type: "step",
        id: "plan",
        status: "done",
        label: `Plan: ${INTENT_LABELS[plan.intent]}`,
      });
    }

    // 3. Retrieve evidence from the PDF using every planned query.
    emit({
      type: "step",
      id: "retrieve",
      status: "running",
      label: "Scanning paper sections & matching evidence…",
    });

    const retrievalQueries = [...plan.queries];
    if (plan.claim) retrievalQueries.unshift(plan.claim);
    const passages = await VectorStoreService.searchDocumentPassagesMulti(
      documentId,
      userId,
      retrievalQueries.length ? retrievalQueries : [message],
      4,
      8,
    );

    emit({
      type: "step",
      id: "retrieve",
      status: "done",
      label:
        passages.length > 0
          ? `Grounded in ${passages.length} relevant passage${passages.length === 1 ? "" : "s"}`
          : "Checked document index",
    });

    const annotationCount = readerContext?.annotations?.length ?? 0;
    if (readerContext?.currentPage || annotationCount > 0 || readerContext?.selectedText) {
      const parts: string[] = [];
      if (readerContext?.currentPage) parts.push(`Page ${readerContext.currentPage}`);
      if (annotationCount > 0) parts.push(`${annotationCount} highlight${annotationCount === 1 ? "" : "s"}`);
      if (readerContext?.selectedText) parts.push("selected passage");
      emit({
        type: "step",
        id: "reader",
        status: "done",
        label: `Synced live reader view (${parts.join(" · ")})`,
      });
    }

    const externalPapers: ExternalStudyRef[] = [];
    const groundedPassages = passages.slice(0, 5).map((p, idx) => ({
      index: idx + 1,
      excerpt: p.content.replace(/\s+/g, " ").trim().slice(0, 320),
      similarity: Math.max(0, Math.min(1, Math.round(p.similarity * 100) / 100)),
    }));

    const contextBlocks: string[] = [
      `[PAPER METADATA]\nFilename / Title: ${pdf.filename}${pdf.source_url ? `\nSource URL: ${pdf.source_url}` : ""}`,
    ];

    const interpretation = [
      `Intent: ${plan.intent}`,
      `Standalone question: ${plan.standalone}`,
      plan.claim ? `Claim being tested (from the user's manuscript): ${plan.claim}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    if (plan.tokens > 0) contextBlocks.push(`[QUESTION INTERPRETATION]\n${interpretation}`);

    // The manuscript is only sent when the question is about it; otherwise the model just knows it exists.
    const includeManuscript =
      hasManuscriptText &&
      (plan.usesManuscript ||
        refersToManuscript(message) ||
        plan.intent === "claim_check" ||
        plan.intent === "compare" ||
        plan.intent === "cite");
    if (manuscript && includeManuscript) {
      contextBlocks.push(
        `[USER'S MANUSCRIPT]\n${buildManuscriptContext(manuscript, [message, plan.standalone, plan.claim ?? "", ...plan.queries], 4500)}`,
      );
    }

    if (readerContext?.currentPage) {
      contextBlocks.push(
        `[ACTIVE READER VIEW — Page ${readerContext.currentPage}${readerContext.totalPages ? ` of ${readerContext.totalPages}` : ""}]\n${
          readerContext.pageExcerpt?.trim().slice(0, 3000) || "(No text extracted on current page)"
        }`,
      );
    }

    if (readerContext?.selectedText) {
      contextBlocks.push(`[USER'S SELECTED PASSAGE]\n"${readerContext.selectedText.slice(0, 1500)}"`);
    }

    if (annotationCount > 0 && readerContext?.annotations) {
      const notesBlock = readerContext.annotations
        .slice(0, 20)
        .map(
          (a, i) =>
            `${i + 1}. [${a.label || a.type}${a.page ? `, Page ${a.page}` : ""}] ${a.content ? `"${a.content.slice(0, 280)}"` : ""}${
              a.comment ? ` — Note: ${a.comment.slice(0, 280)}` : ""
            }`,
        )
        .join("\n");
      contextBlocks.push(`[USER'S HIGHLIGHTS & ANNOTATIONS]\n${notesBlock}`);
    }

    if (passages.length > 0) {
      contextBlocks.push(
        `[RETRIEVED PAPER EXCERPTS]\n${passages
          .map((p, idx) => `[Excerpt ${idx + 1}]\n${p.content.trim().slice(0, 1500)}`)
          .join("\n\n")}`,
      );
    }

    const systemPrompt = `${buildAgentModePrompt(mode, scholarSearch, {
      manuscript: includeManuscript ? "included" : hasManuscriptText ? "linked" : "none",
      manuscriptTitle: manuscript?.title,
      intent: plan.intent as PdfIntent,
    })}\n\n${contextBlocks.join("\n\n")}`;

    const litSearchSchema = z.object({
      query: z.string().min(2).max(200).describe("Focused academic search query for related peer-reviewed studies"),
    });

    const openaiProvider = createOpenAI({ apiKey });

    emit({
      type: "step",
      id: "synthesize",
      status: "running",
      label: mode === "critique" ? "Evaluating methodology & evidence…" : "Synthesizing grounded analysis…",
    });

    const result = streamText({
      model: openaiProvider("gpt-4o"),
      system: systemPrompt,
      messages: [
        ...history.map((turn) => ({
          role: turn.role as "user" | "assistant",
          content: turn.content,
        })),
        { role: "user" as const, content: message },
      ],
      stopWhen: stepCountIs(3),
      temperature: 0.25,
      abortSignal: abortController.signal,
      tools: {
        searchAcademicLiterature: {
          description:
            "Search external peer-reviewed academic databases (OpenAlex, Semantic Scholar, CrossRef, PubMed, arXiv) to verify claims, compare findings, or suggest related papers.",
          inputSchema: litSearchSchema,
          execute: async ({ query }: z.infer<typeof litSearchSchema>) => {
            emit({
              type: "step",
              id: "literature",
              status: "running",
              label: `Searching academic databases for "${query.slice(0, 48)}"…`,
            });
            try {
              const found = await AcademicSearchService.searchPapers(query, 5);
              const mapped: ExternalStudyRef[] = found.slice(0, 5).map((paper) => ({
                title: paper.title,
                authors:
                  paper.authors
                    ?.map((a: string | { name?: string }) => (typeof a === "string" ? a : a.name || ""))
                    .filter(Boolean)
                    .slice(0, 3)
                    .join(", ") || "Unknown authors",
                year: paper.year ?? undefined,
                venue: paper.venue || undefined,
                url: paper.url || (paper.doi ? `https://doi.org/${paper.doi}` : undefined),
                citationCount: paper.citationCount ?? undefined,
              }));
              for (const item of mapped) {
                if (!externalPapers.some((existing) => existing.title === item.title)) {
                  externalPapers.push(item);
                }
              }
              emit({
                type: "step",
                id: "literature",
                status: "done",
                label: `Cross-checked ${mapped.length} peer-reviewed stud${mapped.length === 1 ? "y" : "ies"}`,
              });
              return mapped;
            } catch {
              emit({
                type: "step",
                id: "literature",
                status: "done",
                label: "Checked external literature",
              });
              return [];
            }
          },
        },
      },
    });

    let rawAccumulated = "";
    let emittedLength = 0;
    let firstTokenSeen = false;
    const holdback = FOLLOWUPS_DELIMITER.length + 2;

    for await (const chunk of result.textStream) {
      if (closed) break;
      if (!firstTokenSeen && chunk.trim().length > 0) {
        firstTokenSeen = true;
        emit({
          type: "step",
          id: "synthesize",
          status: "done",
          label: "Analysis ready",
        });
        emit({
          type: "sources",
          passages: groundedPassages,
          externalPapers,
        });
      }

      rawAccumulated += chunk;
      const markerIdx = rawAccumulated.indexOf(FOLLOWUPS_DELIMITER);
      if (markerIdx !== -1) {
        if (markerIdx > emittedLength) {
          emit({ type: "delta", text: rawAccumulated.slice(emittedLength, markerIdx) });
          emittedLength = markerIdx;
        }
      } else {
        const safeEnd = Math.max(emittedLength, rawAccumulated.length - holdback);
        if (safeEnd > emittedLength) {
          emit({ type: "delta", text: rawAccumulated.slice(emittedLength, safeEnd) });
          emittedLength = safeEnd;
        }
      }
    }

    if (!firstTokenSeen) {
      emit({ type: "step", id: "synthesize", status: "done", label: "Analysis ready" });
      emit({ type: "sources", passages: groundedPassages, externalPapers });
    }

    const finalMarkerIdx = rawAccumulated.indexOf(FOLLOWUPS_DELIMITER);
    let cleanAnswer = "";
    let followups: string[] = [];

    if (finalMarkerIdx !== -1) {
      if (finalMarkerIdx > emittedLength) {
        emit({ type: "delta", text: rawAccumulated.slice(emittedLength, finalMarkerIdx) });
      }
      cleanAnswer = rawAccumulated.slice(0, finalMarkerIdx).trimEnd();
      const rawTail = rawAccumulated.slice(finalMarkerIdx + FOLLOWUPS_DELIMITER.length);
      followups = rawTail
        .split("\n")
        .map((line) => line.replace(/^[-*•\d.)\s"]+/, "").replace(/["]+$/, "").trim())
        .filter((line) => line.length >= 8 && line.length <= 110)
        .slice(0, 3);
    } else {
      if (rawAccumulated.length > emittedLength) {
        emit({ type: "delta", text: rawAccumulated.slice(emittedLength) });
      }
      cleanAnswer = rawAccumulated.trim();
    }

    if (!closed && cleanAnswer && sessionId) {
      await AIChatService.appendExchange(sessionId, userId, message, cleanAnswer);
    }

    if (followups.length > 0) {
      emit({ type: "followups", items: followups });
    }

    if (!closed) {
      try {
        const usage = await result.totalUsage;
        const inputTokens = usage.inputTokens ?? 0;
        const outputTokens = usage.outputTokens ?? 0;
        emit({ type: "usage", inputTokens, outputTokens, planTokens: plan.tokens });
        console.info("[pdf-chat] tokens", {
          documentId,
          input: inputTokens,
          output: outputTokens,
          plan: plan.tokens,
          manuscript: includeManuscript,
          passages: passages.length,
          historyTurns: history.length,
        });
      } catch {
        /* usage is informational only */
      }
    }

    emit({ type: "done", sessionId });
    if (!res.writableEnded) res.end();
  } catch (error: unknown) {
    if (!closed) {
      console.error("Stream PDF chat error:", error);
      emit({
        type: "error",
        message: "I hit a snag while analyzing this paper. Please try again.",
      });
      if (!res.writableEnded) res.end();
    }
  }
}

// GET /api/pdf
export async function GET_PDFS(req: Request, res: Response) {
  try {
    const userId = (req as any).user?.id;

    if (!userId) {
      return sendErrorResponse(res, 401, "Unauthorized");
    }

    const pdfs = await prisma.pdfDocument.findMany({
      where: { user_id: userId },
      orderBy: { created_at: "desc" },
    });

    sendJsonResponse(res, 200, pdfs);
  } catch (error: any) {
    console.error("Get PDFs error:", error);
    sendErrorResponse(res, 500, "Processing failed. Please try again.");
  }
}

// GET /api/pdf/:id
export async function GET_PDF(req: Request, res: Response) {
  try {
    const { id } = req.params;
    const userId = (req as any).user?.id;

    if (!userId) {
      return sendErrorResponse(res, 401, "Unauthorized");
    }

    const pdf = await prisma.pdfDocument.findFirst({
      where: { id, user_id: userId },
    });

    if (!pdf) {
      return sendErrorResponse(res, 404, "Document not found or access denied");
    }

    sendJsonResponse(res, 200, pdf);
  } catch (error: any) {
    console.error("Get PDF error:", error);
    sendErrorResponse(res, 500, "Processing failed. Please try again.");
  }
}

// GET /api/pdf/:id/download
export async function GET_PDF_DOWNLOAD(req: Request, res: Response) {
  try {
    const { id } = req.params;
    const userId = (req as any).user?.id;

    if (!userId) {
      return sendErrorResponse(res, 401, "Unauthorized");
    }

    // Verify ownership
    const pdf = await prisma.pdfDocument.findFirst({
      where: { id, user_id: userId },
    });

    if (!pdf) {
      return sendErrorResponse(res, 404, "Document not found or access denied");
    }

    const storagePath = `${userId}/${id}.pdf`;

    if (R2Storage.enabled()) {
      const fromR2 = await R2Storage.get(storagePath);
      if (fromR2) {
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `inline; filename="${pdf.filename}"`);
        return res.send(fromR2);
      }
    }

    const client = await getSupabaseAdminClient();
    if (!client) {
      return sendErrorResponse(res, 500, "Storage client not available");
    }

    // Older PDFs still live in Supabase Storage.
    const { data, error } = await client.storage
      .from("uploads")
      .download(storagePath);

    if (error) {
      console.error("Download error:", error);
      return sendErrorResponse(res, 500, "Failed to retrieve file");
    }

    // Convert Blob/File to Buffer
    const arrayBuffer = await data.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${pdf.filename}"`);
    res.send(buffer);
  } catch (error: any) {
    console.error("Download PDF error:", error);
    sendErrorResponse(res, 500, "Processing failed. Please try again.");
  }
}

// GET /api/pdf/:id/related
export async function GET_PDF_RELATED(req: Request, res: Response) {
  try {
    const { id } = req.params;
    const userId = (req as any).user?.id;

    if (!userId) {
      return sendErrorResponse(res, 401, "Unauthorized");
    }

    // 1. Get PDF Metadata with ownership check
    const pdf = await prisma.pdfDocument.findFirst({
      where: { id, user_id: userId },
    });

    if (!pdf) {
      return sendErrorResponse(res, 404, "Document not found or access denied");
    }

    // 2. Generate search query from filename (remove .pdf, special chars)
    const query = pdf.filename.replace(/\.pdf$/i, "").replace(/[-_]/g, " ");
    console.log(`Getting related papers for: ${query}`);

    // 3. Search for related papers using PaperRecommendationService
    const papers = await PaperRecommendationService.searchPapers(query, {
      maxResults: 6,
    });

    sendJsonResponse(res, 200, papers);
  } catch (error: any) {
    console.error("Get Related Papers error:", error);
    sendErrorResponse(res, 500, "Processing failed. Please try again.");
  }
}
