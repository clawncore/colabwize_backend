import type { CanonicalDocument } from "../cdm";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function line(label: string, value?: string): string {
  const text = value?.trim();
  if (!text) return "";
  return `<p><strong>${escapeHtml(label)}.</strong> ${escapeHtml(text)}</p>`;
}

/** Title page journals expect, plus the student fields when they were filled in. */
export function renderFrontMatter(doc: CanonicalDocument): string {
  const meta = doc.metadata;
  const authors = meta.authors
    .map((author) => {
      const bits = [author.name, author.affiliation, author.orcid ? `ORCID ${author.orcid}` : ""]
        .filter(Boolean);
      return bits.join(", ");
    })
    .filter(Boolean);
  const keywords = meta.keywords.filter(Boolean);
  const blocks = [
    meta.runningHead ? `<p class="running-head">Running head: ${escapeHtml(meta.runningHead)}</p>` : "",
    meta.title ? `<h1>${escapeHtml(meta.title)}</h1>` : "",
    authors.length ? `<p class="byline">${escapeHtml(authors.join("; "))}</p>` : "",
    meta.correspondingEmail ? `<p>Corresponding author: ${escapeHtml(meta.correspondingEmail)}</p>` : "",
    [meta.course, meta.instructor, meta.date].filter(Boolean).length
      ? `<p>${escapeHtml([meta.course, meta.instructor, meta.date].filter(Boolean).join(" · "))}</p>`
      : "",
    meta.abstract ? `<h2>Abstract</h2><p>${escapeHtml(meta.abstract)}</p>` : "",
    keywords.length ? `<p><strong>Keywords.</strong> ${escapeHtml(keywords.join("; "))}</p>` : "",
    line("Funding", meta.funding),
    line("Conflicts of interest", meta.conflictOfInterest),
    line("Data availability", meta.dataAvailability),
  ].filter(Boolean);
  if (!blocks.length) return "";
  return `<section class="paper-front">${blocks.join("\n")}<div class="page-break"></div></section>\n`;
}
