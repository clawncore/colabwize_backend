import {
  getDocumentFileValidationError,
  isAllowedDocumentFile,
  MAX_DOCUMENT_UPLOAD_SIZE_BYTES,
} from "./documentFileValidation";

describe("document file validation", () => {
  it.each([
    ["paper.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["paper.txt", "text/plain"],
    ["paper.rtf", "application/rtf"],
    ["paper.odt", "application/vnd.oasis.opendocument.text"],
    ["paper.final.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["paper.docx", "application/octet-stream"],
  ])("accepts supported document %s", (fileName, mimeType) => {
    expect(isAllowedDocumentFile(fileName, mimeType, 1024)).toBe(true);
  });

  it.each([
    "payload.php.docx",
    "script.js.odt",
    "report.pdf.txt",
    "report.pdf",
    "script.js",
    "shell.php",
    "archive.doc",
  ])("rejects unsupported or misleading filename %s", (fileName) => {
    expect(isAllowedDocumentFile(fileName, "application/octet-stream")).toBe(false);
  });

  it("rejects mismatched MIME types, unsafe paths, and oversized files", () => {
    expect(getDocumentFileValidationError("paper.docx", "text/javascript")).not.toBeNull();
    expect(getDocumentFileValidationError("..\\paper.docx")).not.toBeNull();
    expect(
      getDocumentFileValidationError(
        "paper.docx",
        undefined,
        MAX_DOCUMENT_UPLOAD_SIZE_BYTES + 1,
      )?.statusCode,
    ).toBe(413);
  });
});
