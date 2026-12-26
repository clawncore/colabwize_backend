import express from "express";
import logger from "../../monitoring/logger";
import { GET, POST, PUT, DELETE } from "./route";
import { prisma } from "../../lib/prisma";

const router: express.Router = express.Router();

router.get("/:templateId", async (req, res) => {
  try {
    const userId = (req as any).user?.id;
    if (!userId) return res.status(401).json({ success: false, message: "Authentication required" });
    const template = await prisma.documentTemplate.findFirst({
      where: { id: String(req.params.templateId), OR: [
        { is_public: true }, { user_id: userId },
        { workspace: { members: { some: { user_id: userId } } } },
      ] },
    });
    if (!template) return res.status(404).json({ success: false, message: "Template not found" });
    return res.json({ success: true, template });
  } catch (error) {
    logger.error("Failed to load template", { error });
    return res.status(500).json({ success: false, message: "Could not load template" });
  }
});

// Get templates (with optional type filter)
router.get("/", async (req, res) => {
  try {
    // Create a mock request object that matches the Next.js API route signature
    // Create a mock request object that matches the Next.js API route signature
    const url = new URL(`http://localhost${req.url}`);

    // Create a mock NextRequest object
    const mockRequest = {
      url: url.toString(),
      json: async () => ({}),
    } as any;

    const response = await GET(mockRequest);
    const data = await response.json();
    return res.status(response.status || 200).json(data);
  } catch (error: any) {
    return res.status(500).json({ success: false, message: "Operation failed. Please try again." });
  }
});

// Get template by type
router.get("/type/:type", async (req, res) => {
  try {
    // Create a mock request object that matches the Next.js API route signature
    const { type } = req.params;
    const url = new URL(`http://localhost${req.url}`);

    // Create a mock NextRequest object
    const mockRequest = {
      url: url.toString(),
      json: async () => ({}),
    } as any;

    const response = await GET(mockRequest);
    const data = await response.json();
    return res.status(response.status || 200).json(data);
  } catch (error: any) {
    return res.status(500).json({ success: false, message: "Operation failed. Please try again." });
  }
});

// Create a new template
router.post("/", async (req, res) => {
  try {
    // Create a mock request object that matches the Next.js API route signature
    const mockRequest = {
      json: async () => req.body,
      url: `http://localhost${req.url}`,
    } as any;

    const response = await POST(mockRequest);
    const data = await response.json();
    return res.status(response.status || 200).json(data);
  } catch (error: any) {
    return res.status(500).json({ success: false, message: "Operation failed. Please try again." });
  }
});

// Update a template
router.put("/", async (req, res) => {
  try {
    // Create a mock request object that matches the Next.js API route signature
    const mockRequest = {
      json: async () => req.body,
      url: `http://localhost${req.url}`,
    } as any;

    const response = await PUT(mockRequest);
    const data = await response.json();
    return res.status(response.status || 200).json(data);
  } catch (error: any) {
    return res.status(500).json({ success: false, message: "Operation failed. Please try again." });
  }
});

// Delete a template
router.delete("/", async (req, res) => {
  try {
    // Create a mock request object that matches the Next.js API route signature
    // Create a mock request object that matches the Next.js API route signature
    const url = new URL(`http://localhost${req.url}`);

    const mockRequest = {
      url: url.toString(),
      json: async () => ({}),
    } as any;

    const response = await DELETE(mockRequest);
    const data = await response.json();
    return res.status(response.status || 200).json(data);
  } catch (error: any) {
    return res.status(500).json({ success: false, message: "Operation failed. Please try again." });
  }
});

export default router;
