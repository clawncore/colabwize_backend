import express, { Request, Response } from "express";
import { z } from "zod";
import { AIChatService } from "../../services/aiChatService";
import { sendJsonResponse, sendErrorResponse } from "../../lib/api-response";

const saveSuggestionSchema = z.object({
  projectId: z.string().min(1).optional(),
  title: z.string().trim().min(1).max(80),
  userContent: z.string().trim().min(1).max(8000),
  assistantContent: z.string().trim().min(1).max(16000),
});

const router = express.Router();

/**
 * POST /api/chat
 * Stream chat response
 */
router.post("/", async (req: Request, res: Response) => {
  try {
    const { messages, context, sessionId } = req.body as any;
    const userId = (req as any).user?.id;

    console.log("Chat API Request received:", {
      userId,
      hasMessages: !!messages,
      messageCount: messages?.length,
      hasContext: !!context,
    });

    // Usage enforcement is handled inside AIChatService.streamChat using the correct
    // 'ai_chat' feature key. Do NOT add a redundant check here.
    const result = await AIChatService.streamChat(
      messages,
      context || { documentContent: "" },
      sessionId,
      userId,
    );

    // Forward status and headers
    res.status(result.status);
    result.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });

    // If the service returned a non-2xx (e.g. 403 limit reached), pipe the JSON body
    if (result.status >= 400) {
      const body = await result.text();
      return res.end(body);
    }

    // Pipe the web stream to express response
    if (result.body) {
      const reader = result.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(value);
        }
        res.end();
      } catch (err) {
        console.error("Stream error:", err);
        res.end();
      }
    } else {
      res.end();
    }
  } catch (error: any) {
    console.error("Chat API Error:", error);
    // If headers already sent (streaming started), we can't send JSON error
    if (!res.headersSent) {
      sendErrorResponse(res, 500, "Processing failed. Please try again.");
    }
  }
});

/**
 * POST /api/chat/session
 * Create a new chat session
 */
router.post("/session", async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    const { projectId, fileId, externalPaperId } = req.body;

    if (!userId) {
      return sendErrorResponse(res, 401, "Unauthorized");
    }

    const session = await AIChatService.createSession(
      userId,
      projectId,
      fileId,
      externalPaperId,
    );
    return sendJsonResponse(res, 200, session);
  } catch (error: any) {
    return sendErrorResponse(res, 500, "Processing failed. Please try again.");
  }
});

/**
 * POST /api/chat/suggestion
 * Store one suggestion the writer chose to keep. Unsaved runs are not written.
 */
router.post("/suggestion", async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    if (!userId) {
      return sendErrorResponse(res, 401, "Unauthorized");
    }
    const parsed = saveSuggestionSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendErrorResponse(res, 400, "That suggestion could not be saved.");
    }
    const session = await AIChatService.saveSuggestion(
      userId,
      parsed.data.title,
      parsed.data.userContent,
      parsed.data.assistantContent,
      parsed.data.projectId,
    );
    return sendJsonResponse(res, 200, session);
  } catch (error: any) {
    return sendErrorResponse(res, 500, "Processing failed. Please try again.");
  }
});

/**
 * GET /api/chat/sessions
 * List all chat sessions for user
 */
router.get("/sessions", async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    const { projectId, fileId, externalPaperId } = req.query;

    if (!userId) {
      return sendErrorResponse(res, 401, "Unauthorized");
    }

    const sessions = await AIChatService.getUserSessions(userId, {
      projectId: projectId as string,
      fileId: fileId as string,
      externalPaperId: externalPaperId as string,
    });
    return sendJsonResponse(res, 200, sessions);
  } catch (error: any) {
    return sendErrorResponse(res, 500, "Processing failed. Please try again.");
  }
});

/**
 * PATCH /api/chat/session/:sessionId
 * Update session (rename)
 */
router.patch("/session/:sessionId", async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    const { sessionId } = req.params;
    const { title } = req.body as { title: string };

    if (!userId) {
      return sendErrorResponse(res, 401, "Unauthorized");
    }

    const updatedSession = await AIChatService.updateSession(
      sessionId as string,
      userId,
      { title },
    );
    return sendJsonResponse(res, 200, updatedSession);
  } catch (error: any) {
    return sendErrorResponse(res, 500, "Processing failed. Please try again.");
  }
});

/**
 * DELETE /api/chat/session/:sessionId
 * Delete session
 */
router.delete("/session/:sessionId", async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    const { sessionId } = req.params;

    if (!userId) {
      return sendErrorResponse(res, 401, "Unauthorized");
    }

    await AIChatService.deleteSession(sessionId as string, userId);
    return sendJsonResponse(res, 200, { success: true });
  } catch (error: any) {
    return sendErrorResponse(res, 500, "Processing failed. Please try again.");
  }
});

/**
 * GET /api/chat/session/:sessionId
 * Get chat history
 */
router.get("/session/:sessionId", async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    const { sessionId } = req.params;

    if (!userId) {
      return sendErrorResponse(res, 401, "Unauthorized");
    }

    const history = await AIChatService.getSessionHistory(
      sessionId as string,
      userId,
    );
    return sendJsonResponse(res, 200, history);
  } catch (error: any) {
    return sendErrorResponse(res, 500, "Processing failed. Please try again.");
  }
});

// POST /api/chat/explain-flag
// Explain a specific originality flag
router.post("/explain-flag", async (req: Request, res: Response) => {
  try {
    const { flagType, context } = req.body;
    const explanation = await AIChatService.explainOriginalityFlag(
      flagType,
      context,
    );
    return sendJsonResponse(res, 200, explanation);
  } catch (error: any) {
    console.error("Explain Flag API Error:", error);
    return sendErrorResponse(res, 500, "Processing failed. Please try again.");
  }
});

// POST /api/chat/explain-citation
// Explain a citation rule
router.post("/explain-citation", async (req: Request, res: Response) => {
  try {
    const { ruleType, context } = req.body;
    const explanation = await AIChatService.explainCitationRule(
      ruleType,
      context,
    );
    return sendJsonResponse(res, 200, explanation);
  } catch (error: any) {
    console.error("Explain Citation API Error:", error);
    return sendErrorResponse(res, 500, "Processing failed. Please try again.");
  }
});

// POST /api/chat/explain-policy
// Explain an academic integrity policy
router.post("/explain-policy", async (req: Request, res: Response) => {
  try {
    const { policyType, context } = req.body;
    const explanation = await AIChatService.explainPolicy(policyType, context);
    return sendJsonResponse(res, 200, explanation);
  } catch (error: any) {
    console.error("Explain Policy API Error:", error);
    return sendErrorResponse(res, 500, "Processing failed. Please try again.");
  }
});

export default router;
