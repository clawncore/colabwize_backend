jest.mock("../src/lib/prisma", () => ({ prisma: { user: { findUnique: jest.fn(), update: jest.fn() } } }));
jest.mock("../src/monitoring/logger", () => ({ __esModule: true, default: { error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));
jest.mock("../src/services/email/baseMailer", () => ({ sendEmail: jest.fn() }));
jest.mock("../src/services/marketing/audienceService", () => ({ markSubscriberAsUnsubscribed: jest.fn().mockResolvedValue(undefined) }));
jest.mock("../src/services/naturalizer/rewriteEngine", () => ({ MAX_INPUT_CHARS: 12000, MAX_ITERATIONS: 3, naturalize: jest.fn(), analyzeText: jest.fn() }));
import express from "express";
import request from "./helpers/requestApp";
import unsubscribe from "../src/api/unsubscribe";
import naturalizer from "../src/api/naturalizer";
import { prisma } from "../src/lib/prisma";
import { sendEmail } from "../src/services/email/baseMailer";
import { naturalize } from "../src/services/naturalizer/rewriteEngine";

const app = express(); app.use(express.json());
app.use("/api/unsubscribe", unsubscribe); app.use("/api/naturalizer", naturalizer);
beforeEach(() => jest.clearAllMocks());

it("rejects malformed unsubscribe feedback before a database write", async () => {
  expect((await request(app).post("/api/unsubscribe/confirm").send({ email: "not-an-email", reasons: "invalid" })).status).toBe(400);
  expect(prisma.user.update).not.toHaveBeenCalled();
});
it("silently accepts an unknown email without sending feedback", async () => {
  (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);
  const response = await request(app).post("/api/unsubscribe/confirm").send({ email: "unknown@example.com" });
  expect(response.body.success).toBe(true); expect(sendEmail).not.toHaveBeenCalled();
});
it("keeps a successful unsubscribe successful if optional feedback delivery fails", async () => {
  (prisma.user.findUnique as jest.Mock).mockResolvedValue({ unsubscribed_from_marketing: false });
  (prisma.user.update as jest.Mock).mockResolvedValue({});
  (sendEmail as jest.Mock).mockRejectedValue(new Error("Mail unavailable"));
  const response = await request(app).post("/api/unsubscribe/confirm").send({ email: "user@example.com", feedback: "<script>bad</script>" });
  expect(response.status).toBe(200); expect(response.body.success).toBe(true);
  expect(prisma.user.update).toHaveBeenCalledWith({ where: { email: "user@example.com" }, data: { unsubscribed_from_marketing: true } });
  expect((sendEmail as jest.Mock).mock.calls[0][0].html).toContain("&lt;script&gt;");
});
it("rejects empty Naturalizer input without invoking an AI service", async () => {
  expect((await request(app).post("/api/naturalizer/naturalize").send({ text: "" })).status).toBe(400);
  expect(naturalize).not.toHaveBeenCalled();
});
it("returns a Naturalizer result through its public route", async () => {
  (naturalize as jest.Mock).mockResolvedValue({ naturalized: "Revised paragraph", passedValidation: true });
  const response = await request(app).post("/api/naturalizer/naturalize").send({ text: "Original paragraph" });
  expect(response.status).toBe(200); expect(response.body.data.naturalized).toBe("Revised paragraph");
});
