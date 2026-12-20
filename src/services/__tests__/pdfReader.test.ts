jest.mock("../../lib/prisma-async", () => ({ initializePrisma: jest.fn() }));
jest.mock("../../monitoring/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { externalFileId } from "../annotationService";
import { pdfReaderContext } from "../pdfReaderContext";

describe("externalFileId", () => {
  it("gives each user their own anchor for the same paper", () => {
    const a = externalFileId("user-a", "10.1000/xyz");
    const b = externalFileId("user-b", "10.1000/xyz");
    expect(a).not.toBe(b);
    expect(a).toBe(externalFileId("user-a", "10.1000/xyz"));
    expect(a).toMatch(/^ext-[0-9a-f]{32}$/);
  });
});

describe("pdfReaderContext", () => {
  it("describes what is on screen and the user's marks", () => {
    const text = pdfReaderContext({
      pdfViewer: { currentPage: 4, currentPageLabel: "112", totalPages: 20, pagesInExcerpt: ["111", "112", "113"] },
      pdfAnnotations: [
        { type: "highlight", label: "Evidence", page: "112", content: "Scores rose by  12%.", comment: "Use in results" },
        { type: "note", coordinates: { page: 3 }, content: "Check sample size" },
      ],
    });
    expect(text).toContain("On screen: page 112 of 20.");
    expect(text).toContain("Excerpt covers pages: 111, 112, 113.");
    expect(text).toContain('- Evidence, p. 112: "Scores rose by 12%." (note: Use in results)');
    expect(text).toContain('- note, p. 3: "Check sample size"');
  });

  it("caps the number of marks and ignores junk", () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ type: "highlight", page: i + 1, content: "x" }));
    const text = pdfReaderContext({ pdfAnnotations: [null, 5, ...many] });
    expect(text.split("\n").filter((line) => line.startsWith("- ")).length).toBe(60);
  });
});
