/** Strip URL wrappers and trailing punctuation so the same DOI compares equal. */
export function normalizeDoi(value?: string | null): string | null {
  if (!value) return null;
  const cleaned = value
    .trim()
    .replace(/^https?:\/\/(dx\.)?doi\.org\//i, "")
    .replace(/^doi:\s*/i, "");
  const match = cleaned.match(/10\.\d{4,9}\/[^\s"'<>]+/i);
  if (!match) return null;
  const doi = match[0].replace(/[.,;)]+$/g, "").toLowerCase();
  return doi.includes("/") ? doi : null;
}
