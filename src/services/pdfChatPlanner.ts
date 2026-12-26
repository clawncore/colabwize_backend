import { generateText } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { z } from "zod";

/**
 * Cheap "understand the question first" pass. It resolves follow-ups ("what about its sample?"),
 * works out which claim from the user's manuscript is being tested, and writes retrieval queries
 * that actually match how the PDF phrases things.
 */

export const PDF_INTENTS = [
  "claim_check",
  "summary",
  "methods",
  "results",
  "critique",
  "explain",
  "compare",
  "cite",
  "other",
] as const;
export type PdfIntent = (typeof PDF_INTENTS)[number];

export interface PdfChatPlan {
  intent: PdfIntent;
  /** The user's question rewritten so it stands alone (no "it", "that", "our claim"). */
  standalone: string;
  /** 1-3 retrieval queries phrased the way the PDF would phrase the answer. */
  queries: string[];
  /** The claim from the user's manuscript being tested, when there is one. */
  claim?: string;
  usesManuscript: boolean;
  /** Tokens the planning call used (0 when the rule-based plan was used). */
  tokens: number;
}

const planSchema = z.object({
  intent: z.enum(PDF_INTENTS).catch("other"),
  standalone: z.string().min(1).max(600),
  queries: z.array(z.string().min(2).max(240)).min(1).max(3),
  claim: z.string().max(500).optional().nullable(),
  usesManuscript: z.boolean().catch(false),
});

export const INTENT_LABELS: Record<PdfIntent, string> = {
  claim_check: "checking a claim against the paper",
  summary: "summarizing the paper",
  methods: "examining the methods",
  results: "reading the results",
  critique: "critiquing the evidence",
  explain: "explaining a concept",
  compare: "comparing with your work",
  cite: "finding citable evidence",
  other: "answering your question",
};

const SELF_REFERENCE = /\b(our|my|the user'?s?)\s+(paper|draft|manuscript|claim|argument|thesis|hypothesis|essay|work|section|introduction|results|discussion)\b|\bour\b|\bmy (claim|paper|draft)\b/i;
const CLAIM_CHECK = /\b(support|supports|supported|back up|backs up|contradict|consistent with|agree with|cite|evidence for|prove|validate|corroborat)/i;

/** Rule-based plan used when the model call fails or times out. */
export function fallbackPlan(message: string, selectedText?: string): PdfChatPlan {
  const queries = [message.slice(0, 240)];
  if (selectedText?.trim()) queries.push(selectedText.trim().slice(0, 240));
  const refersToSelf = SELF_REFERENCE.test(message);
  return {
    intent: refersToSelf && CLAIM_CHECK.test(message) ? "claim_check" : "other",
    standalone: message,
    queries: queries.slice(0, 3),
    usesManuscript: refersToSelf,
    tokens: 0,
  };
}

export function refersToManuscript(message: string): boolean {
  return SELF_REFERENCE.test(message);
}

/**
 * The model pass only pays off when there is something to resolve: a reference to the user's own
 * paper, or a short follow-up that leans on earlier turns. Standalone questions skip it.
 */
export function needsPlanning(message: string, historyLength: number, hasManuscript: boolean): boolean {
  if (hasManuscript && SELF_REFERENCE.test(message)) return true;
  return historyLength > 0 && message.trim().length < 240;
}

export async function planPdfChat(input: {
  apiKey: string;
  message: string;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  paperTitle: string;
  manuscriptContext?: string;
  selectedText?: string;
  signal?: AbortSignal;
}): Promise<PdfChatPlan> {
  const fallback = fallbackPlan(input.message, input.selectedText);
  try {
    const provider = createOpenAI({ apiKey: input.apiKey });
    const recent = input.history
      .slice(-4)
      .map((turn) => `${turn.role === "user" ? "User" : "Assistant"}: ${turn.content.slice(0, 400)}`)
      .join("\n");

    const timeout = AbortSignal.timeout(9000);
    const { text, usage } = await generateText({
      model: provider("gpt-4o-mini"),
      temperature: 0,
      abortSignal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
      system: `You prepare retrieval for a research assistant. The user is reading a PDF ("${input.paperTitle}") while writing their own manuscript.
Words like "our paper", "my paper", "our claim", "my draft" refer to the USER'S MANUSCRIPT (never the PDF).
Return ONLY compact JSON with keys:
- intent: one of ${PDF_INTENTS.join(" | ")}
- standalone: the user's latest message rewritten so it is fully self-contained (resolve pronouns and follow-ups using the conversation; name the claim or topic explicitly)
- queries: 1-3 search queries (<=25 words each) written the way the PDF itself would phrase the relevant evidence: key terms, measures, populations, findings. If the user asks whether the PDF supports a claim, derive the queries from that claim.
- claim: when the user is testing a claim from their manuscript, state that claim in one sentence using the manuscript text; otherwise omit
- usesManuscript: true when the answer depends on the user's manuscript`,
      prompt: `${recent ? `Conversation so far:\n${recent}\n\n` : ""}${
        input.manuscriptContext ? `User's manuscript (excerpt):\n${input.manuscriptContext.slice(0, 2500)}\n\n` : "No manuscript is linked.\n\n"
      }${input.selectedText ? `Passage selected in the PDF: "${input.selectedText.slice(0, 600)}"\n\n` : ""}Latest user message: ${input.message}`,
    });

    const json = /\{[\s\S]*\}/.exec(text)?.[0];
    if (!json) return fallback;
    const parsed = planSchema.safeParse(JSON.parse(json));
    if (!parsed.success) return fallback;

    const plan = parsed.data;
    const queries = [...new Set(plan.queries.map((q) => q.trim()).filter(Boolean))];
    if (input.selectedText?.trim() && queries.length < 3) {
      queries.push(input.selectedText.trim().slice(0, 240));
    }
    return {
      intent: plan.intent,
      standalone: plan.standalone.trim(),
      queries: queries.length ? queries : fallback.queries,
      claim: plan.claim?.trim() || undefined,
      usesManuscript: plan.usesManuscript,
      tokens: usage?.totalTokens ?? 0,
    };
  } catch {
    return fallback;
  }
}
