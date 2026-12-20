// Server Entry Point - Triggering Restart...
import dotenv from "dotenv";
// Load environment variables immediately
dotenv.config();

import express, { Application, Request, Response, NextFunction } from "express";
import * as url from "url";
import path from "path";
import fs from "fs";
import cors from "cors";
import helmet from "helmet";
import logger from "../monitoring/logger";
import { metricsMiddleware } from "../monitoring/metrics";
import { authenticateExpressRequest } from "../middleware/auth";
import { RecycleBinService } from "../services/recycleBinService";
import { SecretsService } from "../services/secrets-service";
import { initializePrisma } from "../lib/prisma-async";
import {
  apiLimiter,
  authLimiter,
  uploadLimiter,
  adminOperationRateLimiter,
} from "../middleware/rateLimiter";

import { scheduleCleanupTask } from "../scheduledTasks/cleanupExpiredItems";
import { scheduleVersionCleanupTask } from "../scheduledTasks/versionCleanupTask";
import { scheduleVersionSchedulingTask } from "../scheduledTasks/versionSchedulingTask";
import { scheduleTaskReminderTask } from "../scheduledTasks/taskReminderTask";
import { scheduleInboxWorkerTask } from "../scheduledTasks/inboxWorker";
import { scheduleActivityCleanupTask } from "../scheduledTasks/activityCleanupTask";
import { schedulePlaybackTrailWorker } from "../scheduledTasks/playbackTrailWorker";
import { scheduleReferralExpirationTask } from "../scheduledTasks/referralExpirationTask";
import { scheduleReviewReminderTask } from "../scheduledTasks/reviewReminderTask";
import grammarRouter from "../api/grammar/index";
import demoRouter from "../api/demo/index";
// Import collaboration server
import { HocuspocusCollaborationServer } from "./websockets/hocuspocus-server";

// Import routers
import authRouter from "../api/auth/index";
import surveyRouter from "../api/survey/index";
import originalityRouter from "../api/originality/index";
import citationsRouter from "../api/citations/index";
import annotationsRouter from "../api/annotations/index";
import notificationsRouter from "../api/notifications/index";
import teamChatRouter from "../api/team-chat/index";
import pdfRouter from "../api/pdf/index";
import workspacesRouter from "../api/workspaces/index";
import authorshipRouter from "../api/authorship/index";
import certificateVerificationRouter from "../api/certificates/verify";
import aiDetectionRouter from "../api/ai-detection/index";
import analyticsRouter from "../api/analytics/index";
import subscriptionRouter from "../api/subscription/index";
import webhookRouter from "../api/webhooks/lemonsqueezy";
import usersRouter from "../api/users/index";
import documentUploadRouter from "../api/documents/documentUpload";
import fileProcessingRouter from "../api/files/index";
import collabWorkerRouter from "../api/internal/collabWorker";
import mediaRouter from "../api/media/redirect";
import projectsRouter from "../api/projects/projects";
import editorRouter from "../api/editor/index";
import recyclebinRouter from "../api/recyclebin/route";
import feedbackRouter from "../api/feedback/index";
import supportTicketRouter from "../api/support-ticket/index";
import featureRequestRouter from "../api/feature-request/index";
import contactRouter from "../api/contact/index";
import contactEvidenceRouter from "../api/contact/evidence-route";
import adminContactRequestsRouter from "../admin/api/contact-requests";
import onboardingRouter from "../api/onboarding/index";
import chatRouter from "../api/chat/index";
import waitlistRouter from "../api/waitlist/index";
import imageRouter from "../api/images/upload";
import templatesRouter from "../api/templates/index";
import workspaceTemplatesRouter from "../api/workspace-templates/index";
import behavioralTrackingRouter from "../api/behavioral-tracking/index";
import proxyRouter from "../api/proxy/index";
import sourcesRouter from "../api/sources/index";
import unsplashRouter from "../api/integrations/unsplash";
import searchAlertsRouter from "../api/search-alerts/index";
import researchRouter from "../api/research/index";
import freeRouter from "../api/free/index";
import naturalizerRouter from "../api/naturalizer/index";
import unsubscribeRouter from "../api/unsubscribe";
import maintenanceStatusRouter from "../api/public/maintenance-status";
import auditRouter from "../audit/index";
import { initializeSubscriptionJobs } from "../jobs/subscriptionJobs";
import { initializeSearchAlertJobs } from "../jobs/searchAlertJobs";
import { initializeAccountDeletionJobs } from "../jobs/accountDeletionJobs";
import accountRestoreRouter from "../api/account/restore";
import adminRouter from "../admin/api/index";
import observabilityRouter from "../admin/api/observability";
import adminAuthRouter from "../admin/api/adminAuth";
import assignmentRouter from "../routes/assignments";
import ltiRouter from "../routes/lti";
import adminMonitoringRouter from "../admin/api/monitoring";
import adminOperationsRouter from "../admin/api/operations";
import adminSystemHealthRouter from "../admin/api/system-health";
import { registerHeartbeat, trackCompanionErrors } from "../admin/services/companionTelemetry";
import { startCompanionMonitor } from "../admin/services/companionNotifications";
import adminPulseRouter from "../admin/api/pulse";
import adminAuthChallengeRouter from "../admin/api/auth-challenge";
import adminDevicesRouter from "../admin/api/devices";
import adminSecurityRouter from "../admin/api/security";
import adminFeedbackRouter from "../admin/api/feedback";
import adminPlatformRouter from "../admin/api/platform";
import adminRemoteRouter from "../admin/api/remote";
import publicBlogsRouter from "../api/blogs/index";
// Publishing Platform (Phase 3): export job system + router
import {
  createExportJobSystem,
  createPublishingRouter,
} from "../publishing/jobs";
import zoteroRouter from "../api/zotero/index";
import mendeleyRouter from "../api/mendeley/index";
import referencesRouter from "../api/references/index";
import collectionsRouter from "../api/references/collections";
import googleDriveApiRouter from "../api/google-drive/index";
import onedriveApiRouter from "../api/onedrive/index";
import journalsRouter from "../api/journals/index";
import reviewRouter from "../api/reviews/index";
import verificationRouter from "../api/verification";
import orcidRouter from "../api/verification/orcid";
import { documentVerificationRouter, adminDocumentVerificationRouter } from "../api/verification/documents";

const app: Application = express();
app.use(trackCompanionErrors);

/** Clean up stale temp files from previous runs (files older than 1 hour) */
function cleanupStaleTempFiles(): void {
  const uploadsDir = path.join(__dirname, "../uploads");
  if (!fs.existsSync(uploadsDir)) return;
  const now = Date.now();
  const maxAge = 60 * 60 * 1000; // 1 hour
  try {
    const files = fs.readdirSync(uploadsDir);
    let cleaned = 0;
    for (const file of files) {
      const filePath = path.join(uploadsDir, file);
      try {
        const stat = fs.statSync(filePath);
        if (now - stat.mtimeMs > maxAge) {
          fs.unlinkSync(filePath);
          cleaned++;
        }
      } catch { /* skip files we can't stat/unlink */ }
    }
    if (cleaned > 0) {
      console.log(`[Startup] Cleaned up ${cleaned} stale temp files from uploads/`);
    }
  } catch { /* best-effort cleanup */ }
}

// Start Scheduled Tasks
scheduleCleanupTask();
scheduleVersionCleanupTask();
scheduleVersionSchedulingTask();
scheduleTaskReminderTask();
scheduleInboxWorkerTask();
scheduleActivityCleanupTask(); // 7-day retention: purges realTimeActivity + authorshipActivity older than 7 days
schedulePlaybackTrailWorker(); // hourly: compact cold playback segments + retention (R2 preferred)
scheduleReferralExpirationTask(); // Daily 09:00 UTC: sends expiration reminders for referral-granted Plus trials
scheduleReviewReminderTask(); // Daily 09:00 UTC: sends review invitation reminders and expirations

// Trust only the Render/Cloudflare proxy chain (not open to all)
app.set("trust proxy", ["loopback", "linklocal", "uniquelocal"]);

// Middleware
// Robust CORS Configuration - explicit allowlist only, no wildcards
const allowedOrigins = [
  "https://colabwize.com",
  "https://colabwize.com/",
  "https://www.colabwize.com",
  "https://www.colabwize.com/",
  "https://app.colabwize.com",
  "https://app.colabwize.com/",
  "https://api.colabwize.com",
  "https://api.colabwize.com/",
  "http://localhost:3000",
  "http://localhost:3000/",
  "http://localhost:3001",
  "http://localhost:3001/",
  "http://localhost:3002",
  "http://localhost:3002/",
  "http://localhost:5173",
  "http://localhost:5173/",
];

const corsOptions = {
  origin: (
    origin: string | undefined,
    callback: (err: Error | null, allow?: boolean) => void,
  ) => {
    // Allow requests with no Origin header (e.g. health checks, server-to-server,
    // CLI tools, monitoring). CORS only applies to browser requests; non-browser
    // clients are not constrained by the same-origin policy.
    if (!origin) {
      return callback(null, true);
    }

    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    // Log blocked origins for debugging
    console.log(`[CORS] Blocked request from origin: ${origin}`);
    callback(new Error("Not allowed by CORS"));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-Requested-With",
    "Accept",
    "x-auth-organic",
    "x-auth-otp-method",
    "x-auth-google",
    "x-auth-microsoft",
  ],
  // Expose custom response headers so the frontend can read web search status.
  exposedHeaders: ["X-Web-Search-Status", "X-Web-Search-Message"],
  maxAge: 86400, // Cache preflight response for 24 hours
};

// Apply CORS middleware globally BEFORE all routes
app.use(cors(corsOptions));

// Explicitly handle OPTIONS preflight for all routes
app.options("*", cors(corsOptions));

// Security headers (sets X-Content-Type-Options, HSTS, frameguard, etc.)
// with a strict Content Security Policy for API responses.
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        fontSrc: ["'self'", "https://fonts.gstatic.com"],
        imgSrc: ["'self'", "data:", "https:"],
        scriptSrc: ["'self'"],
        connectSrc: ["'self'", "https://api.colabwize.com", "wss:", "ws:"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      },
    },
    crossOriginEmbedderPolicy: true,
    crossOriginOpenerPolicy: true,
    crossOriginResourcePolicy: { policy: "same-site" },
    dnsPrefetchControl: { allow: false },
    frameguard: { action: "deny" },
    hidePoweredBy: true,
    hsts: {
      maxAge: 31536000,
      includeSubDomains: true,
      preload: true,
    },
    ieNoOpen: true,
    noSniff: true,
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    xssFilter: true,
  }),
);

// Webhooks MUST be registered BEFORE global express.json to get raw body
// Important for signature verification (LemonSqueezy, etc.)
app.use("/api/webhooks", webhookRouter);

app.use(
  express.json({
    limit: "50mb",
    verify: (req: any, res, buf) => {
      req.rawBody = buf;
    },
  }),
);

// PartyServer calls this with a shared secret. It is not a user session.
app.use("/api/internal/collab", collabWorkerRouter);

// Apply Global API Rate Limiter
// Stops generic abuse/scraping
app.use(apiLimiter);

// Debug middleware
// Request Instrumentation Middleware
app.use((req: Request, res: Response, next: NextFunction) => {
  // Attach start time to request
  (req as any).startTime = Date.now();
  (req as any).authTime = 0; // Will be populated by auth middleware

  const loggedUrl = /^\/api\/v1\/verification\/orcid\/callback\/?$/i.test(req.path) ? req.path : req.url;

  // Log request start
  console.log(`[ENTRY] ${req.method} ${loggedUrl}`);

  // Log response time on finish
  res.on("finish", () => {
    const duration = Date.now() - (req as any).startTime;
    const authTime = (req as any).authTime || 0;
    const dbTime = (req as any).dbTime || 0; // Placeholder if we implement ALS later
    const processingTime = duration - authTime - dbTime;

    const logLevel = duration > 500 ? "warn" : "info";

    // Structured performance log
    logger.log(logLevel, "Request Performance", {
      method: req.method,
      url: loggedUrl,
      status: res.statusCode,
      total_ms: duration,
      auth_ms: authTime,
      processing_ms: processingTime,
      is_slow: duration > 500,
    });

    // Console output for immediate visibility
    if (duration > 300) {
      console.log(
        `[PERF][SLOW] ${req.method} ${loggedUrl} ${res.statusCode} - ${duration}ms (Auth: ${authTime}ms)`,
      );
    } else {
      console.log(
        `[PERF] ${req.method} ${loggedUrl} ${res.statusCode} - ${duration}ms (Auth: ${authTime}ms)`,
      );
    }
  });

  next();
});

// Metrics collection (latency / per-endpoint timings) — runs after the debug
// instrumentation so both log and metrics see the same request lifecycle.
app.use(metricsMiddleware);

// Error handling middleware
app.use(async (err: any, req: Request, res: Response, next: NextFunction) => {
  logger.error("Unhandled error", {
    error: err.stack,
    url: req.url,
    method: req.method,
  });
  res.status(500).json({
    success: false,
    message: "Something went wrong!",
    error:
      (await SecretsService.getNodeEnv()) === "development"
        ? err.message
        : undefined,
  });
});

// Health check endpoint
// Health check endpoint
app.get("/health", async (req, res) => {
  try {
    // Timeout promise (200ms) to ensure strict response time
    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("DB_TIMEOUT")), 200),
    );

    // Database check promise
    const dbCheck = async () => {
      // If we are still initializing, this might block, hence the timeout wrapper
      const prisma = await initializePrisma();
      await prisma.$queryRaw`SELECT 1`;
      return true;
    };

    // Race them
    await Promise.race([dbCheck(), timeout]);

    res.json({
      status: "OK",
      timestamp: new Date().toISOString(),
      services: {
        database: "Connected",
        auth: "Supabase Auth",
      },
    });
  } catch (error: any) {
    const isTimeout = error.message === "DB_TIMEOUT";
    const status = isTimeout ? "WARN" : "DEGRADED";

    // Only log actual errors, not timeouts (to avoid spam if DB is slow but working)
    if (!isTimeout) {
      logger.error("Health check - DB Connection Failed", {
        error: error.message,
      });
    }

    // Return 200 OK so Render doesn't kill the container during startup/transient issues
    res.status(200).json({
      status,
      timestamp: new Date().toISOString(),
      services: {
        database: isTimeout ? "Slow/Initializing" : "Disconnected",
        error: error.message,
      },
    });
  }
});

// API Health check
app.get("/api/health", (req, res) => {
  res.json({
    status: "OK",
    timestamp: new Date().toISOString(),
  });
});

// Root handler to prevent 500/404 errors
app.get("/", (req, res) => {
  res.status(200).json({
    status: "OK",
    service: "ColabWize Backend",
    timestamp: new Date().toISOString(),
  });
});

// LibreOffice Debug Route — DISABLED: exposes command execution to unauthenticated callers.
// Re-enable behind isPlatformAdmin + apiOperationRateLimiter only if needed.
// F-05 remediation: removed public /debug/libreoffice endpoint.

// Mount routers with authentication
const authMiddleware = authenticateExpressRequest;
app.post("/api/presence/heartbeat", authMiddleware, registerHeartbeat);

// Auth API (No authentication required for login/register)
app.use("/api/auth", authLimiter, authRouter);

// Public Demo API (No authentication required)
app.use("/api/demo", demoRouter);

// Public maintenance status (no auth — polled by MaintenanceOverlay for all users)
app.use("/api/maintenance-status", maintenanceStatusRouter);

// Free tools API (no auth — rate-limited)
app.use("/api/free", freeRouter);
app.use("/api/naturalizer", naturalizerRouter);
app.use("/api/unsubscribe", unsubscribeRouter);

// AI Grammar Checker API
app.use("/api/grammar", authMiddleware, grammarRouter);

// Survey API (Authentication required)
app.use("/api/survey", authMiddleware, surveyRouter);

app.use("/api/workspaces", workspacesRouter);
app.use("/api/team-chat", teamChatRouter);
app.use("/api/notifications", authMiddleware, notificationsRouter);
app.use("/api/pdf", pdfRouter);

// Originality Map API (MVP Feature #1)
app.use("/api/originality", authMiddleware, originalityRouter);

// Citations API (MVP Feature #2 - Citation Confidence + Missing Link)
app.use("/api/citations", authMiddleware, citationsRouter);

// Annotations API (Feature 2: PDF Annotator)
app.use("/api/annotations", authMiddleware, annotationsRouter);

// Authorship Certificate API (MVP Feature #4)
app.use("/api/authorship", certificateVerificationRouter);
app.use("/api/authorship", authMiddleware, authorshipRouter);

// AI Detection API
app.use("/api/ai-detection", authMiddleware, aiDetectionRouter);

// Comprehensive Citation Audit Engine API
// NOTE: mounted WITHOUT the global header-auth middleware on purpose —
// GET /progress is an EventSource stream (browsers can't set Authorization
// headers there) and authenticates via ?token=. Each audit route applies
// its own auth (see src/audit/index.ts).
app.use("/api/audit", auditRouter);

// Assignment Integrity API
app.use("/api/assignments", authMiddleware, apiLimiter, assignmentRouter);

// LTI 1.3 Launch API (LMS Integration MVP)
app.use("/api/lti", ltiRouter);

// Analytics API
app.use("/api/analytics", authMiddleware, analyticsRouter);

// Admin Platform API.
// NOTE: No global authMiddleware here — admin routers authenticate internally
// via `isPlatformAdmin`, which accepts either a dedicated Admin JWT
// (/api/admin/auth/login) or a Supabase token whose email matches an
// `admin_users` row. The dedicated admin auth router is mounted separately
// below (login/bootstrap must be reachable without an admin session).
// Observability must mount before /api/admin because Express matches by prefix.
app.use("/api/admin/auth", adminAuthRouter);
app.use("/api/admin/observability", adminOperationRateLimiter, observabilityRouter);
app.use("/api/admin/monitoring", adminOperationRateLimiter, adminMonitoringRouter);
app.use("/api/admin/operations", adminOperationRateLimiter, adminOperationsRouter);
app.use("/api/admin/system-health", adminOperationRateLimiter, adminSystemHealthRouter);
app.use("/api/admin/pulse", adminOperationRateLimiter, adminPulseRouter);
app.use("/api/admin/auth-challenge", adminOperationRateLimiter, adminAuthChallengeRouter);
app.use("/api/admin/devices", adminOperationRateLimiter, adminDevicesRouter);
app.use("/api/admin/security", adminOperationRateLimiter, adminSecurityRouter);
app.use("/api/admin/feedback", adminOperationRateLimiter, adminFeedbackRouter);
app.use("/api/admin/platform", adminOperationRateLimiter, adminPlatformRouter);
app.use("/api/admin/remote", adminOperationRateLimiter, adminRemoteRouter);
app.use("/api/admin", adminOperationRateLimiter, adminRouter);
app.use("/api/admin/contact-requests", adminOperationRateLimiter, adminContactRequestsRouter);

// Subscription API
app.use("/api/subscription", subscriptionRouter);

// Document Upload API (MVP Core Feature)
app.use("/api/documents", authMiddleware, uploadLimiter, documentUploadRouter);

// File Processing API (Import/Export)
app.use("/api/files", authMiddleware, fileProcessingRouter);
app.use("/api/media", mediaRouter);

// Images API (Upload to Supabase)
app.use("/api/images", authMiddleware, uploadLimiter, imageRouter);

// Behavioral Tracking API
app.use("/api/behavioral-tracking", authMiddleware, behavioralTrackingRouter);

// Users API (Authentication required)
app.use("/api/users", authMiddleware, usersRouter);
app.use("/api/account-restore", authLimiter, accountRestoreRouter);

// Webhooks moved to before global express.json middleware
// Moved to line ~88 to support raw body parsing
// app.use("/api/webhooks", webhookRouter);

app.use("/api/projects", authMiddleware, projectsRouter);
app.use("/api/editor", authMiddleware, editorRouter);

// Feedback API (Authentication required for most routes, public endpoint available)
app.use("/api/feedback", feedbackRouter);

// Support Ticket API (Authentication required)
app.use("/api/support-ticket", authMiddleware, supportTicketRouter);

// Feature Request API (Some endpoints public, others require authentication)
app.use("/api/feature-request", featureRequestRouter);

// Contact API (Public)
app.use("/api/contact", contactRouter);
app.use("/api/contact", contactEvidenceRouter);

// Waitlist API (Public)
app.use("/api/waitlist", waitlistRouter);

// Public Blog API (No auth required - serves published posts to the website)
app.use("/api/blogs", publicBlogsRouter);

// Recycle Bin API (Authentication required)
app.use("/api/recyclebin", authMiddleware, recyclebinRouter);

// Onboarding API (Authentication required)
app.use("/api/onboarding", authMiddleware, onboardingRouter);

// AI Chat API (Authentication required)
app.use("/api/chat", authMiddleware, chatRouter);

// Templates API (Authentication required)
app.use("/api/templates", authMiddleware, templatesRouter);

// Workspace Templates API (Authentication required)
app.use("/api/workspace-templates", authMiddleware, workspaceTemplatesRouter);

// Proxy API (Authentication required)
app.use("/api/proxy", authMiddleware, proxyRouter);

// Sources API (Authentication required - Source Integration Verification)
app.use("/api/sources", authMiddleware, sourcesRouter);

// Integrations API (Unsplash Proxy)
app.use("/api/integrations/unsplash", authMiddleware, unsplashRouter);

// Search Alerts API
app.use("/api/search-alerts", authMiddleware, searchAlertsRouter);

// Research Assistant API
app.use("/api/research", authMiddleware, researchRouter);

app.use("/api/zotero", zoteroRouter);
app.use("/api/mendeley", mendeleyRouter);
app.use("/api/references", referencesRouter);
app.use("/api/references/collections", collectionsRouter);
// Cloud routes have their own authenticateHybridRequest middleware per-route
app.use("/api/google-drive", googleDriveApiRouter);
app.use("/api/onedrive", onedriveApiRouter);

// Publishing Platform (Phase 3) — export job API. The router applies its own
// authentication; the worker is started once the DB is ready (see startServer).
export const exportJobSystem = createExportJobSystem();
app.use("/api/journals", journalsRouter);
app.use("/api/reviews", reviewRouter);
app.use("/api/v1/verification/document", documentVerificationRouter);
app.use("/api/v1/admin/verification", adminOperationRateLimiter, adminDocumentVerificationRouter);
app.use("/api/v1/verification/orcid", orcidRouter);
app.use("/api/v1/verification", verificationRouter);

app.use(
  "/api/publishing",
  createPublishingRouter(exportJobSystem.service, {
    cdmResolver: exportJobSystem.resolver,
    templateResolver: exportJobSystem.templateResolver,
  }),
);

// Serve frontend static assets (production build)
let frontendBuildPath = path.join(process.cwd(), "..", "build");
if (!fs.existsSync(frontendBuildPath)) {
  frontendBuildPath = path.join(process.cwd(), "..", "dist");
}
if (fs.existsSync(frontendBuildPath)) {
  app.use(express.static(frontendBuildPath));
  // SPA fallback: serve index.html for any non-API route
  app.get("*", (req: Request, res: Response) => {
    if (req.path.startsWith("/api/")) {
      res.status(404).json({ success: false, message: "Route not found" });
      return;
    }
    res.sendFile(path.join(frontendBuildPath, "index.html"));
  });
} else {
  // 404 handler (dev mode, no frontend build present)
  app.use((req, res) => {
    res.status(404).json({
      success: false,
      message: "Route not found",
    });
  });
}

// Initialize recycle bin cleanup scheduler and subscription jobs inside startServer
// to ensure DB is ready and catch errors properly

// Start server
const startServer = async () => {
  // Clean up stale temp files from previous runs
  cleanupStaleTempFiles();
  // Schedule the cleanup task for expired recycle bin items
  scheduleCleanupTask();


  // Schedule the version cleanup task based on subscription plans
  scheduleVersionCleanupTask(); // Added import and function call

  try {
    console.log("🚀 Starting server initialization...");
    const PORT = Number(process.env.PORT) || 3001;

    // PRIORITY 1: Bind port immediately for Render
    const server = app.listen(PORT, "0.0.0.0", () => {
      startCompanionMonitor();
      logger.info(`Server running on port ${PORT}`);
      console.log(`✅ Server running on http://0.0.0.0:${PORT}`);
    });

    // Increase max HTTP header size to 64KB (default is 16KB)
    // Prevents 431 errors when auth tokens/cookies are large
    server.maxHeadersCount = 100;
    (server as any).maxHeaderSize = 64 * 1024;

    // PRIORITY 2: Initialize Database and Services in background
    // This prevents startup timeouts if DB connection is slow
    const initServices = async () => {
      try {
        // Initialize database connection
        logger.info("Initializing database connection...");

        await initializePrisma();
        logger.info("✅ Database initialized successfully");

        // Initialize scheduled jobs
        RecycleBinService.scheduleCleanup();
        initializeSubscriptionJobs();
        initializeSearchAlertJobs();
        initializeAccountDeletionJobs();
        logger.info("✅ Scheduled jobs initialized");

        // Publishing Platform (Phase 3): start the async export worker pool.
        // Only runs in processes that have booted with a DB; safe to call once.
        exportJobSystem.worker.start();
        logger.info("✅ Export job worker started");
      } catch (initError: any) {
        logger.error("❌ Failed to initialize services:", initError);
        console.error("❌ Critical Service Failure:", initError);
        // Optional: close server if DB is strictly required for health check to pass
        // or keep it running to serve 503s
      }
    };

    // Trigger background initialization
    initServices();

    // Initialize the task scheduler for leaderboard updates
    try {
      const scheduler = await import("../tasks/scheduler.js");
      logger.info("Task scheduler initialized successfully");
    } catch (error) {
      logger.error("Failed to initialize task scheduler:", error);
    }

    // Initialize the version scheduler
    try {
      const versionScheduler =
        await import("../services/versionSchedulerService.js");
      (versionScheduler.default as any).start();
      logger.info("Version scheduler initialized successfully");
    } catch (error) {
      logger.error("Failed to initialize version scheduler:", error);
    }

    // Initialize notification WebSocket server (No port - multiplexed)
    let notificationServerInstance: any;
    try {
      const { NotificationServer } =
        await import("./websockets/notification-server.js");
      notificationServerInstance = new NotificationServer(8082); // Keep port for service reference if needed
      logger.info("Notification WebSocket server initialized (multiplexed)");
    } catch (error) {
      logger.error(
        "Failed to initialize notification WebSocket server:",
        error,
      );
    }

    // Initialize collaboration WebSocket server (Hocuspocus) (No port - multiplexed)
    let collaborationServerInstance: any;
    try {
      collaborationServerInstance = new HocuspocusCollaborationServer();
      // In multiplexed mode, we don't call .start() as it would try to listen on a port
      logger.info("WebSocket collaboration server initialized (multiplexed)");
    } catch (error) {
      logger.error(
        "Failed to initialize WebSocket collaboration server:",
        error,
      );
    }

    // Set up WebSocket multiplexing
    server.on("upgrade", (request, socket, head) => {
      const pathname = request.url ? url.parse(request.url).pathname : "";
      console.log(`[HP-DIAG] Upgrade requested for pathname: ${pathname}`);

      if (pathname === "/collaboration" && collaborationServerInstance) {
        logger.info("[HP-DIAG][MainServer] Routing to collaboration server");
        collaborationServerInstance.handleUpgrade(request, socket, head);
      } else if (pathname === "/notifications" && notificationServerInstance) {
        logger.info("[HP-DIAG][MainServer] Routing to notification server");
        notificationServerInstance.handleUpgrade(request, socket, head);
      } else {
        logger.warn(
          `[HP-DIAG][MainServer] No handler for upgrade request: ${pathname}`,
        );
        socket.destroy();
      }
    });
  } catch (error: any) {
    console.error("❌ Failed to start server:", error);
    logger.error("❌ Failed to start server:", error);
    process.exit(1);
  }
};

startServer();

export default app;
// Server Entry Point - Triggering Restart... 06/14 // LAST UPDATE: 2026-06-14 09:20:00
