import { Router, Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { AnnotationService, MAX_ANNOTATIONS_PER_FILE } from "../../services/annotationService";
import logger from "../../monitoring/logger";

const router = Router();

interface AuthenticatedRequest extends Request {
    user?: {
        id: string;
        email: string;
    };
}

const fileKeySchema = z.string().trim().min(1).max(1000);

const syncSchema = z.object({
    key: fileKeySchema,
    annotations: z
        .array(
            z.object({
                id: z.string().max(100).optional(),
                type: z.enum(["highlight", "underline", "strike", "area", "ink", "note", "comment"]),
                content: z.string().max(20000).nullish(),
                color: z.string().max(64).nullish(),
                coordinates: z
                    .object({
                        page: z.number().int().min(1).max(100000),
                        area: z.array(z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() })).max(500),
                    })
                    .passthrough(),
            }),
        )
        .max(MAX_ANNOTATIONS_PER_FILE),
});

/**
 * @route GET /api/annotations/file?key=
 * @desc Get the user's annotations for a paper. The key may be a file id, DOI, URL or title.
 */
router.get("/file", async (req: AuthenticatedRequest, res: Response) => {
    const parsed = fileKeySchema.safeParse(req.query.key);
    if (!parsed.success) {
        return res.status(400).json({ success: false, error: "A paper key is required" });
    }
    try {
        const annotations = await AnnotationService.getFileAnnotations(parsed.data, req.user!.id);
        res.json({ success: true, data: annotations });
    } catch {
        res.status(500).json({ success: false, error: "Couldn't load annotations" });
    }
});

/**
 * @route PUT /api/annotations/file
 * @desc Replace the user's annotations for a paper with the given set.
 */
router.put("/file", async (req: AuthenticatedRequest, res: Response) => {
    const parsed = syncSchema.safeParse(req.body);
    if (!parsed.success) {
        return res.status(400).json({ success: false, error: "Invalid annotations" });
    }
    try {
        const result = await AnnotationService.replaceFileAnnotations(
            parsed.data.key,
            req.user!.id,
            parsed.data.annotations.map((item) => ({
                id: item.id,
                type: item.type,
                content: item.content,
                color: item.color,
                coordinates: item.coordinates as Prisma.InputJsonValue,
            })),
        );
        res.json({ success: true, data: result });
    } catch {
        res.status(500).json({ success: false, error: "Couldn't save annotations" });
    }
});

/**
 * @route GET /api/annotations/:fileId
 * @desc Get all annotations for a file
 */
router.get("/:fileId", async (req: AuthenticatedRequest, res: Response) => {
    try {
        const { fileId } = req.params as any;
        const userId = req.user!.id;

        const annotations = await AnnotationService.getFileAnnotations(fileId, userId);
        res.json({ success: true, data: annotations });
    } catch (error: any) {
        res.status(500).json({ success: false, message: "Operation failed. Please try again." });
    }
});

/**
 * @route POST /api/annotations
 * @desc Create a new annotation
 */
router.post("/", async (req: AuthenticatedRequest, res: Response) => {
    try {
        const userId = req.user!.id;
        const { fileId, content, type, color, coordinates } = req.body;

        if (!fileId || !type || !coordinates) {
            return res.status(400).json({ success: false, message: "Missing required fields" });
        }

        const annotation = await AnnotationService.createAnnotation({
            fileId,
            userId,
            content,
            type,
            color,
            coordinates,
        });

        res.status(201).json({ success: true, data: annotation });
    } catch (error: any) {
        res.status(500).json({ success: false, message: "Operation failed. Please try again." });
    }
});

/**
 * @route PUT /api/annotations/:id
 * @desc Update an annotation's content
 */
router.put("/:id", async (req: AuthenticatedRequest, res: Response) => {
    try {
        const { id } = req.params as any;
        const userId = req.user!.id;
        const { content } = req.body;

        const annotation = await AnnotationService.updateAnnotation(id, userId, content);
        res.json({ success: true, data: annotation });
    } catch (error: any) {
        res.status(500).json({ success: false, message: "Operation failed. Please try again." });
    }
});

/**
 * @route DELETE /api/annotations/:id
 * @desc Delete an annotation
 */
router.delete("/:id", async (req: AuthenticatedRequest, res: Response) => {
    try {
        const { id } = req.params as any;
        const userId = req.user!.id;

        await AnnotationService.deleteAnnotation(id, userId);
        res.json({ success: true, message: "Annotation deleted" });
    } catch (error: any) {
        res.status(500).json({ success: false, message: "Operation failed. Please try again." });
    }
});

export default router;
