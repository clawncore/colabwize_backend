export interface PdfViewerState {
  currentPage?: number;
  currentPageLabel?: string;
  totalPages?: number;
  pagesInExcerpt?: string[];
}

interface ReaderMark {
  page?: unknown;
  label?: unknown;
  type?: unknown;
  content?: unknown;
  comment?: unknown;
  coordinates?: { page?: unknown };
}

/** The reader sends the pages on screen (and either side), never the whole paper. */
export const PDF_EXCERPT_CHARS = 12000;
export const PDF_ANNOTATION_LIMIT = 60;

const clip = (value: unknown, max: number) =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";

/** Tells the model what the reader is showing and what the user has marked, in a compact form. */
export function pdfReaderContext(context: { pdfViewer?: PdfViewerState; pdfAnnotations?: unknown[] }): string {
  const viewer = context.pdfViewer;
  const lines: string[] = ["", "[PDF READER]"];
  lines.push(
    "The user is reading this paper in the ColabWize PDF reader to use it in their own writing. The paper excerpt above is the text of the pages on screen, not the user's manuscript.",
  );
  if (viewer?.currentPage) {
    const label = clip(viewer.currentPageLabel, 20) || String(viewer.currentPage);
    lines.push(`On screen: page ${label}${viewer.totalPages ? ` of ${viewer.totalPages}` : ""}.`);
  }
  if (Array.isArray(viewer?.pagesInExcerpt) && viewer.pagesInExcerpt.length) {
    lines.push(`Excerpt covers pages: ${viewer.pagesInExcerpt.map((page) => clip(page, 20)).join(", ")}.`);
  }
  lines.push(
    "When you quote or rely on the paper, give the page (p. N). If the answer is on pages you cannot see, say so and suggest the user scroll there.",
  );

  const annotations = Array.isArray(context.pdfAnnotations) ? context.pdfAnnotations.slice(0, PDF_ANNOTATION_LIMIT) : [];
  if (annotations.length) {
    lines.push("", "The user's marks so far (label, page, passage, their note):");
    annotations.forEach((raw) => {
      const ann = (raw && typeof raw === "object" ? raw : {}) as ReaderMark;
      const page = ann.page ?? ann.coordinates?.page ?? "?";
      const label = clip(ann.label, 30) || clip(ann.type, 20) || "mark";
      const passage = clip(ann.content, 300);
      const note = clip(ann.comment, 300);
      lines.push(`- ${label}, p. ${clip(String(page), 20)}${passage ? `: "${passage}"` : ""}${note ? ` (note: ${note})` : ""}`);
    });
  }
  lines.push("[END PDF READER]", "");
  return lines.join("\n");
}
