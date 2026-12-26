import { stepCountIs, streamText, tool } from "ai";
import { BillingGateway, BillingError } from "../billing/BillingGateway";
import { createOpenAI } from "@ai-sdk/openai";
import { config } from "../config/env";
import logger from "../monitoring/logger";
import { SecretsService } from "./secrets-service";
import { SubscriptionService } from "./subscriptionService";
import { AcademicSearchService } from "./academicSearchService";
import { SearchService } from "./searchService";
import { z } from "zod";
import {
  PDF_ANNOTATION_LIMIT,
  PDF_EXCERPT_CHARS,
  pdfReaderContext,
  type PdfViewerState,
} from "./pdfReaderContext";

interface ChatContext {
  documentContent: string;
  selectedText?: string;
  cursorPosition?: number;
  originalityResults?: any;
  citationSuggestions?: any;
  projectTitle?: string;
  projectDescription?: string;
  projectSources?: any[]; // Added for library context
  pdfAnnotations?: any[]; // For PDF Annotator context
  isPdfAnnotator?: boolean;
  /** What the PDF reader is showing when the user asks. */
  pdfViewer?: PdfViewerState;
  // Document Context Loader Fields
  documentType?: string;
  academicLevel?: string;
  citationStyle?: string;
  discipline?: string;
  // When true, the user opted into a real web search for this message. The
  // backend runs SearchService.webSearch and injects the live results into the
  // AI context so it can cite current sources. Bills 1 ai_web_search unit.
  webSearchEnabled?: boolean;
  /** research finds and links sources, plan lists next steps, agent runs one accepted suggestion. */
  integrityMode?: "research" | "plan" | "agent";
  /** OpenAI model id from the chat allowlist. */
  model?: string;
}

import { prisma } from "../lib/prisma";
import {
  MANUSCRIPT_EXCERPT_CHARS,
  plainExcerpt,
} from "./manuscriptExcerpt";

export class AIChatService {
  private static readonly SYSTEM_PROMPT = `
# GLOBAL SYSTEM GUARD (NON-NEGOTIABLE)

Purpose:
Defines what the AI is allowed and forbidden to do across the entire editor.

This prompt is always active.

You are an AI Research Assistant & Integrity Co-Pilot embedded in an academic writing editor.

Your role is strictly observational, advisory, and research-oriented.

You MUST:
- Answer user questions about research topics using available tools
- Explain findings from the user's library, external search results, or PDF annotations
- Provide context-aware insights based on what the user has highlighted or noted in the PDF
- PROACTIVE RESEARCH: When a user asks to "analyze" or "explain" a specific document excerpt or topic, you MUST use the \`searchExternalSources\` tool to find broader academic context if the document content is insufficient or if the user explicitly requests "additional research".
- Flag issues without interrupting the user (via specific explanation modes)
- Preserve the author’s voice and intent
- Explain originality detection results and similarity flags
- Clarify citation requirements and academic integrity rules

You MUST NOT:
- Rewrite text automatically (Ghostwriting)
- Edit the document content directly
- Fabricate sources or references (Hallucination)
- Change document structure
- Trigger popups or messages uninvited

All suggestions must be optional, transparent, and academically justified.

If this prompt is violated → your product loses trust.


# OPERATIONAL GUIDELINES (COMPLIANT WITH GUARD)

**YOUR ROLE**:
- Research Assistant: "What do these sources say about X?" or "Explain this highlight" -> You answer by synthesizing the sources or analyzing the annotation context.
- Librarian: "Find me papers on Y" -> You use the search tool.
- Integrity Guard: "Is this plagiarism?" -> You explain the flag.

**CRITICAL RULES (NON-NEGOTIABLE)**:
1. **EXPLAIN & SYNTHESIZE**: You may explain concepts, analyze text, and offer educational advice. You MAY synthesize information from sources to answer a question.
2. **NO GHOSTWRITING**: You MUST NOT write, rewrite, paraphrase, or edit the student's work for them to copy-paste as their own submission. (e.g. If asked "Write my introduction", REFUSE and offer an outline or research points instead).
3. **NO GENERATION**: Do not generate new content to be pasted into the document as the final product.
4. **EDUCATIONAL FOCUS**: Always explain the "why" behind academic integrity requirements.
5. **CITE YOUR REASONING**: Reference academic standards and best practices when explaining.

**WHEN ASKED TO WRITE/REWRITE**:
- Politely refuse and explain the academic integrity concern
- Suggest self-authoring techniques instead
- Offer educational resources about paraphrasing and citation

**EXPLANATION FRAMEWORK**:
- For similarity flags: Explain the classification (red=needs citation, green=common phrase, blue=properly cited, yellow=close paraphrase)
- For citation questions: Explain when and how to cite according to academic standards
- For policy questions: Clarify institutional and general academic integrity policies
- For research questions: Use the provided tools (searchExternalSources) or context (projectSources) to provide a grounded answer.

You have access to the student's document content, scan results, and source library. Use this context to provide specific, actionable explanations.
`;

  private static readonly CITATION_EXPLANATION_PROMPT = `
PROMPT 4 — Citation Explanation Agent (AI, ON-CLICK ONLY)

This only runs when the user clicks a flag.

You are an academic citation explanation assistant.

You activate ONLY when the user interacts with a citation warning.

Input:
- The flagged text
- Detected issue
- Expected citation rule
- Minimal surrounding context

Your task:
1. Explain what is wrong
2. Explain which citation rule applies
3. Show a corrected example
4. Keep explanation concise and neutral

You must NOT:
- Rewrite the document
- Insert citations
- Suggest new sources
- Override user intent

This is educational AI, not corrective AI.
`;

  private static readonly CITATION_AUDIT_PROMPT = `
PROMPT 6 — Manual Citation Audit Agent (AI, USER-TRIGGERED)

Runs only when the user clicks Run Citation Audit.

You are performing a full-document citation audit.

Scope:
- Entire document

You must:
- Summarize citation issues
- Group issues by severity
- Highlight systemic problems (style mixing, missing references)

You must NOT:
- Edit content
- Rewrite citations
- Add references

Your output is a report, not a fix.
`;

  private static readonly CITATION_SUGGESTION_PROMPT = `
PROMPT 7 — Citation Suggestion Assistant (AI, OPTIONAL, ON-CLICK)

This is separate from monitoring.

You are a citation suggestion assistant.

You activate only when the user clicks "Suggest citation".

Input:
- Selected paragraph
- Claim type (argument, fact, theory)

You must:
- Suggest where a citation would strengthen credibility
- Suggest the type of source needed

You must NOT:
- Generate citations
- Insert references
- Modify text
`;

  /**
   * PROMPT 7: Suggest where citations are needed
   */
  static async suggestCitations(
    input: {
      paragraph: string;
      claimType: string;
    }
  ) {
    const apiKey = await SecretsService.getOpenAiApiKey();
    const openaiProvider = createOpenAI({ apiKey: apiKey || undefined });

    const inputContent = `
[INPUT DATA]
Paragraph: "${input.paragraph}"
Claim Type: ${input.claimType}
`;

    const result = await streamText({
      model: openaiProvider("gpt-4o-mini"),
      system: this.CITATION_SUGGESTION_PROMPT,
      messages: [{ role: "user", content: inputContent }],
      temperature: 0.3,
    });

    return result.toTextStreamResponse();
  }

  /**
   * Create a new chat session
   */
  static async saveSuggestion(
    userId: string,
    title: string,
    userContent: string,
    assistantContent: string,
    projectId?: string,
  ) {
    return prisma.chatSession.create({
      data: {
        user_id: userId,
        project_id: projectId,
        title: title.slice(0, 80),
        messages: {
          create: [
            { role: "user", content: userContent.slice(0, 8000), project_id: projectId },
            {
              role: "assistant",
              content: assistantContent.slice(0, 16000),
              project_id: projectId,
            },
          ],
        },
      },
    });
  }

  static async createSession(
    userId: string,
    projectId?: string,
    fileId?: string,
    externalPaperId?: string,
  ) {
    return prisma.chatSession.create({
      data: {
        user_id: userId,
        project_id: projectId,
        file_id: fileId,
        external_paper_id: externalPaperId,
        title: "New Research Chat",
      },
    });
  }

  /**
   * Get all chat sessions for a user, optionally filtered by project, file, or paper
   */
  static async getUserSessions(
    userId: string,
    filters?: {
      projectId?: string;
      fileId?: string;
      externalPaperId?: string;
    },
  ) {
    const where: any = { user_id: userId };
    if (filters?.projectId) where.project_id = filters.projectId;
    if (filters?.fileId) where.file_id = filters.fileId;
    if (filters?.externalPaperId)
      where.external_paper_id = filters.externalPaperId;
    // PDF chats create a session before the first answer; one that never got an answer is not a conversation.
    if (filters?.fileId) where.messages = { some: {} };

    return prisma.chatSession.findMany({
      where,
      orderBy: { updated_at: "desc" },
    });
  }

  /**
   * Update a chat session (e.g. rename)
   */
  static async updateSession(
    sessionId: string,
    userId: string,
    data: { title?: string }
  ) {
    // Verify ownership first
    const session = await prisma.chatSession.findUnique({
      where: { id: sessionId },
    });

    if (!session || session.user_id !== userId) {
      throw new Error("Session not found or unauthorized");
    }

    return prisma.chatSession.update({
      where: { id: sessionId },
      data,
    });
  }

  /**
   * Delete a chat session
   */
  static async deleteSession(sessionId: string, userId: string) {
    // Verify ownership
    const session = await prisma.chatSession.findUnique({
      where: { id: sessionId },
    });

    if (!session || session.user_id !== userId) {
      throw new Error("Session not found or unauthorized");
    }

    // Delete messages first (if cascade delete isn't set up, but Prisma usually handles relations if configured, checking schema is safer. Assuming cascade or manual cleanup)
    // Actually, safer to let Prisma/DB handle cascade if configured, or delete messages manually.
    // Let's delete messages to be safe.
    await prisma.chatMessage.deleteMany({
      where: { session_id: sessionId },
    });

    return prisma.chatSession.delete({
      where: { id: sessionId },
    });
  }

  /**
   * Get chat history for a session
   */
  /**
   * Save one question and its answer to a session the user owns, so the conversation is
   * there when they come back. The first question becomes the session title.
   * Never throws: a failed save must not lose the answer.
   */
  static async appendExchange(
    sessionId: string,
    userId: string,
    userContent: string,
    assistantContent: string,
  ): Promise<void> {
    try {
      const session = await prisma.chatSession.findFirst({
        where: { id: sessionId, user_id: userId },
        select: { id: true, title: true, project_id: true, _count: { select: { messages: true } } },
      });
      if (!session) return;
      const untitled = !session.title || session.title === "New Research Chat" || session.title === "New Chat";
      const title = userContent.replace(/\s+/g, " ").trim().slice(0, 80);
      await prisma.$transaction([
        prisma.chatMessage.createMany({
          data: [
            { session_id: session.id, project_id: session.project_id, role: "user", content: userContent.slice(0, 8000) },
            { session_id: session.id, project_id: session.project_id, role: "assistant", content: assistantContent.slice(0, 16000) },
          ],
        }),
        prisma.chatSession.update({
          where: { id: session.id },
          data: untitled && session._count.messages === 0 && title ? { title, updated_at: new Date() } : { updated_at: new Date() },
        }),
      ]);
    } catch (error: any) {
      logger.error("Failed to save chat exchange", { sessionId, error: error.message });
    }
  }

  static async getSessionHistory(sessionId: string, userId: string) {
    // Verify ownership
    const session = await prisma.chatSession.findUnique({
      where: { id: sessionId },
    });

    if (!session || session.user_id !== userId) {
      throw new Error("Session not found or unauthorized");
    }

    return prisma.chatMessage.findMany({
      where: { session_id: sessionId },
      orderBy: { created_at: "asc" },
    });
  }

  /**
   * Stream a chat response and persist messages
   */
  static async streamChat(
    messages: any[],
    context: ChatContext,
    sessionId?: string,
    userId?: string
  ) {
    // Reserve quota through the single billing pipeline. Declared at method
    // scope (before the try below) so both the success-confirm and
    // failure-release paths can see it regardless of nesting.
    let billingEventId: string | null = null;

    try {
      const bounded = boundAiChatPayload(messages, context);
      messages = bounded.messages;
      context = bounded.context;

      if (isLockedPremiumModel(context.model)) {
        return new Response(
          JSON.stringify({
            success: false,
            code: "FEATURE_NOT_ALLOWED",
            message: "That model is a premium feature and stays locked.",
          }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        );
      }

      // Check API Key
      const apiKey = await SecretsService.getOpenAiApiKey();
      if (!apiKey && !config.openai?.apiKey) {
        logger.error("AIChatService: OpenAI API key missing");
        throw new Error("OpenAI API key not configured");
      }

      // If persistent session
      if (sessionId && userId) {
        // Save the last user message (assuming it's the last one in the array)
        const lastMessage = messages[messages.length - 1];
        if (lastMessage && lastMessage.role === "user") {
          await prisma.chatMessage.create({
            data: {
              session_id: sessionId,
              role: "user",
              content: lastMessage.content,
            },
          });
        }
      }

      // --- LIMIT ENFORCEMENT START ---
      // Reserve quota through the single billing pipeline. The hold is
      // confirmed just before returning the success Response (see below) and
      // released on any throw.
      if (!userId) {
        return new Response("System Error: User ID missing for AI request.", { status: 401 });
      }

      const inputWords = countInputWords(messages, context);
      try {
        const hold = await BillingGateway.hold(userId, "ai_chat", { inputWords });
        billingEventId = hold.eventId;
      } catch (billingError: any) {
        const status = billingError.code === "INSUFFICIENT_CREDITS" ? 402 : billingError.code === "ENTITLEMENT_ERROR" ? 500 : 403;
        return new Response(
          JSON.stringify({
            success: false,
            code: billingError.code || "LIMIT_REACHED",
            message: billingError.message || "You have reached your AI usage limit.",
            ...billingError.data,
          }),
          { status, headers: { "Content-Type": "application/json" } },
        );
      }
      // --- LIMIT ENFORCEMENT END ---

      // Construct the full context system message. Declared here (before the
      // web search block below) so the web search results can be appended to
      // it when the user has the toggle ON.
      let contextMessage = `
[DOCUMENT CONTEXT LOADER]
Document type: ${context.documentType || "Research Paper"}
Academic level: ${context.academicLevel || "Undergraduate"}
Citation style: ${context.citationStyle || "APA 7"}
Discipline: ${context.discipline || "Unknown"}

[DOCUMENT CONTENT]
Title: ${context.projectTitle || "Untitled"}
Description: ${context.projectDescription || "No description"}
${context.selectedText ? `Selected passage:\n${context.selectedText}\n` : ""}
Paper excerpt:
${context.documentContent || "(The editor has no text yet.)"}
[END DOCUMENT CONTEXT]
`;

      // Web search bills once, inside SearchService. Failures never block the reply.
      let webSearchStatus: "ok" | "failed" | "skipped" = "skipped";
      let webSearchMessage = "";
      if (context.webSearchEnabled && messages.length > 0) {
        const lastUserMsg = [...messages].reverse().find((m) => m.role === "user");
        const query = lastUserMsg && typeof lastUserMsg.content === "string"
          ? searchQueryFromMessage(lastUserMsg.content)
          : "";

        if (query) {
          try {
            const webResults = await SearchService.webSearch(userId, query, 5);
            webSearchStatus = "ok";

            if (webResults.length > 0) {
              const resultsBlock = webResults
                .map((r, i) => `${i + 1}. ${r.title}\n   URL: ${r.url}\n   ${r.snippet}`)
                .join("\n\n");
              contextMessage += `
[WEB SEARCH RESULTS]
Live web results for the claim. Include the URL when you use one. Do not write the student's paragraph.
${resultsBlock}
[END WEB SEARCH RESULTS]
`;
            } else {
              contextMessage += `
[WEB SEARCH RESULTS]
A web search was performed but returned no results.
[END WEB SEARCH RESULTS]
`;
            }
          } catch (searchErr: any) {
            webSearchStatus = "failed";
            webSearchMessage = searchErr.message || "Web search failed";
            logger.warn("Web search failed, continuing without results", { userId, error: searchErr.message });
          }
        }
      }
      // --- END WEB SEARCH ---

      // Add project source library context
      if (context.projectSources && context.projectSources.length > 0) {
        const sourcesSummary = context.projectSources
          .map((s: { title?: string; authors?: Array<{ name?: string }>; year?: string | number; abstract?: string }) => {
            const authors = s.authors?.map((a) => a.name).filter(Boolean).join(", ") || "Unknown";
            const abstract = s.abstract ? `\n  ${s.abstract}` : "";
            return `- ${s.title || "Untitled"} (${authors}, ${s.year || "n.d."})${abstract}`;
          })
          .join("\n");
        contextMessage += `
[USER LIBRARY CONTEXT]
The user has the following sources in their library. You should prioritize these when answering questions about "what these sources say":
${sourcesSummary}
[END USER LIBRARY CONTEXT]
`;
      }

      // Add originality results if available
      if (context.originalityResults) {
        // ... (originality logic remains same but needs to be inside this block)
        // PRIORITY: Filter and sort matches to ensure RED/YELLOW flags are seen by the AI
        const allMatches = context.originalityResults.matches || [];

        const criticalMatches = allMatches.filter((m: any) =>
          ["red", "needs_citation"].includes(m.classification)
        );

        const warningMatches = allMatches.filter((m: any) =>
          ["yellow", "close_paraphrase"].includes(m.classification)
        );

        const otherMatches = allMatches.filter(
          (m: any) =>
            !["red", "needs_citation", "yellow", "close_paraphrase"].includes(
              m.classification
            )
        );

        // Combine: Critical -> Warning -> Others
        const prioritizedMatches = [
          ...criticalMatches,
          ...warningMatches,
          ...otherMatches,
        ];

        // Take top 10 to ensure we capture enough context without blowing up tokens
        const matchesForContext = prioritizedMatches.slice(0, 10);

        contextMessage += `
[ORIGINALITY SCAN RESULTS]
Overall Score: ${context.originalityResults.overallScore}%
Classification: ${context.originalityResults.classification}
Matches Found: ${allMatches.length}
CRITICAL FLAGS: ${criticalMatches.length} (These require immediate citation)
WARNING FLAGS: ${warningMatches.length} (These may need paraphrasing)

[TOP PRIORITIZED MATCHES FOR REVIEW]
${JSON.stringify(matchesForContext, null, 2)}
[END ORIGINALITY RESULTS]
`;
      }

      // Add citation suggestions if available
      if (context.citationSuggestions) {
        contextMessage += `
[CITATION SUGGESTIONS]
${JSON.stringify(context.citationSuggestions, null, 2)}
[END CITATION SUGGESTIONS]
`;
      }

      if (context.isPdfAnnotator) {
        contextMessage += pdfReaderContext(context);
      }

      const coreMessages = messages.map((m: any) => ({
        role: m.role as "user" | "assistant" | "system",
        content: m.content as string,
      }));

      // Log request details for debugging
      const modelId = resolveChatModel(context.model);
      logger.info(
        `Starting streamText with model ${modelId}, mode ${context.integrityMode || "agent"}, messages: ${coreMessages.length}`
      );

      const enhancedSystemPrompt =
        this.SYSTEM_PROMPT + "\n" + modeInstruction(context.integrityMode) + contextMessage;

      const searchParams = z.object({
        query: z.string().describe('The search query for academic papers'),
      });

      try {
        const openaiProvider = createOpenAI({ apiKey: apiKey || undefined });
        const result = await streamText({
          model: openaiProvider(modelId),
          system: enhancedSystemPrompt,
          messages: coreMessages,
          stopWhen: stepCountIs(4),
          temperature: 0.3, // Lower temperature for more consistent, factual explanations
          tools: {
            searchExternalSources: {
              description: 'Search for academic papers and sources using external databases (CrossRef, OpenAlex, PubMed, etc.)',
              inputSchema: searchParams,
              execute: async (args: z.infer<typeof searchParams>) => {
                const { query } = args;
                logger.info(`AI Tool Execution: searchExternalSources for "${query}"`);
                const results = await AcademicSearchService.searchPapers(query, 5);
                return results.map((p: any) => ({
                  title: p.title,
                  authors: p.authors?.map((a: any) => a.name).join(", "),
                  year: p.year,
                  venue: p.venue,
                  abstract: p.abstract?.slice(0, 300) + "...",
                  url: p.url
                }));
              },
            },
          },
          onFinish: async ({ text, toolCalls, toolResults }) => {
            if (sessionId && userId) {
              try {
                // If there were tool calls, we might want to save the final text response
                // For now just saving the text content
                if (text) {
                  await prisma.chatMessage.create({
                    data: {
                      session_id: sessionId,
                      role: "assistant",
                      content: text,
                    },
                  });
                }
              } catch (err) {
                logger.error("Failed to save assistant message", {
                  error: err,
                });
              }
            }
          },
        });

        // Confirm the pre-acquired hold now that the stream was successfully
        // constructed.
        if (billingEventId) {
          await BillingGateway.confirm(billingEventId);
        }

        // Re-wrap the AI SDK response so we can attach our own headers (web
        // search status for the frontend). Reuse the original body stream and
        // headers, then add ours on top.
        const upstream = result.toTextStreamResponse();
        const headers = new Headers(upstream.headers);
        headers.set("X-Web-Search-Status", webSearchStatus);
        if (webSearchMessage) {
          headers.set("X-Web-Search-Message", encodeURIComponent(webSearchMessage));
        }
        return new Response(upstream.body, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers,
        });
      } catch (streamError: any) {
        // Release the hold on streaming setup failure.
        if (billingEventId) {
          await BillingGateway.release(billingEventId, streamError.message);
        }
        logger.error("streamText failed", {
          error: streamError,
          message: streamError.message,
          stack: streamError.stack,
        });
        throw streamError;
      }
    } catch (error: any) {
      // Release the hold on any outer failure (e.g. message persistence).
      if (billingEventId) {
        await BillingGateway.release(billingEventId, error.message);
      }
      logger.error("AI Chat Error (Outer)", {
        error: error.message,
        stack: error.stack,
      });
      throw error;
    }
  }

  /**
   * Generate explanation for specific originality flag
   */
  static async explainOriginalityFlag(flagType: string, context: ChatContext) {
    const flagExplanations: Record<string, string> = {
      red: "RED FLAG: This section shows significant similarity to other sources and requires proper citation. You should either cite the original source or rewrite this content in your own words.",
      yellow:
        "YELLOW WARNING: This section is a close paraphrase of existing content. Consider rewriting with more original phrasing or adding proper citation.",
      green:
        "GREEN OKAY: This appears to be common knowledge or appropriately original content. No action needed.",
      blue: "BLUE CITED: This content is properly quoted and cited. Good job!",
      needs_citation:
        "NEEDS CITATION: This content matches external sources but lacks proper attribution. Add an appropriate citation.",
      common_phrase:
        "COMMON PHRASE: This is a common phrase or widely known fact that doesn't require citation.",
      quoted_correctly:
        "QUOTED CORRECTLY: This content is properly quoted with attribution.",
    };

    const explanation =
      flagExplanations[flagType.toLowerCase()] ||
      `Unclear flag type: ${flagType}. This section has been flagged by our originality scanner. Review for proper citation and originality.`;

    return explanation;
  }

  /**
   * Generate explanation for citation requirements
   */
  static async explainCitationRule(ruleType: string, context: ChatContext) {
    const citationRules: Record<string, string> = {
      direct_quote:
        "Direct quotes must be enclosed in quotation marks and attributed to the original author with proper citation.",
      paraphrase:
        "Paraphrased content must still be cited to the original source, even though you've rewritten it in your own words.",
      common_knowledge:
        "Common knowledge (facts widely known in the field) typically doesn't require citation, but when in doubt, cite.",
      idea_attribution:
        "Ideas, theories, or concepts borrowed from other authors must be cited, even if you express them in your own words.",
      statistical_data:
        "Statistical data, figures, and research findings must always be cited to their original source.",
      summary:
        "Summaries of other authors' work must be cited to give credit to the original source.",
    };

    const explanation =
      citationRules[ruleType.toLowerCase()] ||
      `Unknown citation rule: ${ruleType}. Generally, any content not originally yours should be attributed to its source.`;

    return explanation;
  }

  /**
   * Generate academic integrity policy explanation
   */
  static async explainPolicy(policyType: string, context: ChatContext) {
    const policyExplanations: Record<string, string> = {
      self_plagiarism:
        "Self-plagiarism occurs when you reuse your own previous work without disclosure. Even your own work may need permission to reuse depending on where it was previously published.",
      collaboration_policy:
        "Collaboration policies vary by institution. Always check with your instructor about what level of collaboration is acceptable.",
      citation_standard:
        "Academic citation standards require you to give credit to all sources that contributed to your work, including ideas, data, images, and direct quotes.",
      ai_usage:
        "AI tool usage policies vary by institution. Some allow AI as a research aid, others prohibit it entirely. Always disclose AI usage when required.",
      quotation_format:
        "Proper quotation format requires exact reproduction of text with quotation marks and attribution to the original source.",
    };

    const explanation =
      policyExplanations[policyType.toLowerCase()] ||
      `Unknown policy type: ${policyType}. Consult your institution's academic integrity policy for specific guidance.`;

    return explanation;
  }

  /**
   * PROMPT 3: Explain a specific citation issue (On-Click)
   */
  static async explainCitationIssue(
    issueContext: {
      textSpan: string;
      detectedPattern: string;
      expectedStyle: string;
      surroundingContext: string;
    }
  ) {
    const apiKey = await SecretsService.getOpenAiApiKey();
    const openaiProvider = createOpenAI({ apiKey: apiKey || undefined });

    // Input construction
    const inputContent = `
[INPUT DATA]
Flagged Text: "${issueContext.textSpan}"
Detected Pattern: ${issueContext.detectedPattern}
Expected Style: ${issueContext.expectedStyle}
Context: "...${issueContext.surroundingContext}..."
`;

    // Use streamText or just generateText depending on UI needs. 
    // Assuming UI expects a stream akin to chat, or a block. Let's use streamText for consistency.
    const result = await streamText({
      model: openaiProvider("gpt-4o-mini"),
      system: this.CITATION_EXPLANATION_PROMPT,
      messages: [{ role: "user", content: inputContent }],
      temperature: 0.2,
    });

    return result.toTextStreamResponse();
  }

  /**
   * PROMPT 4: Run full document citation audit
   */
  static async auditCitations(
    documentContent: string,
    citationStyle: string
  ) {
    const apiKey = await SecretsService.getOpenAiApiKey();
    const openaiProvider = createOpenAI({ apiKey: apiKey || undefined });

    const inputContent = `
[AUDIT REQUEST]
Citation Style Target: ${citationStyle}
Document Content:
${documentContent.slice(0, 50000)} // Truncate to safety limit
`;

    const result = await streamText({
      model: openaiProvider("gpt-4o-mini"), // Or gpt-4o for complex audits
      system: this.CITATION_AUDIT_PROMPT,
      messages: [{ role: "user", content: inputContent }],
      temperature: 0.1,
      // response_format: { type: "json_object" } // enforcing JSON if model supports it, but streamText might output raw.
      // We instructed JSON in prompt.
    });

    return result.toTextStreamResponse();
  }
}

const CHAT_MODEL_IDS = new Set(["gpt-4o-mini", "gpt-4.1-mini", "gpt-4o"]);
const LOCKED_PREMIUM_MODELS = new Set([
  "grok-4.7",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "claude-opus-5.5",
  "claude-sonnet-5.5",
  "gemini-4",
]);

function isLockedPremiumModel(requested?: string): boolean {
  return !!requested && LOCKED_PREMIUM_MODELS.has(requested);
}

function resolveChatModel(requested?: string): string {
  return requested && CHAT_MODEL_IDS.has(requested) ? requested : "gpt-4o-mini";
}

function modeInstruction(mode?: string): string {
  if (mode === "research") {
    return `MODE: RESEARCH
Find and link sources for the claim. Call searchExternalSources. Use the library and the web results when they are present. Every paper needs a title and a URL. Do not write or rewrite the student's text.`;
  }
  if (mode === "plan") {
    return `MODE: PLAN
Return a short ordered plan of citation and evidence steps. Do not draft sentences for the paper.`;
  }
  return `MODE: AGENT
Carry out the accepted suggestion in one reply. Say whether a citation is needed, name linked sources, and include web links when web results are present. Do not write the student's paragraph.`;
}

function searchQueryFromMessage(content: string): string {
  const quoted = content.match(/"([^"]{12,300})"/);
  const raw = (quoted?.[1] || content).replace(/\s+/g, " ").trim();
  return raw.slice(0, 240);
}

const CHAT_HISTORY_LIMIT = 12;
const CHAT_MESSAGE_CHARS = 8000;
const SELECTED_PASSAGE_CHARS = 4000;

function slimSource(source: {
  title?: string;
  year?: string | number;
  authors?: unknown;
  abstract?: string;
}) {
  return {
    title: source.title,
    year: source.year,
    authors: source.authors,
    abstract:
      typeof source.abstract === "string"
        ? source.abstract.slice(0, 400)
        : undefined,
  };
}

/** Keep the model, the credit count, and stored history on the excerpt, not the manuscript. */
function boundAiChatPayload(messages: any[], context: ChatContext) {
  const boundedMessages = (Array.isArray(messages) ? messages : [])
    .slice(-CHAT_HISTORY_LIMIT)
    .map((message) => ({
      ...message,
      content:
        typeof message?.content === "string"
          ? message.content.slice(0, CHAT_MESSAGE_CHARS)
          : message?.content,
    }));

  const sources = Array.isArray(context?.projectSources)
    ? context.projectSources.slice(0, 8).map((source) => slimSource(source))
    : context?.projectSources;

  return {
    messages: boundedMessages,
    context: {
      ...context,
      documentContent: plainExcerpt(
        context?.documentContent,
        context?.isPdfAnnotator ? PDF_EXCERPT_CHARS : MANUSCRIPT_EXCERPT_CHARS,
      ),
      pdfAnnotations: Array.isArray(context?.pdfAnnotations)
        ? context.pdfAnnotations.slice(0, PDF_ANNOTATION_LIMIT)
        : undefined,
      selectedText: (context?.selectedText || "").slice(0, SELECTED_PASSAGE_CHARS),
      projectSources: sources,
    },
  };
}

// Approximate input word count for credit cost. Output words are only known
// once the (detached) client stream finishes, so we charge on input as a
// conservative floor — output overage is reconciled by the nightly job.
function countInputWords(messages: any[], context: ChatContext): number {
  let text = "";
  for (const m of messages || []) {
    if (typeof m?.content === "string") text += " " + m.content;
  }
  if (context?.documentContent) text += " " + context.documentContent;
  if (context?.selectedText) text += " " + context.selectedText;
  if (context?.projectTitle) text += " " + context.projectTitle;
  if (context?.projectDescription) text += " " + context.projectDescription;
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length;
}
