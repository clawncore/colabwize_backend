jest.mock("../openAlexService", () => ({ OpenAlexService: { getWorkByDoi: jest.fn() } }));
jest.mock("../../lib/prisma", () => ({ prisma: {} }));
jest.mock("../subscriptionService", () => ({
  SubscriptionService: {
    normalizePlanId: (plan: string) => {
      const value = (plan || "free").toLowerCase();
      if (value === "plus" || value === "student") return "plus";
      if (value === "premium" || value === "researcher") return "premium";
      return value;
    },
  },
}));

import http from "node:http";
import { AddressInfo } from "node:net";
import { parseImportTarget, importPdfFromLink } from "../pdfLinkImport";
import { isPrivateAddress, downloadPublicPdf, PdfDownloadError } from "../safePdfDownload";
import { limitsForPlan } from "../pdfChatLimits";
import { OpenAlexService } from "../openAlexService";

describe("isPrivateAddress", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.10",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "::",
    "fd12:3456::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "not-an-ip",
  ])("blocks %s", (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it.each(["8.8.8.8", "172.32.0.1", "151.101.1.69", "2606:4700:4700::1111"])(
    "allows %s",
    (address) => {
      expect(isPrivateAddress(address)).toBe(false);
    },
  );
});

describe("parseImportTarget", () => {
  it("reads DOIs in every common form", () => {
    expect(parseImportTarget("10.1038/s41586-020-2649-2")).toEqual({
      kind: "doi",
      doi: "10.1038/s41586-020-2649-2",
    });
    expect(parseImportTarget("doi: 10.1038/s41586-020-2649-2")).toEqual({
      kind: "doi",
      doi: "10.1038/s41586-020-2649-2",
    });
    expect(parseImportTarget("https://doi.org/10.1038/s41586-020-2649-2")).toEqual({
      kind: "doi",
      doi: "10.1038/s41586-020-2649-2",
    });
  });

  it("turns arXiv pages and arXiv DOIs into an arXiv id", () => {
    expect(parseImportTarget("https://arxiv.org/abs/1706.03762v5")).toEqual({
      kind: "arxiv",
      id: "1706.03762",
    });
    expect(parseImportTarget("https://arxiv.org/pdf/1706.03762.pdf")).toEqual({
      kind: "arxiv",
      id: "1706.03762",
    });
    expect(parseImportTarget("10.48550/arXiv.1706.03762")).toEqual({
      kind: "arxiv",
      id: "1706.03762",
    });
  });

  it("keeps direct links and rejects anything else", () => {
    expect(parseImportTarget("https://example.org/paper.pdf")).toEqual({
      kind: "url",
      url: "https://example.org/paper.pdf",
    });
    expect(() => parseImportTarget("   ")).toThrow(PdfDownloadError);
    expect(() => parseImportTarget("just some words")).toThrow(PdfDownloadError);
    expect(() => parseImportTarget("ftp://example.org/paper.pdf")).toThrow(PdfDownloadError);
  });
});

describe("downloadPublicPdf", () => {
  it("refuses addresses on private networks, even when a server is listening", async () => {
    const server = http.createServer((_req, res) => res.end("%PDF-1.4 secret"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await expect(downloadPublicPdf(`http://127.0.0.1:${port}/x.pdf`, 1_000_000)).rejects.toMatchObject({
        code: "IMPORT_BAD_LINK",
      });
      await expect(downloadPublicPdf(`http://localhost:${port}/x.pdf`, 1_000_000)).rejects.toMatchObject({
        code: "IMPORT_BAD_LINK",
      });
      await expect(downloadPublicPdf("http://169.254.169.254/latest/meta-data", 1000)).rejects.toMatchObject({
        code: "IMPORT_BAD_LINK",
      });
    } finally {
      server.close();
    }
  });

  it("rejects links with credentials and non-http schemes", async () => {
    await expect(downloadPublicPdf("https://user:pw@example.org/a.pdf", 1000)).rejects.toMatchObject({
      code: "IMPORT_BAD_LINK",
    });
    await expect(downloadPublicPdf("file:///etc/passwd", 1000)).rejects.toMatchObject({
      code: "IMPORT_BAD_LINK",
    });
  });
});

describe("importPdfFromLink (DOI)", () => {
  const getWorkByDoi = OpenAlexService.getWorkByDoi as jest.Mock;

  it("explains when a paper has no free copy", async () => {
    getWorkByDoi.mockResolvedValue({ title: "Closed paper", openAccessPdf: undefined });
    await expect(importPdfFromLink("10.1000/closed", 1000)).rejects.toMatchObject({
      code: "IMPORT_NOT_OPEN_ACCESS",
    });
  });

  it("explains when the DOI is unknown", async () => {
    getWorkByDoi.mockResolvedValue(null);
    await expect(importPdfFromLink("10.1000/missing", 1000)).rejects.toMatchObject({
      code: "IMPORT_NOT_FOUND",
    });
  });
});

describe("limitsForPlan", () => {
  it("gives each plan its own caps and understands plan aliases", () => {
    expect(limitsForPlan("free")).toMatchObject({ plan: "free", maxPerProject: 3, maxDocuments: 5 });
    expect(limitsForPlan(undefined).plan).toBe("free");
    expect(limitsForPlan("plus")).toMatchObject({ plan: "plus", maxPerProject: 5, maxDocuments: 10 });
    expect(limitsForPlan("student").plan).toBe("plus");
    expect(limitsForPlan("researcher")).toMatchObject({ plan: "premium", maxDocuments: 30 });
  });
});
