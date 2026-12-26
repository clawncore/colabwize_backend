export const MAX_DOCUMENT_UPLOAD_SIZE_BYTES = 10 * 1024 * 1024;

const ALLOWED_MIME_TYPES: Record<string, Set<string>> = {
  ".docx": new Set([
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ]),
  ".txt": new Set(["text/plain"]),
  ".rtf": new Set(["application/rtf", "text/rtf"]),
  ".odt": new Set(["application/vnd.oasis.opendocument.text"]),
};

const BLOCKED_COMPOUND_EXTENSIONS = new Set([
  "asp", "aspx", "bash", "bat", "cgi", "cmd", "com", "cjs", "dll",
  "dmg", "exe", "hta", "htm", "html", "jar", "js", "jsp", "mjs",
  "msi", "pdf", "php", "phtml", "phar", "pl", "ps1", "py", "rb",
  "scr", "sh", "shtml", "svg", "vbe", "vbs", "wsf",
]);

export class DocumentFileValidationError extends Error {
  constructor(
    message: string,
    readonly statusCode: number = 400,
  ) {
    super(message);
    this.name = "DocumentFileValidationError";
  }
}

export function getDocumentFileValidationError(
  fileName: string,
  mimeType?: string,
  size?: number,
): DocumentFileValidationError | null {
  if (!fileName || /[\\/\0\r\n]/.test(fileName)) {
    return new DocumentFileValidationError("Invalid document filename.");
  }

  const normalizedName = fileName.toLowerCase();
  const nameParts = normalizedName.split(".");
  const extension = nameParts[nameParts.length - 1];
  const suffixes = nameParts.slice(1, -1);
  const extensionKey = `.${extension}`;

  if (
    nameParts.length < 2 ||
    !nameParts[0] ||
    !Object.prototype.hasOwnProperty.call(ALLOWED_MIME_TYPES, extensionKey) ||
    suffixes.some((suffix) => BLOCKED_COMPOUND_EXTENSIONS.has(suffix))
  ) {
    return new DocumentFileValidationError(
      "Only DOCX, TXT, RTF, and ODT documents are supported. Files with misleading compound extensions are not allowed.",
    );
  }

  const normalizedMimeType = mimeType?.split(";")[0].trim().toLowerCase();
  if (
    normalizedMimeType &&
    normalizedMimeType !== "application/octet-stream" &&
    !ALLOWED_MIME_TYPES[extensionKey].has(normalizedMimeType)
  ) {
    return new DocumentFileValidationError(
      "The document file type does not match its extension.",
    );
  }

  if (size !== undefined && size > MAX_DOCUMENT_UPLOAD_SIZE_BYTES) {
    return new DocumentFileValidationError(
      "Document file is too large. The maximum allowed size is 10MB.",
      413,
    );
  }

  return null;
}

export function assertAllowedDocumentFile(
  fileName: string,
  mimeType?: string,
  size?: number,
): void {
  const validationError = getDocumentFileValidationError(fileName, mimeType, size);
  if (validationError) throw validationError;
}

export function isAllowedDocumentFile(
  fileName: string,
  mimeType?: string,
  size?: number,
): boolean {
  return getDocumentFileValidationError(fileName, mimeType, size) === null;
}
