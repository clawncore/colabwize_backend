import express from "express";
import paraphraseRouter from "./paraphrase";
import humanizeRouter from "./humanize";
import aiDetectRouter from "./ai-detect";
import plagiarismCheckRouter from "./plagiarism-check";
import citeLookupRouter from "./cite-lookup";

const router = express.Router();

router.use("/", paraphraseRouter);
router.use("/", humanizeRouter);
router.use("/", aiDetectRouter);
router.use("/", plagiarismCheckRouter);
router.use("/", citeLookupRouter);

export default router;
