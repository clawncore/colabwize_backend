import { Router } from "express";
import multer from "multer";
import path from "path";
import { randomUUID } from "crypto";
import { authenticateExpressRequest } from "../../middleware/auth";
import { SupabaseStorageService } from "../../services/supabaseStorageService";
import logger from "../../monitoring/logger";

const router = Router();
const allowedTypes = new Set([
  "image/jpeg", "image/png", "image/gif", "image/webp", "application/pdf",
  "text/plain", "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, callback) => callback(null, allowedTypes.has(file.mimetype)),
}).single("file");

router.post("/upload", authenticateExpressRequest, (req, res) => {
  upload(req, res, async (error) => {
    if (error) {
      return res.status(400).json({ success: false, message:
        error.code === "LIMIT_FILE_SIZE" ? "Attachment must be 5 MB or smaller" : "Invalid attachment upload" });
    }
    const userId = (req as any).user?.id;
    if (!userId) return res.status(401).json({ success: false, message: "Authentication required" });
    if (!req.file) return res.status(400).json({ success: false, message: "Choose an image, PDF, Word, or text attachment" });
    try {
      const filename = path.basename(req.file.originalname).replace(/[^a-zA-Z0-9._-]/g, "_");
      const result = await SupabaseStorageService.uploadFile(
        req.file.buffer, `support-${randomUUID()}-${filename}`, req.file.mimetype, userId,
      );
      // Persist a storage reference, not an expiring URL or an unserved local path.
      return res.json({ success: true, fileUrl: `support-storage:${result.path}`,
        fileName: filename, fileSize: req.file.size, mimeType: req.file.mimetype });
    } catch (error) {
      logger.error("Support attachment upload failed", { error });
      return res.status(500).json({ success: false, message: "Failed to upload attachment. Please try again." });
    }
  });
});

export default router;
