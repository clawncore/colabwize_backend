import { OpenAlexService } from "./openAlexService";
import { PdfDownloadError, downloadPublicPdf } from "./safePdfDownload";

export type ImportTarget =
  | { kind: "doi"; doi: string }
  | { kind: "arxiv"; id: string }
  | { kind: "url"; url: string };

const DOI_PATTERN = /^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)?(10\.\d{4,9}\/\S+)$/i;
const ARXIV_PATTERN = /^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/([\w.\-/]+?)(?:v\d+)?(?:\.pdf)?\/?$/i;

/** Works out what the user pasted: a DOI, an arXiv page, or a direct link. */
export function parseImportTarget(input: string): ImportTarget {
  const text = input.trim();
  if (!text) throw new PdfDownloadError("IMPORT_BAD_LINK", "Paste a link or a DOI.");

  const doi = text.match(DOI_PATTERN);
  if (doi) {
    const value = decodeURIComponent(doi[1]).replace(/[.,;)]+$/, "");
    const arxivDoi = value.match(/^10\.48550\/arxiv\.(.+)$/i);
    return arxivDoi ? { kind: "arxiv", id: arxivDoi[1] } : { kind: "doi", doi: value };
  }

  const arxiv = text.match(ARXIV_PATTERN);
  if (arxiv) return { kind: "arxiv", id: arxiv[1] };

  if (/^https?:\/\//i.test(text)) return { kind: "url", url: text };
  throw new PdfDownloadError("IMPORT_BAD_LINK", "That does not look like a link or a DOI.");
}

export interface ImportedPdf {
  buffer: Buffer;
  filename: string;
  sourceUrl: string;
}

/** Turns a paper title into a safe PDF file name. */
export function pdfFilenameFromTitle(title: string): string {
  return filenameFrom(title, "imported-paper");
}

function filenameFrom(title: string | undefined, fallback: string): string {
  const cleaned = (title ?? "")
    .replace(/[\\/:*?"<>|\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return `${cleaned || fallback}.pdf`;
}

function fallbackName(url: string): string {
  try {
    const last = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() ?? "");
    return last.replace(/\.pdf$/i, "") || "imported-paper";
  } catch {
    return "imported-paper";
  }
}

/** Finds the open-access PDF behind a link or DOI and downloads it. */
export async function importPdfFromLink(input: string, maxBytes: number): Promise<ImportedPdf> {
  const target = parseImportTarget(input);

  if (target.kind === "arxiv") {
    const url = `https://arxiv.org/pdf/${target.id}`;
    return {
      buffer: await downloadPublicPdf(url, maxBytes),
      filename: filenameFrom(undefined, `arXiv ${target.id.replace(/\//g, "-")}`),
      sourceUrl: `https://arxiv.org/abs/${target.id}`,
    };
  }

  if (target.kind === "url") {
    return {
      buffer: await downloadPublicPdf(target.url, maxBytes),
      filename: filenameFrom(undefined, fallbackName(target.url)),
      sourceUrl: target.url,
    };
  }

  const paper = await OpenAlexService.getWorkByDoi(target.doi);
  if (!paper) {
    throw new PdfDownloadError("IMPORT_NOT_FOUND", "We could not find a paper with that DOI.");
  }
  if (!paper.openAccessPdf) {
    throw new PdfDownloadError(
      "IMPORT_NOT_OPEN_ACCESS",
      "That paper has no free copy we can fetch. Download it yourself and upload the file instead.",
    );
  }
  return {
    buffer: await downloadPublicPdf(paper.openAccessPdf, maxBytes),
    filename: filenameFrom(paper.title, `doi-${target.doi.replace(/\//g, "-")}`),
    sourceUrl: `https://doi.org/${target.doi}`,
  };
}
