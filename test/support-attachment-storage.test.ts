jest.mock("../src/lib/prisma", () => ({ prisma: { supportTicket: { create: jest.fn(), findUnique: jest.fn() } } }));
jest.mock("../src/services/supabaseStorageService", () => ({ SupabaseStorageService: { createSignedUrl: jest.fn() } }));
jest.mock("../src/services/emailService", () => ({ EmailService: {} }));
jest.mock("../src/services/secrets-service", () => ({ __esModule: true, default: {} }));
jest.mock("../src/monitoring/logger", () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn() } }));
import { prisma } from "../src/lib/prisma";
import { SupportTicketService } from "../src/services/supportTicketService";
import { SupabaseStorageService } from "../src/services/supabaseStorageService";

const ticket = { id: "ticket", user_id: "owner", attachment_url: "support-storage:owner/attachment.txt" };
beforeEach(() => {
  jest.restoreAllMocks(); jest.resetAllMocks();
  jest.spyOn(SupportTicketService, "notifySupportTeam").mockResolvedValue(undefined);
  jest.spyOn(SupportTicketService, "logTicketAction").mockResolvedValue(undefined);
  jest.spyOn(SupportTicketService, "isUserAdmin").mockResolvedValue(false);
});
it("keeps a permanent storage reference and creates a fresh download URL on each read", async () => {
  (prisma.supportTicket.findUnique as jest.Mock).mockResolvedValue(ticket);
  (SupabaseStorageService.createSignedUrl as jest.Mock).mockResolvedValueOnce("signed-first").mockResolvedValueOnce("signed-second");
  expect((await SupportTicketService.getTicketById("owner", "ticket"))?.attachment_url).toBe("signed-first");
  expect((await SupportTicketService.getTicketById("owner", "ticket"))?.attachment_url).toBe("signed-second");
  expect(ticket.attachment_url).toBe("support-storage:owner/attachment.txt");
});
it("does not issue a signed attachment URL to another user", async () => {
  (prisma.supportTicket.findUnique as jest.Mock).mockResolvedValue(ticket);
  await expect(SupportTicketService.getTicketById("other", "ticket")).rejects.toThrow();
  expect(SupabaseStorageService.createSignedUrl).not.toHaveBeenCalled();
});
it("does not report a saved ticket as failed when attachment signing is unavailable", async () => {
  (prisma.supportTicket.create as jest.Mock).mockResolvedValue(ticket);
  (SupabaseStorageService.createSignedUrl as jest.Mock).mockRejectedValue(new Error("Storage unavailable"));
  const result = await SupportTicketService.createSupportTicket({ ...ticket, subject: "technical", message: "Help", priority: "normal" } as any);
  expect(result.id).toBe("ticket"); expect(result.attachment_url).toBeNull();
});
it("rejects attaching another user's private storage object", async () => {
  await expect(SupportTicketService.createSupportTicket({ ...ticket, attachment_url: "support-storage:other/file.txt" } as any)).rejects.toThrow();
  expect(prisma.supportTicket.create).not.toHaveBeenCalled();
});
