import {
  Hocuspocus,
  onLoadDocumentPayload,
  onStoreDocumentPayload,
  onDisconnectPayload,
  onAwarenessUpdatePayload,
  onChangePayload,
} from "@hocuspocus/server";
import { WebSocketServer } from "ws";
import logger from "../../monitoring/logger";
import { prisma } from "../../lib/prisma";
import { AuthService } from "../supabase/auth-service";
// Tiptap Extensions
import { TiptapTransformer } from "@hocuspocus/transformer";
import StarterKit from "@tiptap/starter-kit";
import { Table } from "@tiptap/extension-table";
import { TableCell } from "@tiptap/extension-table-cell";
import { TableHeader } from "@tiptap/extension-table-header";
import { TableRow } from "@tiptap/extension-table-row";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import Superscript from "@tiptap/extension-superscript";
import Subscript from "@tiptap/extension-subscript";
import { TextAlign } from "@tiptap/extension-text-align";
import { Typography } from "@tiptap/extension-typography";
import { TextStyle } from "@tiptap/extension-text-style";
import Color from "@tiptap/extension-color";
import FontFamily from "@tiptap/extension-font-family";
import Underline from "@tiptap/extension-underline";
import Link from "@tiptap/extension-link";
import { generateJSON } from "@tiptap/html";
import { Window } from "happy-dom";
import { createHash, randomUUID } from "crypto";
import * as Y from "yjs";
import { AuthorshipEvidenceService } from "../../services/authorshipEvidenceService";
import { countTextDelta } from "../../services/authorshipScore";

// Initialize a DOM environment for Tiptap's generateJSON to work in Node.js
const dom = new Window();
(global as any).window = dom;
(global as any).document = dom.document;
(global as any).Node = dom.Node;
(global as any).Element = dom.Element;
(global as any).HTMLElement = dom.HTMLElement;

// Custom Extensions (Synchronized with Frontend)
import { AuthorBlockExtension } from "../../extensions/AuthorBlockExtension";
import { AuthorExtension } from "../../extensions/AuthorExtension";
import { CalloutBlockExtension } from "../../extensions/CalloutBlockExtension";
import { CoverPageExtension } from "../../extensions/CoverPageExtension";
import { CustomCodeBlockExtension } from "../../extensions/CustomCodeBlockExtension";
import { KeywordsExtension } from "../../extensions/KeywordsExtension";
import { ListExtension } from "../../extensions/ListExtension";
import { PricingTableExtension } from "../../extensions/PricingTableExtension";
import { QuoteBlockExtension } from "../../extensions/QuoteBlockExtension";
import { SectionExtension } from "../../extensions/SectionExtension";
import { VisualElementExtension } from "../../extensions/VisualElementExtension";
import { HighlightExtension } from "../../extensions/HighlightExtension";
import { CitationNode } from "../../extensions/CitationNode";
import { GrammarExtension } from "../../extensions/GrammarExtension";
import { AITrackingExtension } from "../../extensions/AITrackingExtension";
import { MathExtension } from "../../extensions/MathExtension";
import { PlaceholderMarkExtension } from "../../extensions/PlaceholderMarkExtension";
import { EnhancedFigureNode } from "../../extensions/EnhancedFigureNode";
import { ImageExtension } from "../../extensions/ImageExtension";
import { AuthorshipExtension } from "../../extensions/AuthorshipExtension";
import { BibliographyEntry } from "../../extensions/BibliographyNode";
import { ColumnLayoutExtension } from "../../extensions/ColumnLayoutExtension";
import { UserHighlightExtension } from "../../extensions/UserHighlightExtension";
import { FontSize } from "../../extensions/FontSizeExtension";
import { TextBlockStyle } from "../../extensions/TextBlockStyleExtension";
import { PageBreak } from "../../extensions/PageBreakExtension";
import { Footnote } from "../../extensions/FootnoteExtension";

interface onAuthenticatePayload {
  token: string;
  documentName: string;
  parameters?: {
    token?: string;
    [key: string]: any; // Allow additional parameters
  };
  connection?: {
    token?: string;
    [key: string]: any; // Allow additional connection properties
  };
  [key: string]: any; // Allow additional properties in the payload
}

interface QueuedAuthorshipUpdate {
  projectId: string;
  documentName: string;
  context: {
    id?: string;
    serverSessionId?: string;
    clientSessionId?: string;
  };
  receivedAt: Date;
  firstReceivedAt: Date;
  maxInsertedChars: number;
  insertedChars: number;
  deletedChars: number;
  updateCount: number;
  updateHash: string;
}

// Cache to store content hashes to avoid unnecessary database writes
const lastStoredContentHashes = new Map<string, string>();
// Word counts written by this process. A blank snapshot may replace a paper
// only after this process has already stored that paper's text.
const lastStoredWordCounts = new Map<string, number>();

/**
 * Detect and collapse whole-document repetition in a Tiptap document JSON.
 *
 * Corruption pattern observed in production: the document's block sequence is
 * repeated N times (content === [A, B, …, A, B, …]). This is almost never
 * legitimate author content, so we keep a single copy. Consecutive-identical
 * single paragraphs are intentionally NOT collapsed here to avoid dropping
 * legitimate repetition.
 *
 * Returns the (possibly) cleaned content plus how many nodes were removed.
 */
export function dedupeTiptapContent(input: any): {
  content: any;
  removed: number;
  repetitions: number;
} {
  if (!input || !Array.isArray(input.content) || input.content.length < 4) {
    return { content: input, removed: 0, repetitions: 1 };
  }

  const nodes = input.content as any[];

  // Whole-document repetition: find the smallest repeating unit.
  for (let unit = 1; unit <= Math.floor(nodes.length / 2); unit++) {
    const firstChunk = nodes.slice(0, unit);
    const firstStr = JSON.stringify(firstChunk);
    let isRepeating = true;
    for (let i = unit; i < nodes.length; i += unit) {
      const chunk = nodes.slice(i, i + unit);
      if (chunk.length !== unit) break; // trailing partial chunk
      if (JSON.stringify(chunk) !== firstStr) {
        isRepeating = false;
        break;
      }
    }
    if (isRepeating) {
      const repetitions = Math.round(nodes.length / unit);
      return {
        content: { ...input, content: firstChunk },
        removed: nodes.length - unit,
        repetitions,
      };
    }
  }

  return { content: input, removed: 0, repetitions: 1 };
}

export function getCollabExtensions() {
  return [
    StarterKit.configure({
      history: false, // Collaborative mode handles history via Yjs
    } as any),
    Table.configure({ resizable: true }),
    TableRow,
    TableHeader,
    TableCell,
    TaskList,
    TaskItem.configure({ nested: true }),
    Superscript,
    Subscript,
    HighlightExtension,
    TextAlign.configure({ types: ["heading", "paragraph"] }),
    Typography,
    TextStyle,
    Color,
    FontFamily,
    Underline,
    Link.configure({ openOnClick: false }),
    UserHighlightExtension,
    FontSize,
    TextBlockStyle,
    PageBreak,
    Footnote,
    AITrackingExtension,
    AuthorBlockExtension,
    AuthorExtension,
    CalloutBlockExtension,
    CitationNode,
    CoverPageExtension,
    CustomCodeBlockExtension,
    EnhancedFigureNode,
    GrammarExtension,
    KeywordsExtension,
    ListExtension,
    MathExtension,
    PlaceholderMarkExtension,
    PricingTableExtension,
    QuoteBlockExtension,
    SectionExtension,
    VisualElementExtension,
    ImageExtension,
    AuthorshipExtension,
    BibliographyEntry,
    ColumnLayoutExtension,
  ];
}

export class HocuspocusCollaborationServer {
  private server: Hocuspocus;
  private wss: WebSocketServer;
  private port: number;
  private updateQueue = new Map<string, QueuedAuthorshipUpdate>();
  private isProcessingQueue = false;
  private updateQueueTimer: NodeJS.Timeout | null = null;
  private documentText = new Map<string, string>();

  private getExtensions() {
    return getCollabExtensions();
  }

  private calculateWordCount(content: any): number {
    if (!content) return 0;

    let text = "";
    const extractText = (node: any) => {
      if (node.type === "text" && node.text) {
        text += node.text + " ";
      }
      if (node.content && Array.isArray(node.content)) {
        node.content.forEach(extractText);
      }
    };

    extractText(content);
    return text.trim().split(/\s+/).filter(Boolean).length;
  }

  constructor(port?: number) {
    const self = this;
    this.port = port || 9081;
    this.wss = new WebSocketServer({ noServer: true });
    logger.info(
      "[HP-DIAG][HP] HocuspocusCollaborationServer initialized with WebSocketServer({ noServer: true })",
    );
    this.wss.on("error", (error) => {
      logger.error("[HP-DIAG][HP] WSS Global Error:", error);
    });

    this.server = new Hocuspocus({
      // Only bind port if not multiplexing (handled by main server)
      port: port ? this.port : undefined,
      debounce: 1000,
      maxDebounce: 5000,
      timeout: 30000,
      unloadImmediately: true, // CRITICAL: Unload documents immediately when all clients disconnect to prevent stale data
      stopOnSignals: true,
      async onLoadDocument(data: onLoadDocumentPayload) {
        if (!data.documentName.startsWith("project-")) return null;

        const projectId = data.documentName.replace("project-", "");
        const startTime = Date.now();
        try {
          logger.info(`[HP] Loading document ${projectId}`, {
            documentName: data.documentName,
            timestamp: new Date().toISOString(),
          });

          const project = await prisma.project.findUnique({
            where: { id: projectId },
            select: { content: true },
          });

          // Define extensions locally for the static context if needed,
          // or use instance bound method if Hocuspocus allows it (which it does via constructor closure)
          const extensions = self.getExtensions();

          if (project && project.content) {
            let content = project.content;

            // Handle legacy HTML content (common in uploaded documents)
            if (typeof content === "string") {
              logger.info(
                `[HP] Document ${projectId} content is HTML, generating JSON...`,
              );
              try {
                content = generateJSON(content, extensions);
                logger.info(
                  `[HP] Successfully transformed HTML to JSON for document ${projectId}`,
                );
              } catch (convError) {
                logger.error(
                  `[HP] Failed to convert HTML to JSON for ${projectId}:`,
                  convError,
                );
                // Fallback to empty doc if conversion fails
                content = { type: "doc", content: [{ type: "paragraph" }] };
              }
            }

            // ── ROOT-CAUSE FIX: never serve duplicated content ──────────────
            // The DB may already hold a corrupted (duplicated) document from a
            // previous session where the Yjs doc accumulated repetition. If we
            // convert that duplication into the Yjs doc here, every connected
            // client receives it AND it gets re-persisted on the next store,
            // creating a self-sustaining corruption loop. Collapse whole-document
            // repetition before it is ever handed to a client.
            const loadDedupe = dedupeTiptapContent(content);
            if (loadDedupe.removed > 0) {
              logger.warn(
                `[HP] Collapsed ${loadDedupe.removed} duplicate top-level nodes from DB content for ${projectId} before serving (repetitions: ${loadDedupe.repetitions})`,
              );
              content = loadDedupe.content;
            }

            // CRITICAL DIAGNOSTIC: Check for duplicate content in database
            const contentStr = JSON.stringify(content);
            const contentObj = typeof content === "string" ? JSON.parse(content) : content;
            const paragraphs = contentObj?.content || [];

            // Check for consecutive duplicates
            let dupes = 0;
            if (paragraphs.length > 1) {
              for (let i = 0; i < paragraphs.length - 1; i++) {
                if (JSON.stringify(paragraphs[i]) === JSON.stringify(paragraphs[i + 1])) {
                  dupes++;
                }
              }
            }

            // Check for full document duplication
            let fullDupe = false;
            if (paragraphs.length > 3) {
              const mid = Math.floor(paragraphs.length / 2);
              const firstHalf = paragraphs.slice(0, mid);
              const secondHalf = paragraphs.slice(mid);
              if (JSON.stringify(firstHalf) === JSON.stringify(secondHalf)) {
                fullDupe = true;
              }
            }

            if (dupes > 0 || fullDupe) {
              logger.error(
                `[HP] CRITICAL: Database content for ${projectId} has duplication:`,
                { dupes, fullDupe, paragraphs: paragraphs.length }
              );
            }

            const duration = Date.now() - startTime;
            logger.info(
              `[HP] Document ${projectId} loaded and transformed in ${duration}ms`,
              {
                contentSize: contentStr.length,
                paragraphs: paragraphs.length,
                dupes,
                fullDupe,
              },
            );
            const ydoc = TiptapTransformer.extensions(extensions as any).toYdoc(
              content,
              "default",
            );
            self.rememberPlainText(projectId, ydoc);
            return ydoc;
          } else if (project) {
            logger.info(
              `Project ${projectId} exists but content is empty, returning default structure`,
            );
            // Return empty project structure if project exists but content is null
            const ydoc = TiptapTransformer.extensions(extensions as any).toYdoc(
              { type: "doc", content: [{ type: "paragraph" }] },
              "default",
            );
            self.rememberPlainText(projectId, ydoc);
            return ydoc;
          } else {
            logger.warn(`Project ${projectId} not found in database`);
          }
        } catch (error) {
          logger.error(`Failed to load document ${projectId}:`, error);
        }
        return null;
      },
      async onStoreDocument(data: onStoreDocumentPayload) {
        const { document, documentName } = data;
        try {
          if (!documentName.startsWith("project-")) return;
          const projectId = documentName.replace("project-", "");

          // Use TiptapTransformer to correctly serialize Yjs document to Tiptap JSON
          const extensions = self.getExtensions();
          let content: any = TiptapTransformer.extensions(
            extensions as any,
          ).fromYdoc(document, "default");

          // ── Defense against duplicated content ──────────────────────────────
          // If the Yjs document somehow accumulated duplicated content (e.g. a
          // client reconnect race), never persist the duplication. Detect and
          // collapse it before writing to the database so the corruption does
          // not get stored and re-served on the next load.
          const dedupeResult = dedupeTiptapContent(content);
          if (dedupeResult.removed > 0) {
            logger.warn(
              `[HP] Removed ${dedupeResult.removed} duplicate top-level nodes before storing ${projectId}`,
              { projectId, repetitions: dedupeResult.repetitions },
            );
            content = dedupeResult.content;
          }

          logger.info(`Attempting to store document ${projectId}`, {
            documentName,
            contentSize: content ? JSON.stringify(content).length : 0,
            timestamp: new Date().toISOString(),
          });

          if (!content || (content as any).content?.length === 0) {
            logger.warn(
              "Attempted to store empty or invalid document, skipping",
              { projectId },
            );
            return;
          }

          // Manual validation logic removed in favor of TiptapTransformer.fromYdoc
          // which correctly handles the schema and type mappings

          // Calculate hash and word count OUTSIDE the transaction to minimize lock time
          const contentHash = JSON.stringify(content);
          const lastHash = lastStoredContentHashes.get(projectId);
          const wordCount = self.calculateWordCount(content);

          // Skip storing if content hasn't changed
          if (contentHash === lastHash && lastHash !== undefined) {
            logger.info("Document content unchanged, skipping store", {
              projectId,
              timestamp: new Date().toISOString(),
            });
            return;
          }

          // A refresh can connect an empty Y.Doc before the saved paper arrives.
          // Refuse that first blank write when Postgres already has the manuscript.
          // A later write in this same process may store a real deletion.
          const rememberedWords = lastStoredWordCounts.get(projectId);
          if (wordCount === 0 && rememberedWords === undefined) {
            const existing = await prisma.project.findUnique({
              where: { id: projectId },
              select: { word_count: true },
            });
            if ((existing?.word_count ?? 0) > 20) {
              logger.warn(
                "Skipped blank collaboration snapshot over an existing manuscript",
                { projectId, storedWords: existing?.word_count },
              );
              return;
            }
          }

          logger.info(`Storing document ${projectId} without reading it back`);

          // updateMany writes the manuscript and returns a count. A find/update
          // that selects content pulls the whole JSON out of Postgres on every
          // save, which is the egress this path used to spend. The in-memory
          // hash above already skipped an unchanged document.
          const stored = await prisma.project.updateMany({
            where: { id: projectId },
            data: {
              content: content,
              word_count: wordCount,
              updated_at: new Date(),
            },
          });

          if (stored.count === 0) {
            throw new Error(`Project not found: ${projectId}`);
          }

          lastStoredContentHashes.set(projectId, contentHash);
          lastStoredWordCounts.set(projectId, wordCount);

          logger.info("Document stored in database (no version created)", {
            projectId,
            timestamp: new Date().toISOString(),
            message: "Frequent save for CRDT protection, not versioning",
          });
        } catch (error) {
          logger.error("Error storing document:", {
            error: (error as Error).message || error,
            stack: (error as Error).stack,
            documentName,
            timestamp: new Date().toISOString(),
          });
        }
      },
      async onChange(data: onChangePayload) {
        if (!data.documentName.startsWith("project-")) return;

        const projectId = data.documentName.replace("project-", "");
        const context = (data.context || {}) as {
          id?: string;
          serverSessionId?: string;
          clientSessionId?: string;
        };

        if (!context.id || !context.serverSessionId) {
          logger.warn("Skipping authorship update evidence: missing context", {
            projectId,
            context,
          });
          return;
        }

        self.recordObservedDelta(
          projectId,
          data.documentName,
          data.document,
          (data as { update?: Uint8Array }).update,
          context,
        );
      },
      async onAuthenticate(data: onAuthenticatePayload) {
        const { token, documentName, parameters } = data;

        logger.info(
          `[HP-DIAG][HP] Authenticating for document: ${documentName}`,
          {
            hasToken: !!token,
            tokenType: typeof token,
            tokenLength: token?.length,
            parameters: parameters ? Object.keys(parameters) : "none",
          },
        );
        const authStartTime = Date.now();

        // Log the authentication attempt
        logger.info("[HP-DIAG][HP] WebSocket connection attempt", {
          documentName,
          documentNameType: typeof documentName,
          documentNameLength: documentName?.length,
          documentNamePreview: documentName
            ? documentName.substring(0, 100)
            : null,
          hasToken: !!token,
          hasParameters: !!parameters,
          timestamp: new Date().toISOString(),
        });

        try {
          // Helper function to safely stringify objects with circular references
          const safeStringify = (obj: any, space = 2) => {
            const seen = new WeakSet();
            return JSON.stringify(
              obj,
              (key, val) => {
                if (val != null && typeof val == "object") {
                  if (seen.has(val)) return "[Circular]";
                  seen.add(val);
                }
                return val;
              },
              space,
            );
          };

          logger.info("Full authentication data received", {
            documentName,
            token: token ? `${token.substring(0, 10)}...` : null,
            tokenLength: token?.length || 0,
            hasParameters: !!parameters,
            parameters: parameters ? Object.keys(parameters) : null,
            parametersToken: parameters?.token
              ? `${parameters.token.substring(0, 10)}...`
              : null,
            parametersTokenLength: parameters?.token?.length || 0,
            allDataKeys: Object.keys(data),
            dataSample: safeStringify(data).substring(0, 500),
            documentNameParts: documentName?.split("?"),
            timestamp: new Date().toISOString(),
          });

          logger.info("Detailed data inspection", {
            hasTokenDirectly: !!token,
            hasTokenInParameters: !!(parameters && parameters.token),
            hasTokenInConnection: !!(data as any).connection?.token,
            hasTokenInData: !!(data as any).token,
            hasTokenInAuth: !!(data as any).auth?.token,
            hasTokenInConnectionParameters: !!(data as any).connectionParameters
              ?.token,
            documentNameContainsQuery: documentName?.includes("?"),
            documentNameQueryParams: documentName?.split("?")[1],
          });

          logger.info("Raw data structure inspection", {
            dataKeys: Object.keys(data),
            hasConnection: !!(data as any).connection,
            connectionType: (data as any).connection
              ? typeof (data as any).connection
              : null,
            hasRequest: !!(data as any).request,
            requestType: (data as any).request
              ? typeof (data as any).request
              : null,
            hasInstance: !!(data as any).instance,
            instanceType: (data as any).instance
              ? typeof (data as any).instance
              : null,
          });

          logger.debug("Raw authentication data", {
            rawDataKeys: Object.keys(data),
            rawParameters: parameters,
            rawToken: token,
          });

          // Try to extract the token from various possible locations
          let authToken = token;
          if (!authToken && parameters && parameters.token) {
            authToken = parameters.token;
          }
          if (!authToken && (data as any).token) {
            authToken = (data as any).token;
          }
          if (!authToken && (data as any).connection?.token) {
            authToken = (data as any).connection.token;
          }
          if (!authToken && (data as any).connectionParameters?.token) {
            authToken = (data as any).connectionParameters.token;
          }
          if (!authToken && (data as any).auth?.token) {
            authToken = (data as any).auth.token;
          }

          // Try to extract token from documentName as query parameter
          if (!authToken) {
            try {
              const parts = documentName.split("?");
              logger.debug("Document name parts for token extraction", {
                parts: parts,
                partsLength: parts.length,
              });

              if (parts.length > 1) {
                const urlParams = new URLSearchParams(parts[1]);
                const urlToken = urlParams.get("token");

                logger.debug("URL token extraction result", {
                  hasUrlToken: !!urlToken,
                  urlTokenPreview: urlToken ? urlToken.substring(0, 10) : null,
                });

                if (urlToken) {
                  authToken = urlToken;
                }
              }
            } catch (urlError) {
              logger.debug("Could not parse token from URL", {
                error: urlError,
              });
            }
          }

          // Final attempt to extract token from documentName as URL
          if (!authToken) {
            try {
              let documentUrl;
              if (
                documentName.startsWith("http") ||
                documentName.startsWith("ws")
              ) {
                documentUrl = new URL(documentName);
              } else {
                documentUrl = new URL(`http://localhost/${documentName}`);
              }
              const urlToken = documentUrl.searchParams.get("token");

              logger.debug("Final token extraction attempt", {
                hasUrlToken: !!urlToken,
                urlTokenPreview: urlToken ? urlToken.substring(0, 10) : null,
              });

              if (urlToken) {
                authToken = urlToken;
              }
            } catch (urlError) {
              logger.debug("Could not parse documentName as URL", {
                error: urlError,
                documentName: documentName,
              });
            }
          }

          if (authToken) {
            logger.info("Token found", {
              source: token
                ? "direct"
                : parameters?.token
                  ? "parameters"
                  : "data",
              tokenLength: authToken.length,
              timestamp: new Date().toISOString(),
            });
          }

          // If no token found, reject the connection
          if (!authToken) {
            logger.warn("Authentication failed: No token provided", {
              documentName,
              tokenSources: {
                directToken: !!token,
                parametersToken: !!(parameters && parameters.token),
                dataToken: !!(data as any).token,
                connectionToken: !!(data as any).connection?.token,
                connectionParametersToken: !!(data as any).connectionParameters
                  ?.token,
                authToken: !!(data as any).auth?.token,
              },
              receivedData: {
                hasToken: !!token,
                hasParameters: !!parameters,
                parametersKeys: parameters ? Object.keys(parameters) : null,
                dataKeys: Object.keys(data),
              },
              timestamp: new Date().toISOString(),
            });

            logger.info("Sending AUTH_REQUIRED response to client");
            throw new Error("AUTH_REQUIRED");
          }

          let userRecord: any;
          try {
            logger.info("Using AuthService.supabase for token verification");

            const supabaseClient = await AuthService.supabase;

            logger.info("Attempting Supabase getUser verification", {
              tokenPreview: authToken
                ? `${authToken.substring(0, 10)}...`
                : "NONE",
              tokenLength: authToken?.length,
            });

            const result = await supabaseClient.auth.getUser(authToken);
            const { data: userData, error } = result;

            if (error || !userData?.user) {
              logger.warn("Authentication failed: Supabase Auth error", {
                documentName,
                error: error?.message,
                errorCode: error?.code,
                errorStatus: error?.status,
                tokenExpired: error?.message?.includes("token is expired"),
                timestamp: new Date().toISOString(),
              });

              if (
                error?.message &&
                (error.message.includes("token is expired") ||
                  error.message.includes("Invalid JWT") ||
                  error.code === "invalid_jwt")
              ) {
                logger.warn(
                  "Token expired or invalid, requesting client to refresh",
                  {
                    documentName,
                    userId: (result.data as any)?.user?.id || "unknown",
                    errorCode: error?.code,
                    errorStatus: error?.status,
                    timestamp: new Date().toISOString(),
                  },
                );

                throw new Error("TOKEN_EXPIRED");
              }

              throw new Error("AUTH_FAILED");
            }

            userRecord = userData.user;
          } catch (error) {
            logger.warn("Authentication failed: Supabase Auth error", {
              documentName,
              error: (error as Error).message,
              stack: (error as Error).stack,
              timestamp: new Date().toISOString(),
            });

            if (
              (error as Error).message &&
              ((error as Error).message.includes("token is expired") ||
                (error as Error).message.includes("Invalid JWT"))
            ) {
              logger.warn(
                "Token expired or invalid, requesting client to refresh",
                {
                  documentName,
                  userId: (error as any).userId || "unknown",
                  timestamp: new Date().toISOString(),
                },
              );

              throw new Error("TOKEN_EXPIRED");
            }

              throw new Error("AUTH_FAILED");
          }

          if (!userRecord) {
            logger.warn("Authentication failed: No user found", {
              documentName,
              timestamp: new Date().toISOString(),
            });
            throw new Error("NO_USER");
          }

          // Extract project or workspace ID from document name
          const projectIdMatch = documentName.match(/^project-(.+)$/);
          const workspaceIdMatch = documentName.match(/^workspace-(.+)$/);

          if (!projectIdMatch && !workspaceIdMatch) {
            logger.warn("Invalid document name format", {
              documentName,
              timestamp: new Date().toISOString(),
            });
              throw new Error("INVALID_DOCUMENT");
          }

          let authenticatedId = "";
          let type = "";

          if (projectIdMatch) {
            authenticatedId = projectIdMatch[1];
            type = "project";
            try {
              // Check if user has access to the project
              const project = await prisma.project.findFirst({
                where: {
                  id: authenticatedId,
                  OR: [
                    { user_id: userRecord.id },
                    { collaborators: { some: { user_id: userRecord.id } } },
                    {
                      workspace: {
                        members: { some: { user_id: userRecord.id } },
                      },
                    },
                  ],
                },
              });

                if (!project) {
                 logger.warn("User access denied to project", {
                   documentName,
                   userId: userRecord.id,
                   projectId: authenticatedId,
                   timestamp: new Date().toISOString(),
                 });
                  throw new Error("ACCESS_DENIED");
               }
            } catch (dbError) {
              logger.error("Database error during project authentication", {
                documentName,
                userId: userRecord.id,
                error: (dbError as Error).message,
              });
              throw new Error("DB_ERROR");
            }
          } else if (workspaceIdMatch) {
            authenticatedId = workspaceIdMatch[1];
            type = "workspace";
            try {
              // Check if user is a member of the workspace
              const workspaceMember = await prisma.workspaceMember.findFirst({
                where: {
                  workspace_id: authenticatedId,
                  user_id: userRecord.id,
                },
              });

               if (!workspaceMember) {
                 logger.warn("User access denied to workspace", {
                   documentName,
                   userId: userRecord.id,
                   workspaceId: authenticatedId,
                   timestamp: new Date().toISOString(),
                 });
                  throw new Error("ACCESS_DENIED");
               }
            } catch (dbError) {
              logger.error("Database error during workspace authentication", {
                documentName,
                userId: userRecord.id,
                error: (dbError as Error).message,
              });
              throw new Error("DB_ERROR");
            }
          }

          const authDuration = Date.now() - authStartTime;
          const serverSessionId = randomUUID();
          const socketId = (data as any).connection?.socketId || (data as any).socketId || null;

          logger.info("[HP] User authenticated successfully", {
            documentName,
            userId: userRecord.id,
            userEmail: userRecord.email,
            id: authenticatedId,
            type,
            serverSessionId,
            duration_ms: authDuration,
            timestamp: new Date().toISOString(),
          });

          if (type === "project") {
            try {
              await prisma.authorshipCollaborationSession.create({
                data: {
                  project_id: authenticatedId,
                  user_id: userRecord.id,
                  server_session_id: serverSessionId,
                  client_session_id: parameters?.sessionId || null,
                  socket_id: socketId,
                  status: "active",
                  metadata: {
                    documentName,
                    authenticatedAt: new Date().toISOString(),
                  },
                },
              });
            } catch (sessionError) {
              logger.warn("Failed to create authorship collaboration session", {
                error: sessionError,
                projectId: authenticatedId,
                userId: userRecord.id,
                serverSessionId,
              });
            }
          }

          // Return user information for the WebSocket connection.
          // This context is used by Hocuspocus hooks and future authorship attribution.
          return {
            id: userRecord.id,
            name:
              userRecord.user_metadata?.full_name ||
              userRecord.email?.split("@")[0] ||
              "User",
            email: userRecord.email,
            serverSessionId,
            clientSessionId: parameters?.sessionId || null,
          };
          } catch (error) {
            logger.error("Authentication error", {
              documentName,
              error: (error as Error).message,
              stack: (error as Error).stack,
              timestamp: new Date().toISOString(),
            });
            throw new Error((error as Error).message || "AUTH_FAILED");
          }
      },

      async onDisconnect(data: onDisconnectPayload) {
        const { documentName, socketId, context } = data;
        void self.processUpdateQueue();
        const disconnectContext = (context || {}) as {
          id?: string;
          serverSessionId?: string;
          clientSessionId?: string;
        };
        logger.info("Client disconnected", {
          documentName,
          socketId,
          timestamp: new Date().toISOString(),
        });

        // Only handle project-specific presence cleanup
        if (documentName.startsWith("project-")) {
          try {
            const projectId = documentName.replace("project-", "");
            const userId = disconnectContext.id;
            if (projectId && userId) {
              // Update user presence to offline in the database
              try {
                await prisma.$transaction([
                  prisma.collaboratorPresence.update({
                    where: {
                      project_id_user_id: {
                        project_id: projectId,
                        user_id: userId,
                      },
                    },
                    data: {
                      last_active_at: new Date(),
                    },
                  }).catch(() => undefined),
                  prisma.authorshipCollaborationSession.updateMany({
                    where: {
                      project_id: projectId,
                      user_id: userId,
                      status: "active",
                      ...(disconnectContext.serverSessionId
                        ? { server_session_id: disconnectContext.serverSessionId }
                        : {}),
                    },
                    data: {
                      status: "disconnected",
                      disconnected_at: new Date(),
                    },
                  }),
                ]);

                logger.info("User marked as offline in presence database", {
                  project_id: projectId,
                  user_id: userId,
                  timestamp: new Date().toISOString(),
                });
              } catch (presenceError) {
                logger.error("Error updating user presence on disconnect:", {
                  error: (presenceError as Error).message,
                  project_id: projectId,
                  user_id: userId,
                  timestamp: new Date().toISOString(),
                });
              }
            }
          } catch (error) {
            logger.error("Error marking user as offline in presence system:", {
              error,
              documentName,
              socketId,
            });
          }
        }
      },

      async onAwarenessUpdate(data: onAwarenessUpdatePayload) {
        const { documentName, added, updated, removed } = data;
        logger.debug("Awareness updated", {
          documentName,
          added,
          updated,
          removed,
          timestamp: new Date().toISOString(),
        });
      },
    });
  }

  async start(): Promise<void> {
    try {
      await this.server.listen();
      logger.info(`Hocuspocus server started on port ${this.port}`, {
        port: this.port,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      logger.error("Failed to start Hocuspocus server", {
        error: (error as Error).message,
        stack: (error as Error).stack,
        port: this.port,
        timestamp: new Date().toISOString(),
      });
      throw error;
    }
  }

  async stop(): Promise<void> {
    try {
      await this.server.destroy();
      logger.info("Hocuspocus server stopped", {
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      logger.error("Error stopping Hocuspocus server", {
        error: (error as Error).message,
        stack: (error as Error).stack,
        timestamp: new Date().toISOString(),
      });
    }
  }

  public handleUpgrade(request: any, socket: any, head: any) {
    const url = request.url;
    logger.info(`[HP-DIAG][HP] handleUpgrade called for URL: ${url}`, {
      headers: request.headers,
      socketWritable: socket.writable,
      socketReadable: socket.readable,
      headLength: head?.length,
    });

    socket.on("error", (err: any) => {
      logger.error(
        `[HP-DIAG][HP] Socket Error during upgrade for ${url}:`,
        err,
      );
    });

    try {
      this.wss.handleUpgrade(request, socket, head, (ws: any) => {
        logger.info(
          `[HP-DIAG][HP] WebSocket upgrade successful for URL: ${request.url}`,
        );

        // Add raw listeners to debug silent failures
        ws.on("message", (msg: any) => {
          logger.info(`[HP-DIAG] Raw WS message received: ${msg.length} bytes`);
        });
        ws.on("close", (code: number, reason: Buffer) => {
          logger.info(
            `[HP-DIAG] Raw WS closed: ${code} ${reason?.toString() || ""}`,
          );
        });

        // Use any to bypass TS error for handleConnection parameters if needed
        (this.server as any).handleConnection(ws, request, {});
      });
    } catch (err) {
      logger.error(`[HP-DIAG][HP] Exception in handleUpgrade for ${url}:`, err);
      socket.destroy();
    }
  }

  getServerInstance() {
    return this.server;
  }

  private rememberPlainText(projectId: string, document: Y.Doc) {
    this.documentText.set(projectId, plainTextFromYDoc(document));
  }

  private recordObservedDelta(
    projectId: string,
    documentName: string,
    document: Y.Doc,
    update: Uint8Array | undefined,
    context: QueuedAuthorshipUpdate["context"],
  ) {
    const next = plainTextFromYDoc(document);
    const previous = this.documentText.get(projectId);
    this.documentText.set(projectId, next);
    if (previous === undefined) return;

    const delta = countTextDelta(previous, next);
    if (!delta || (delta.inserted === 0 && delta.deleted === 0)) return;

    const updateHash = createHash("sha256")
      .update(update && update.byteLength > 0 ? Buffer.from(update) : Buffer.from(`${delta.inserted}:${delta.deleted}`))
      .digest("hex");
    const queueKey = `${projectId}:${context.id}:${context.serverSessionId}`;
    const existing = this.updateQueue.get(queueKey);

    if (existing) {
      existing.insertedChars += delta.inserted;
      existing.maxInsertedChars = Math.max(existing.maxInsertedChars, delta.inserted);
      existing.deletedChars += delta.deleted;
      existing.updateCount += 1;
      existing.updateHash = updateHash;
      existing.receivedAt = new Date();
    } else {
      this.updateQueue.set(queueKey, {
        projectId,
        documentName,
        context,
        receivedAt: new Date(),
        firstReceivedAt: new Date(),
        maxInsertedChars: delta.inserted,
        insertedChars: delta.inserted,
        deletedChars: delta.deleted,
        updateCount: 1,
        updateHash,
      });
    }

    this.scheduleAuthorshipFlush();
  }

  private scheduleAuthorshipFlush() {
    if (this.updateQueueTimer) return;
    this.updateQueueTimer = setTimeout(() => {
      this.updateQueueTimer = null;
      void this.processUpdateQueue();
    }, 5000);
  }

  private async processUpdateQueue() {
    if (this.isProcessingQueue) {
      this.scheduleAuthorshipFlush();
      return;
    }
    this.isProcessingQueue = true;

    const queuedUpdates = Array.from(this.updateQueue.values());
    this.updateQueue.clear();
    if (this.updateQueueTimer) {
      clearTimeout(this.updateQueueTimer);
      this.updateQueueTimer = null;
    }

    try {
      for (const updateData of queuedUpdates) {
        try {
          await AuthorshipEvidenceService.recordServerObservedEdit({
            projectId: updateData.projectId,
            userId: updateData.context.id || "",
            sessionId: updateData.context.serverSessionId || "",
            clientSessionId: updateData.context.clientSessionId,
            updateHash: updateData.updateHash,
            receivedAt: updateData.receivedAt,
            insertedChars: updateData.insertedChars,
            deletedChars: updateData.deletedChars,
            editCount: updateData.updateCount,
            payload: {
              documentName: updateData.documentName,
              serverReceivedAt: updateData.receivedAt.toISOString(),
              firstReceivedAt: updateData.firstReceivedAt.toISOString(),
              maxInsertedChars: updateData.maxInsertedChars,
              evidenceKind: "yjs_update",
              updateCount: updateData.updateCount,
            },
          });
        } catch (error) {
          logger.error("Error recording authorship update evidence", {
            projectId: updateData.projectId,
            userId: updateData.context.id,
            error: (error as Error).message,
            timestamp: new Date().toISOString(),
          });
        }
      }
    } catch (error) {
      logger.error("Error processing update queue", {
        error: (error as Error).message,
        stack: (error as Error).stack,
        timestamp: new Date().toISOString(),
      });
    } finally {
      this.isProcessingQueue = false;
      if (this.updateQueue.size > 0) this.scheduleAuthorshipFlush();
    }
  }
}

function plainTextFromYDoc(document: Y.Doc): string {
  return readXmlText(document.getXmlFragment("default"));
}

function readXmlText(node: Y.XmlFragment | Y.XmlElement): string {
  let text = "";
  node.forEach((child) => {
    if (child instanceof Y.XmlText) {
      // XmlText.toString() serializes inline marks as XML tags.
      const operations: Array<{ insert?: unknown }> = child.toDelta();
      for (const { insert } of operations) {
        if (typeof insert === "string") text += insert;
      }
      return;
    }
    if (child instanceof Y.XmlElement) {
      text += readXmlText(child);
      if (
        child.nodeName === "paragraph" ||
        child.nodeName === "heading" ||
        child.nodeName === "listItem"
      ) {
        text += "\n";
      }
    }
  });
  return text;
}
