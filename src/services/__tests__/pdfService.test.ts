import fs from "node:fs";
import path from "node:path";
import { PdfService } from "../pdfService";

/** A one-page PDF (made with Chrome) containing "Hello ColabWize reader". */
const SAMPLE_PDF = fs.readFileSync(path.join(__dirname, "fixtures", "sample.pdf"));

describe("PdfService.extractText", () => {
  it("reads text from a PDF", async () => {
    const text = await PdfService.extractText(SAMPLE_PDF);
    expect(text).toContain("Hello ColabWize reader");
  });

  it("still works when the server has defined browser globals (as the collaboration server does)", async () => {
    const globals = globalThis as Record<string, unknown>;
    globals.window = { fake: true };
    globals.document = { fake: true };
    globals.history = undefined;
    try {
      const text = await PdfService.extractText(SAMPLE_PDF);
      expect(text).toContain("Hello ColabWize reader");
    } finally {
      delete globals.window;
      delete globals.document;
      delete globals.history;
    }
  });

  it("reports a clear error for a file that is not a PDF", async () => {
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(PdfService.extractText(Buffer.from("not a pdf at all"))).rejects.toThrow(
      "Failed to parse PDF document",
    );
  });
});