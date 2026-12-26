import { checkSimilarity, clearSimilarityCache } from "../index";
import { findQuotedRanges, findReferencesStart, longestCommonRun, splitSentences, tokenize } from "../text";
import type { SearchInput, SourceSearcher } from "../types";

const COPIED =
  "Beginning in Great Britain around 1760 the Industrial Revolution had spread to continental Europe and the United States by about 1840.";
const ORIGINAL =
  "My neighbour keeps tomatoes beside a crooked fence and talks about them every single morning before breakfast starts.";

const wiki = {
  title: "Industrial Revolution",
  url: "https://en.wikipedia.org/wiki/Industrial_Revolution",
  type: "encyclopedia" as const,
  site: "Wikipedia",
};

function fakeSearcher(id: SourceSearcher["id"], respond: (input: SearchInput) => boolean): SourceSearcher {
  return {
    id,
    label: id,
    async search(input) {
      if (!respond(input)) return [];
      return [
        {
          source: wiki,
          runStart: input.windowStart,
          runLength: input.windowEnd - input.windowStart,
        },
      ];
    },
  };
}

beforeEach(() => clearSimilarityCache());

describe("text helpers", () => {
  it("splits sentences without breaking on abbreviations", () => {
    const text = "Smith et al. found a result. The second sentence follows here.";
    const tokens = tokenize(text);
    const spans = splitSentences(text, tokens);
    expect(spans).toHaveLength(2);
  });

  it("finds quoted ranges", () => {
    const text = 'He wrote "this is a long quoted passage here" in the end.';
    expect(findQuotedRanges(text)).toHaveLength(1);
  });

  it("finds a references heading near the end only", () => {
    const body = "Intro text. ".repeat(40);
    expect(findReferencesStart(`${body}\nReferences\nSmith (2020).`)).toBeGreaterThan(0);
    expect(findReferencesStart("References\nShort text")).toBe(-1);
  });

  it("finds the longest shared run of words", () => {
    const run = longestCommonRun(["a", "b", "c", "d", "e"], ["x", "b", "c", "d", "y"]);
    expect(run).toEqual({ aStart: 1, length: 3 });
  });
});

describe("checkSimilarity", () => {
  it("reports a match only where a source confirmed it", async () => {
    const text = `${ORIGINAL} ${COPIED}`;
    const searcher = fakeSearcher("wikipedia", (i) => i.phrase.toLowerCase().includes("industrial revolution"));
    const report = await checkSimilarity(text, { paraphrase: false, searchers: [searcher] });

    expect(report.matches).toHaveLength(1);
    expect(report.matches[0].text).toContain("Beginning in Great Britain");
    expect(report.matches[0].source.url).toBe(wiki.url);
    expect(report.matchedWords).toBeGreaterThan(0);
    expect(report.similarityPercent).toBeGreaterThan(0);
    expect(report.sentencesChecked).toBe(2);
    expect(report.sources[0].url).toBe(wiki.url);
  });

  it("returns zero similarity when nothing is found", async () => {
    const report = await checkSimilarity(ORIGINAL, { paraphrase: false, searchers: [fakeSearcher("wikipedia", () => false)] });
    expect(report.matches).toHaveLength(0);
    expect(report.similarityPercent).toBe(0);
    expect(report.sentencesChecked).toBe(1);
  });

  it("does not count quoted passages towards the score", async () => {
    const text = `${ORIGINAL} "${COPIED}"`;
    const searcher = fakeSearcher("wikipedia", (i) => i.phrase.toLowerCase().includes("industrial revolution"));
    const report = await checkSimilarity(text, { paraphrase: false, searchers: [searcher] });
    expect(report.matches).toHaveLength(1);
    expect(report.matches[0].quoted).toBe(true);
    expect(report.matchedWords).toBe(0);
    expect(report.similarityPercent).toBe(0);
  });

  it("leaves out the reference list", async () => {
    const body = `${ORIGINAL} `.repeat(6);
    const text = `${body}\nReferences\n${COPIED}`;
    const searcher = fakeSearcher("wikipedia", () => true);
    const report = await checkSimilarity(text, { paraphrase: false, searchers: [searcher] });
    expect(report.referencesExcluded).toBe(true);
    expect(report.matches.every((m) => !m.text.includes("Great Britain"))).toBe(true);
  });

  it("marks a source unavailable when its lookups fail, without inventing results", async () => {
    const broken: SourceSearcher = {
      id: "europepmc",
      label: "Europe PMC",
      async search() {
        throw new Error("network");
      },
    };
    const report = await checkSimilarity(COPIED, { paraphrase: false, searchers: [broken] });
    expect(report.searched[0].available).toBe(false);
    expect(report.matches).toHaveLength(0);
    expect(report.sentencesChecked).toBe(0);
  });

  it("samples evenly and says how much it checked when the text is long", async () => {
    const sentences = Array.from(
      { length: 30 },
      (_, i) => `Sentence number ${i} talks about unusual harbour lanterns drifting over quiet northern water tonight.`
    );
    const report = await checkSimilarity(sentences.join(" "), {
      paraphrase: false,
      searchers: [fakeSearcher("wikipedia", () => false)],
      maxWindows: 10,
    });
    expect(report.sentencesTotal).toBe(30);
    expect(report.sentencesChecked).toBe(10);
  });
});
