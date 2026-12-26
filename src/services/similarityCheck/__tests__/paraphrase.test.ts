import { checkSimilarity, clearSimilarityCache } from "../index";
import {
  buildQueries,
  cleanSourceText,
  contentStems,
  findParaphrases,
  qualifies,
  stem,
  type CandidateSentence,
  type EmbedFn,
  type FetchCandidatesFn,
} from "../paraphrase";
import type { SourceInfo, SourceSearcher } from "../types";

const wiki: SourceInfo = { title: "Photosynthesis", url: "https://en.wikipedia.org/wiki/Photosynthesis", type: "encyclopedia", site: "Wikipedia" };
const paper: SourceInfo = { title: "Plant energy", url: "https://doi.org/10.1000/plant", type: "research", site: "Europe PMC" };

const SOURCE_SENTENCE =
  "Photosynthesis is a biological process by which plants and other organisms convert light energy into chemical energy that fuels their activities.";
const PARAPHRASED =
  "Photosynthesis is a biological process utilized by plants and specific organisms to transform light energy into chemical energy, which fuels their cellular activities.";
const UNRELATED = "My neighbour keeps tomatoes beside a crooked fence and talks about them every single morning.";
const CALVIN = "The Calvin cycle takes place in the stroma of the chloroplast during daylight hours.";

const candidate = (text: string, source: SourceInfo = wiki): CandidateSentence => ({ text, display: text, source });
const fetchFake: FetchCandidatesFn = async () => [candidate(SOURCE_SENTENCE), candidate(CALVIN)];

/** Gives the paraphrase and its source near-identical vectors and everything else an unrelated one. */
const embedFake: EmbedFn = async (texts) =>
  texts.map((t) => (t === PARAPHRASED || t === SOURCE_SENTENCE ? [1, 0.05, 0] : t.includes("Calvin") ? [0.3, 1, 0] : [0, 0, 1]));

const noSearch: SourceSearcher = { id: "wikipedia", label: "Wikipedia", search: async () => [] };

beforeEach(() => clearSimilarityCache());

describe("stem and contentStems", () => {
  it("reduces word endings so close forms compare equal", () => {
    expect(stem("utilized")).toBe(stem("utilize"));
    expect(stem("sugars")).toBe(stem("sugar"));
    expect(stem("processes")).toBe(stem("process"));
  });

  it("drops stopwords and numbers", () => {
    expect(contentStems("The 3 plants are in the garden")).toEqual(["plant", "garden"]);
  });
});

describe("cleanSourceText", () => {
  it("removes dates in brackets, pronunciation stubs and footnote marks", () => {
    expect(cleanSourceText("Albert Einstein (14 March 1879 – 18 April 1955) was a physicist.[1]")).toBe(
      "Albert Einstein was a physicist.",
    );
    expect(cleanSourceText("Deoxyribonucleic acid (; DNA) is a polymer[a] of two chains.")).toBe(
      "Deoxyribonucleic acid is a polymer of two chains.",
    );
  });
});

describe("buildQueries", () => {
  it("builds one short query per sentence", () => {
    const queries = buildQueries([PARAPHRASED, CALVIN]);
    expect(queries).toHaveLength(2);
    expect(queries[0]).toContain("Photosynthesis");
    for (const q of queries) expect(q.split(" ").length).toBeLessThanOrEqual(4);
  });

  it("puts names ahead of long generic words", () => {
    const [first, second] = buildQueries([
      "Albert Einstein was a German-born theoretical physicist who is best known for developing the theory of relativity.",
      "Einstein also made important contributions to quantum mechanics, and was thus a central figure in the revolutionary reshaping of the scientific understanding of nature.",
    ]);
    expect(first).toContain("Albert");
    expect(first).toContain("Einstein");
    expect(second).toContain("Einstein");
    expect(second).not.toMatch(/contributions|revolutionary|understanding/);
  });
});

describe("qualifies", () => {
  it("accepts a clear meaning match, or a slightly weaker one with strong word overlap", () => {
    expect(qualifies(0.75, 0.2)).toBe(true);
    expect(qualifies(0.69, 0.6)).toBe(true);
    expect(qualifies(0.69, 0.3)).toBe(false);
    expect(qualifies(0.6, 0.9)).toBe(false);
  });

  it("only accepts near copies without embeddings", () => {
    expect(qualifies(null, 0.65)).toBe(true);
    expect(qualifies(null, 0.5)).toBe(false);
  });
});

describe("findParaphrases", () => {
  const signal = new AbortController().signal;

  it("matches a reworded sentence to its source by meaning", async () => {
    const { hits, usedEmbeddings } = await findParaphrases(
      [{ index: 0, text: PARAPHRASED }, { index: 1, text: UNRELATED }],
      signal,
      { fetch: fetchFake, embed: embedFake },
    );
    expect(usedEmbeddings).toBe(true);
    expect(hits).toHaveLength(1);
    expect(hits[0].index).toBe(0);
    expect(hits[0].sourceText).toBe(SOURCE_SENTENCE);
    expect(hits[0].cosine).toBeGreaterThan(0.9);
  });

  it("compares the cleaned text but shows the source as written", async () => {
    const written = "Photosynthesis (from Greek) is a biological process by which plants and other organisms convert light energy into chemical energy that fuels their activities.[2]";
    const { hits } = await findParaphrases([{ index: 0, text: PARAPHRASED }], signal, {
      fetch: async () => [{ text: cleanSourceText(written), display: written, source: wiki }],
      embed: embedFake,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0].sourceText).toBe(written);
  });

  it("does not match a sentence on the same topic with a different meaning", async () => {
    const sameTopic = "Photosynthesis in plants was studied by early chemists using light and sealed jars of organisms.";
    const { hits } = await findParaphrases([{ index: 0, text: sameTopic }], signal, {
      fetch: fetchFake,
      embed: async (texts) => texts.map((t) => (t === sameTopic ? [1, 0, 0] : [0.5, 0.86, 0])),
    });
    expect(hits).toHaveLength(0);
  });

  it("falls back to strict word overlap when embeddings are unavailable", async () => {
    const lightEdit =
      "Photosynthesis is a biological process by which plants and other organisms converted light energy into chemical energy that fuel their activities.";
    const { hits, usedEmbeddings } = await findParaphrases(
      [{ index: 0, text: lightEdit }, { index: 1, text: "Green leaves capture sunshine and keep it as sugar that the plant can burn later on." }],
      signal,
      { fetch: fetchFake, embed: async () => null },
    );
    expect(usedEmbeddings).toBe(false);
    expect(hits.map((h) => h.index)).toEqual([0]);
  });

  it("also compares against extra candidates supplied later", async () => {
    const { hits } = await findParaphrases([{ index: 0, text: PARAPHRASED }], signal, {
      fetch: async () => [],
      embed: embedFake,
      extraCandidates: async () => [candidate(SOURCE_SENTENCE, paper)],
    });
    expect(hits).toHaveLength(1);
    expect(hits[0].source.url).toBe(paper.url);
  });

  it("returns nothing when no related sources were found", async () => {
    const { hits, usedEmbeddings } = await findParaphrases([{ index: 0, text: PARAPHRASED }], signal, {
      fetch: async () => [],
      embed: embedFake,
    });
    expect(hits).toEqual([]);
    expect(usedEmbeddings).toBeNull();
  });
});

describe("checkSimilarity with the paraphrase stage", () => {
  it("reports paraphrases separately from same-wording matches", async () => {
    const report = await checkSimilarity(`${PARAPHRASED} ${UNRELATED}`, {
      searchers: [noSearch],
      paraphraseDeps: { fetch: fetchFake, embed: embedFake },
    });
    expect(report.paraphraseCheck).toBe("meaning");
    expect(report.matches).toHaveLength(1);
    expect(report.matches[0].kind).toBe("paraphrase");
    expect(report.matches[0].sourceText).toBe(SOURCE_SENTENCE);
    expect(report.exactWords).toBe(0);
    expect(report.paraphraseWords).toBeGreaterThan(0);
    expect(report.similarityPercent).toBe(report.paraphrasePercent);
  });

  it("does not report a paraphrase for a sentence that matched word for word", async () => {
    const exact: SourceSearcher = {
      id: "wikipedia",
      label: "Wikipedia",
      search: async (input) => [{ source: wiki, runStart: 0, runLength: input.sentenceNorm.length }],
    };
    const report = await checkSimilarity(PARAPHRASED, {
      searchers: [exact],
      paraphraseDeps: { fetch: fetchFake, embed: embedFake },
    });
    expect(report.matches.map((m) => m.kind)).toEqual(["exact"]);
  });

  it("marks the rest of a partly copied sentence as a paraphrase", async () => {
    const partial: SourceSearcher = {
      id: "europepmc",
      label: "Europe PMC",
      search: async (input) =>
        input.windowStart === 0 ? [{ source: paper, ref: { kind: "europepmc", id: "1", source: "MED" }, runStart: 0, runLength: 8 }] : [],
    };
    const report = await checkSimilarity(PARAPHRASED, {
      searchers: [partial],
      paraphraseDeps: { fetch: async () => [], embed: embedFake, fetchSources: async () => [candidate(SOURCE_SENTENCE, paper)] },
    });
    expect(report.matches.map((m) => m.kind)).toEqual(["exact", "paraphrase"]);
    const [exact, rest] = report.matches;
    expect(rest.start).toBeGreaterThan(exact.end);
    expect(rest.source.url).toBe(paper.url);
    expect(report.matchedWords).toBe(report.totalWords);
  });

  it("keeps working when the paraphrase stage fails", async () => {
    const report = await checkSimilarity(PARAPHRASED, {
      searchers: [noSearch],
      paraphraseDeps: {
        fetch: async () => {
          throw new Error("network");
        },
      },
    });
    expect(report.paraphraseCheck).toBe("off");
    expect(report.matches).toHaveLength(0);
  });
});
