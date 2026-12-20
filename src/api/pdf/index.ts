import { Router } from "express";
import {
  UPLOAD_PDF,
  CHAT_PDF,
  STREAM_CHAT_PDF,
  GET_MANUSCRIPTS,
  GET_PDFS,
  GET_PDF,
  GET_PDF_DOWNLOAD,
  GET_PDF_RELATED,
  IMPORT_PDF,
  GET_PDF_LIMITS,
  DELETE_PDF,
} from "./route";
import multer from "multer";
import rateLimit from "express-rate-limit";
import { authenticateExpressRequest } from "../../middleware/auth";

const router = Router();
const upload = multer({ limits: { fileSize: 100 * 1024 * 1024 } }); // Memory storage; plan limits are checked later

// Importing fetches a remote file and indexes it, so keep it from being hammered.
const importLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 8,
  message: { success: false, error: "Too many imports. Please wait a minute and try again." },
  standardHeaders: true,
  legacyHeaders: false,
});

// Apply auth middleware to all routes or specific ones?
// UPLOAD_PDF handles its own fallback, but ideally we want auth.
// Let's apply it to GET routes for sure.

// GET /api/pdf - List PDFs
router.get("/", authenticateExpressRequest, GET_PDFS);

// GET /api/pdf/limits - Paper limits and usage for the signed-in user
router.get("/limits", authenticateExpressRequest, GET_PDF_LIMITS);

// GET /api/pdf/manuscripts - The user's own papers (to read alongside a PDF)
router.get("/manuscripts", authenticateExpressRequest, GET_MANUSCRIPTS);

// POST /api/pdf/import - Add a paper from a link or DOI
router.post("/import", authenticateExpressRequest, importLimiter, IMPORT_PDF);

// GET /api/pdf/:id - Get single PDF
router.get("/:id", authenticateExpressRequest, GET_PDF);

// POST /api/pdf/upload
// Note: We might want to add authMiddleware here too if we remove the fallback logic later.
// For now, allow fallback logic inside UPLOAD_PDF to run if middleware is skipped?
// But authenticateExpressRequest blocks if no token.
// If valid dev env, we might want to skip it?
// Let's try adding it. It safer.
router.post(
  "/upload",
  authenticateExpressRequest,
  upload.single("file"),
  UPLOAD_PDF,
);

// POST /api/pdf/chat
router.post("/chat", authenticateExpressRequest, CHAT_PDF);

// POST /api/pdf/chat/stream
router.post("/chat/stream", authenticateExpressRequest, STREAM_CHAT_PDF);

// DELETE /api/pdf/:id
router.delete("/:id", authenticateExpressRequest, DELETE_PDF);

// GET /api/pdf/:id/download
router.get("/:id/download", authenticateExpressRequest, GET_PDF_DOWNLOAD);

// GET /api/pdf/:id/related
// @ts-ignore
router.get("/:id/related", authenticateExpressRequest, GET_PDF_RELATED);

export default router;
