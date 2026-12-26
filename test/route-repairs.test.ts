jest.mock("../src/lib/prisma", () => ({ prisma: {
  project: { findFirst: jest.fn() },
  versionSchedule: { findMany: jest.fn(), create: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn(), deleteMany: jest.fn() },
  documentTemplate: { findFirst: jest.fn() },
  teamChatMessage: { findUnique: jest.fn() }, workspaceMember: { findUnique: jest.fn() },
} }));
jest.mock("../src/lib/auth-helpers", () => ({ checkProjectAccess: jest.fn() }));
jest.mock("../src/middleware/auth", () => ({ authenticateExpressRequest: (req: any, res: any, next: any) => req.user?.id ? next() : res.status(401).json({ success: false }) }));
jest.mock("../src/services/supabaseStorageService", () => ({ SupabaseStorageService: { uploadFile: jest.fn() } }));
jest.mock("../src/services/supportTicketService", () => ({ SupportTicketService: {} }));
jest.mock("../src/services/teamChatService", () => ({ CommentService: { markMessageAsRead: jest.fn() } }));
jest.mock("../src/monitoring/logger", () => ({ __esModule: true, default: { error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));
jest.mock("../src/utils/recaptcha", () => ({ verifyRecaptcha: jest.fn() }));
import express from "express";
import request from "./helpers/requestApp";
import schedules from "../src/api/projects/version-schedules";
import support from "../src/api/support-ticket";
import templates from "../src/api/templates";
import chat from "../src/api/team-chat";
import { prisma } from "../src/lib/prisma";
import { SupabaseStorageService } from "../src/services/supabaseStorageService";
import { CommentService } from "../src/services/teamChatService";

const db = prisma as any;
function app(user = "owner") {
  const server = express(); server.use(express.json());
  server.use((req: any, _res, next) => { if (user) req.user = { id: user }; next(); });
  server.use("/api/projects", schedules); server.use("/api/support-ticket", support);
  server.use("/api/templates", templates); server.use("/api/team-chat", chat);
  return server;
}
beforeEach(() => { jest.resetAllMocks(); db.project.findFirst.mockResolvedValue({ id: "project" }); });

it("lists schedules only after checking project ownership", async () => {
  db.versionSchedule.findMany.mockResolvedValue([{ id: "schedule" }]);
  const response = await request(app()).get("/api/projects/project/version-schedules");
  expect(response.status).toBe(200); expect(response.body.schedules).toHaveLength(1);
  expect(db.project.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "project", user_id: "owner" } }));
});
it("rejects schedule access for another user's project before reading schedules", async () => {
  db.project.findFirst.mockResolvedValue(null);
  expect((await request(app()).get("/api/projects/other/version-schedules")).status).toBe(404);
  expect(db.versionSchedule.findMany).not.toHaveBeenCalled();
});
it("validates schedule frequency and creates the next run", async () => {
  expect((await request(app()).post("/api/projects/project/version-schedules").send({ frequency: "every-second" })).status).toBe(400);
  expect(db.versionSchedule.create).not.toHaveBeenCalled();
  db.versionSchedule.create.mockResolvedValue({ id: "schedule" });
  expect((await request(app()).post("/api/projects/project/version-schedules").send({ frequency: "hourly" })).status).toBe(201);
  const nextRun = db.versionSchedule.create.mock.calls[0][0].data.next_run;
  expect(nextRun.getTime() - Date.now()).toBeGreaterThan(3590000);
});
it("scopes schedule updates and deletion to the requested project", async () => {
  db.versionSchedule.updateMany.mockResolvedValue({ count: 0 });
  expect((await request(app()).put("/api/projects/project/version-schedules/other").send({ enabled: false })).status).toBe(404);
  expect(db.versionSchedule.updateMany).toHaveBeenCalledWith({ where: { id: "other", project_id: "project" }, data: { enabled: false } });
  db.versionSchedule.deleteMany.mockResolvedValue({ count: 1 });
  expect((await request(app()).delete("/api/projects/project/version-schedules/schedule")).status).toBe(200);
});
it("uploads a real multipart attachment and returns a durable private reference", async () => {
  (SupabaseStorageService.uploadFile as jest.Mock).mockResolvedValue({ path: "owner/support-note.txt" });
  const boundary = "test-boundary";
  const body = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="note.txt"\r\nContent-Type: text/plain\r\n\r\nResearch issue\r\n--${boundary}--\r\n`);
  const response = await request(app()).post("/api/support-ticket/upload").set("Content-Type", `multipart/form-data; boundary=${boundary}`).send(body);
  expect(response.status).toBe(200); expect(response.body.fileUrl).toBe("support-storage:owner/support-note.txt");
  expect(SupabaseStorageService.uploadFile).toHaveBeenCalledWith(Buffer.from("Research issue"), expect.stringContaining("note.txt"), "text/plain", "owner");
});
it("rejects unauthenticated and unsupported attachment uploads without storing data", async () => {
  expect((await request(app("")).post("/api/support-ticket/upload")).status).toBe(401);
  expect((await request(app()).post("/api/support-ticket/upload").send({})).status).toBe(400);
  expect(SupabaseStorageService.uploadFile).not.toHaveBeenCalled();
});
it("loads a template by ID with an access-filtered lookup", async () => {
  db.documentTemplate.findFirst.mockResolvedValue({ id: "template" });
  expect((await request(app()).get("/api/templates/template")).body.template.id).toBe("template");
  expect(db.documentTemplate.findFirst.mock.calls[0][0].where.OR).toContainEqual({ user_id: "owner" });
});
it("rejects read receipts for an inaccessible message", async () => {
  db.teamChatMessage.findUnique.mockResolvedValue({ id: "message", user_id: "other", workspace_id: "private" });
  db.workspaceMember.findUnique.mockResolvedValue(null);
  expect((await request(app()).post("/api/team-chat/read").send({ messageId: "message" })).status).toBe(403);
  expect(CommentService.markMessageAsRead).not.toHaveBeenCalled();
});
it("records a read receipt for the message author", async () => {
  db.teamChatMessage.findUnique.mockResolvedValue({ id: "message", user_id: "owner" });
  expect((await request(app()).post("/api/team-chat/read").send({ messageId: "message" })).status).toBe(200);
  expect(CommentService.markMessageAsRead).toHaveBeenCalledWith("message", "owner");
});
