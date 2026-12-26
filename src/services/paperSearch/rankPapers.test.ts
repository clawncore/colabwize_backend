import type { AcademicPaper } from "../semanticScholarService";
import { applySearchView, dedupeAndRank, filterAndSort, type RetrievedPaper } from "./rankPapers";
import { parseQueryIntent } from "./queryIntent";

function paper(partial: Partial<RetrievedPaper> & Pick<RetrievedPaper, "title" | "source">): RetrievedPaper {
  return {
    id: partial.id || partial.title,
    authors: partial.authors || ["Ada Lovelace"],
    year: partial.year ?? 2020,
    url: partial.url || "https://example.org/paper",
    citationCount: partial.citationCount ?? 0,
    sourceRank: partial.sourceRank ?? 0,
    ...partial,
  };
}

describe("dedupeAndRank", () => {
  it("ranks an exact title above a more famous unrelated paper", () => {
    const intent = parseQueryIntent("Attention is all you need");
    const ranked = dedupeAndRank(
      [
        paper({
          title: "Deep residual learning for image recognition",
          source: "semantic_scholar",
          sourceRank: 0,
          citationCount: 80000,
          year: 2016,
        }),
        paper({
          title: "Attention is all you need",
          source: "openalex",
          sourceRank: 4,
          citationCount: 5000,
          year: 2017,
        }),
      ],
      intent,
    );
    expect(ranked[0].title).toBe("Attention is all you need");
    expect(ranked[0].source).toBe("openalex");
    expect(ranked[0].relevanceScore).toBe(100);
    expect(ranked[1].relevanceScore).toBeLessThan(80);
  });

  it("does not merge a title that merely contains another title", () => {
    const intent = parseQueryIntent("attention");
    const ranked = dedupeAndRank(
      [
        paper({ title: "Attention is all you need", source: "openalex", doi: "10.1000/attention" }),
        paper({
          title: "Attention is all you need for speech recognition",
          source: "crossref",
          doi: "10.1000/speech",
        }),
      ],
      intent,
    );
    expect(ranked).toHaveLength(2);
  });

  it("merges the same DOI and keeps the richest metadata", () => {
    const intent = parseQueryIntent("10.1038/nature12373");
    const ranked = dedupeAndRank(
      [
        paper({
          title: "A short title",
          source: "openalex",
          doi: "https://doi.org/10.1038/nature12373",
          citationCount: 10,
          abstract: "Short.",
          year: 2013,
          sourceRank: 1,
        }),
        paper({
          title: "A short title with the full wording",
          source: "crossref",
          doi: "10.1038/nature12373",
          citationCount: 40,
          venue: "Nature",
          abstract: "This abstract is long enough to replace the stub from the other database record.",
          year: 2013,
          peerReviewed: true,
          sourceRank: 0,
          authors: ["One Author", "Two Author", "Three Author"],
        }),
      ],
      intent,
    );
    expect(ranked).toHaveLength(1);
    expect(ranked[0].citationCount).toBe(40);
    expect(ranked[0].journal).toBe("Nature");
    expect(ranked[0].doi).toBe("10.1038/nature12373");
    expect(ranked[0].authors).toHaveLength(3);
    expect(ranked[0].peerReviewed).toBe(true);
    expect(ranked[0].abstract?.startsWith("This abstract")).toBe(true);
  });

  it("keeps a retraction flag and treats an arXiv-only record as a preprint", () => {
    const intent = parseQueryIntent("retraction watch example study");
    const ranked = dedupeAndRank(
      [
        paper({
          title: "Retraction watch example study",
          source: "crossref",
          retracted: true,
          peerReviewed: true,
          doi: "10.1000/retracted",
        }),
        paper({
          title: "A preprint only result about cells",
          source: "arxiv",
          peerReviewed: false,
          doi: "10.1000/preprint",
        }),
      ],
      intent,
    );
    const retracted = ranked.find((item) => item.doi === "10.1000/retracted");
    const preprint = ranked.find((item) => item.doi === "10.1000/preprint");
    expect(retracted?.retracted).toBe(true);
    expect(preprint?.peerReviewed).toBe(false);
  });

  it("lets a journal record override an arXiv preprint of the same work", () => {
    const intent = parseQueryIntent("shared paper title for review status");
    const ranked = dedupeAndRank(
      [
        paper({
          title: "Shared paper title for review status",
          source: "arxiv",
          peerReviewed: false,
          doi: "10.1000/same",
          sourceRank: 0,
        }),
        paper({
          title: "Shared paper title for review status",
          source: "crossref",
          peerReviewed: true,
          doi: "10.1000/same",
          venue: "Cell",
          sourceRank: 1,
        }),
      ],
      intent,
    );
    expect(ranked).toHaveLength(1);
    expect(ranked[0].peerReviewed).toBe(true);
    expect(ranked[0].journal).toBe("Cell");
  });
});

describe("source preference", () => {
  it("lists a preferred database ahead of an equally loose paper", () => {
    const ranked = filterAndSort(
      [
        paper({ title: "Alpha", source: "crossref", relevanceScore: 40, citationCount: 100 }),
        paper({ title: "Beta", source: "pubmed", relevanceScore: 40, citationCount: 1 }),
      ],
      { sourcePreference: ["pubmed", "crossref"] },
    );
    expect(ranked[0].title).toBe("Beta");
  });

  it("keeps an exact paper ahead of a preferred loose match", () => {
    const ranked = filterAndSort(
      [
        paper({ title: "Loose", source: "pubmed", relevanceScore: 40 }),
        paper({ title: "Exact", source: "crossref", relevanceScore: 100 }),
      ],
      { sourcePreference: ["pubmed"] },
    );
    expect(ranked[0].title).toBe("Exact");
  });
});

describe("applySearchView", () => {
  const papers: AcademicPaper[] = [
    paper({ title: "Older", source: "openalex", year: 2015, citationCount: 10, relevanceScore: 80, openAccess: false }),
    paper({ title: "Newer", source: "pubmed", year: 2023, citationCount: 2, relevanceScore: 70, openAccess: true }),
    paper({ title: "Undated", source: "crossref", year: 0, citationCount: 100, relevanceScore: 90, openAccess: true }),
  ];

  it("keeps papers whose authors include every filter word", () => {
    const visible = filterAndSort(
      [
        paper({ title: "Hit", source: "openalex", authors: ["Ranga Rao Ambati"], year: 2019 }),
        paper({ title: "Miss", source: "crossref", authors: ["Hissashi Iwamoto"], year: 2024 }),
      ],
      { author: "Rao Ambati" },
    );
    expect(visible.map((item) => item.title)).toEqual(["Hit"]);
  });

  it("drops undated papers when a year range is set", () => {
    const visible = applySearchView(papers, { yearFrom: 2020, yearTo: 2024 });
    expect(visible.map((item) => item.title)).toEqual(["Newer"]);
  });

  it("filters to open access and sorts by year", () => {
    const visible = applySearchView(papers, { openAccess: true, sort: "year" });
    expect(visible.map((item) => item.title)).toEqual(["Newer", "Undated"]);
  });

  it("pages after sorting by citations", () => {
    const page = applySearchView(papers, { sort: "citations", offset: 1, limit: 1 });
    expect(page).toHaveLength(1);
    expect(page[0].title).toBe("Older");
  });
});
