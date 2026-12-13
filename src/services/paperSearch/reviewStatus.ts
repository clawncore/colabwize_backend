const SEMANTIC_SCHOLAR_REVIEWED = new Set([
  "JournalArticle",
  "Review",
  "Conference",
  "MetaAnalysis",
  "SystematicReview",
  "ClinicalTrial",
  "RandomizedControlledTrial",
  "CaseReport",
]);

const SEMANTIC_SCHOLAR_UNREVIEWED = new Set(["Preprint", "Dataset", "News"]);

const OPENALEX_REVIEWED = new Set(["article", "review"]);
const OPENALEX_UNREVIEWED = new Set([
  "preprint",
  "dissertation",
  "editorial",
  "paratext",
  "letter",
  "erratum",
  "dataset",
  "peer-review",
]);

const CROSSREF_REVIEWED = new Set([
  "journal-article",
  "proceedings-article",
]);
const CROSSREF_UNREVIEWED = new Set([
  "posted-content",
  "dataset",
  "peer-review",
  "component",
]);

const PUBMED_REVIEWED = [
  "journal article",
  "review",
  "systematic review",
  "meta-analysis",
  "clinical trial",
  "randomized controlled trial",
];

export function peerReviewedFromSemanticScholar(
  publicationTypes?: string[] | null,
): boolean | null {
  if (!publicationTypes || publicationTypes.length === 0) return null;
  if (publicationTypes.some((type) => SEMANTIC_SCHOLAR_REVIEWED.has(type))) return true;
  if (publicationTypes.some((type) => SEMANTIC_SCHOLAR_UNREVIEWED.has(type))) return false;
  return null;
}

export function peerReviewedFromOpenAlex(type?: string | null): boolean | null {
  if (!type) return null;
  const normalized = type.toLowerCase();
  if (OPENALEX_REVIEWED.has(normalized)) return true;
  if (OPENALEX_UNREVIEWED.has(normalized)) return false;
  return null;
}

export function peerReviewedFromCrossref(type?: string | null): boolean | null {
  if (!type) return null;
  const normalized = type.toLowerCase();
  if (CROSSREF_REVIEWED.has(normalized)) return true;
  if (CROSSREF_UNREVIEWED.has(normalized)) return false;
  return null;
}

export function peerReviewedFromPubMed(publicationTypes?: string[] | null): boolean | null {
  if (!publicationTypes || publicationTypes.length === 0) return null;
  const normalized = publicationTypes.map((type) => type.toLowerCase());
  if (normalized.some((type) => PUBMED_REVIEWED.some((label) => type.includes(label)))) {
    return true;
  }
  if (normalized.some((type) => type.includes("preprint") || type.includes("newspaper"))) {
    return false;
  }
  return null;
}

export function crossrefIsRetracted(updateTo: unknown): boolean {
  if (!Array.isArray(updateTo)) return false;
  return updateTo.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const record = entry as { type?: string; label?: string };
    const type = (record.type || "").toLowerCase();
    const label = (record.label || "").toLowerCase();
    return type === "retraction" || label.includes("retract");
  });
}
