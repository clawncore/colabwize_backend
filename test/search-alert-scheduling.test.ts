jest.mock("../src/lib/prisma", () => ({ prisma: { searchAlert: { findMany: jest.fn(), updateMany: jest.fn() } } }));
jest.mock("../src/services/academicSearchService", () => ({ AcademicSearchService: { searchPapers: jest.fn() } }));
jest.mock("../src/services/emailService", () => ({ EmailService: { sendSearchAlertEmail: jest.fn() } }));
jest.mock("../src/monitoring/logger", () => ({ __esModule: true, default: { error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));
import { prisma } from "../src/lib/prisma";
import { AcademicSearchService } from "../src/services/academicSearchService";
import { EmailService } from "../src/services/emailService";
import { SearchAlertService } from "../src/services/searchAlertService";

beforeEach(() => jest.resetAllMocks());
it("sends a due alert only when this worker wins the timestamp claim", async () => {
  const alert = { id: "alert", query: "research", frequency: "daily", last_checked: null, user: { email: "user@example.com", full_name: "Researcher" } };
  (prisma.searchAlert.findMany as jest.Mock).mockResolvedValue([alert]);
  (AcademicSearchService.searchPapers as jest.Mock).mockResolvedValue([{ id: "paper" }]);
  (prisma.searchAlert.updateMany as jest.Mock).mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
  await SearchAlertService.runAutomatedChecks(); await SearchAlertService.runAutomatedChecks();
  expect(EmailService.sendSearchAlertEmail).toHaveBeenCalledTimes(1);
  expect(prisma.searchAlert.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "alert", is_active: true, last_checked: null } }));
});
it("does not run a weekly alert before it is due", async () => {
  (prisma.searchAlert.findMany as jest.Mock).mockResolvedValue([{ frequency: "weekly", last_checked: new Date() }]);
  await SearchAlertService.runAutomatedChecks();
  expect(AcademicSearchService.searchPapers).not.toHaveBeenCalled();
});
