jest.mock("../src/lib/prisma", () => ({ prisma: { user: { findUnique: jest.fn() } } }));
jest.mock("../src/monitoring/logger", () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn() } }));
jest.mock("../src/services/exportService", () => ({ ExportService: { exportProject: jest.fn() } }));
jest.mock("../src/services/storageService", () => ({ StorageService: {} }));
jest.mock("../src/services/CreditService", () => ({ CreditService: { reserveCredits: jest.fn(), refundCredits: jest.fn() } }));

import fileProcessing from "../src/hybrid/serverless/file-processing";
import { prisma } from "../src/lib/prisma";
import { ExportService } from "../src/services/exportService";
import { CreditService } from "../src/services/CreditService";

const run = (fileType = "export-pdf", htmlContent = "<p>My paper</p>") => fileProcessing({
  json: async () => ({ fileData: { id: "paper-1", title: "Paper", htmlContent }, fileType, userId: "user-1" }),
});

beforeEach(() => {
  jest.resetAllMocks();
  (prisma.user.findUnique as jest.Mock).mockResolvedValue({ subscription: { plan: "free", status: "active" } });
  (CreditService.reserveCredits as jest.Mock).mockResolvedValue("reservation-1");
  (CreditService.refundCredits as jest.Mock).mockResolvedValue(undefined);
  (ExportService.exportProject as jest.Mock).mockResolvedValue({ buffer: Buffer.from("PDF"), fileSize: 3 });
});

it("refunds the exact reservation when conversion fails", async () => {
  (ExportService.exportProject as jest.Mock).mockRejectedValue(new Error("Converter unavailable"));
  const response = await run();
  const reference = (CreditService.reserveCredits as jest.Mock).mock.calls[0][2];
  expect(response.status).toBe(500);
  expect(CreditService.refundCredits).toHaveBeenCalledWith("user-1", 1, reference, "PDF conversion failed");
});

it("charges independent successful conversions independently", async () => {
  expect((await run()).status).toBe(200);
  expect((await run()).status).toBe(200);
  const calls = (CreditService.reserveCredits as jest.Mock).mock.calls;
  expect(calls).toHaveLength(2);
  expect(calls[0][2]).not.toBe(calls[1][2]);
  expect(CreditService.refundCredits).not.toHaveBeenCalled();
});

it("returns a payment error without converting or refunding an unsuccessful reservation", async () => {
  (CreditService.reserveCredits as jest.Mock).mockRejectedValue(new Error("Insufficient credit balance"));
  expect((await run()).status).toBe(402);
  expect(ExportService.exportProject).not.toHaveBeenCalled();
  expect(CreditService.refundCredits).not.toHaveBeenCalled();
});

it.each(["export-docx", "paid-pdf"])("does not charge credits for %s", async kind => {
  if (kind === "paid-pdf") (prisma.user.findUnique as jest.Mock).mockResolvedValue({ subscription: { plan: "plus", status: "active" } });
  expect((await run(kind === "paid-pdf" ? "export-pdf" : kind)).status).toBe(200);
  expect(CreditService.reserveCredits).not.toHaveBeenCalled();
});

it("charges for an expired paid entitlement", async () => {
  (prisma.user.findUnique as jest.Mock).mockResolvedValue({ subscription: { plan: "plus", status: "active", entitlement_expires_at: new Date(0) } });
  expect((await run()).status).toBe(200);
  expect(CreditService.reserveCredits).toHaveBeenCalledTimes(1);
});

it("validates content before charging", async () => {
  expect((await run("export-pdf", "")).status).toBe(500);
  expect(CreditService.reserveCredits).not.toHaveBeenCalled();
});
