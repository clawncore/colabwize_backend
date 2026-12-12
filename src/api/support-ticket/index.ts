import { Router } from "express";
import supportTicketRouter from "./route";
import attachmentRouter from "./upload";

const router: Router = Router();

// Mount the support ticket routes
router.use("/", attachmentRouter);
router.use("/", supportTicketRouter);

export default router;
