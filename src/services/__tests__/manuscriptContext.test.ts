import {
  buildManuscriptContext,
  manuscriptToBlocks,
  type Manuscript,
} from "../manuscriptContext";
import { fallbackPlan } from "../pdfChatPlanner";
import { keywordTerms, looksLikeReferenceList } from "../vectorStoreService";

jest.mock("../../lib/prisma", () => ({ prisma: {} }));
jest.mock("../secrets-service", () => ({ SecretsService: {} }));

const doc = {
  type: "doc",
  content: [
    { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Sleep and memory" }] },
    { type: "paragraph", content: [{ type: "text", text: "We argue that sleep deprivation impairs memory consolidation in students." }] },
    { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Methods" }] },
    { type: "bulletList", content: [
      { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Survey of 200 students" }] }] },
    ] },
    { type: "image", attrs: { src: "data:image/png;base64,AAAA" } },
  ],
};

function manuscript(blocks = manuscriptToBlocks(doc)): Manuscript {
  return { id: "p1", title: "Sleep and memory", wordCount: 30, blocks };
}

describe("manuscriptToBlocks", () => {
  it("keeps headings, text and lists, and drops images", () => {
    const blocks = manuscriptToBlocks(doc);
    expect(blocks.map((b) => b.kind)).toEqual(["heading", "paragraph", "heading", "list"]);
    expect(blocks[1].section).toBe("Sleep and memory");
    expect(blocks[3].section).toBe("Methods");
    expect(JSON.stringify(blocks)).not.toContain("base64");
  });

  it("reads legacy HTML content", () => {
    const blocks = manuscriptToBlocks("<h2>Intro</h2><p>Hello <b>world</b></p>");
    expect(blocks).toEqual([
      expect.objectContaining({ kind: "heading", text: "Intro" }),
      expect.objectContaining({ kind: "paragraph", text: "Hello world", section: "Intro" }),
    ]);
  });
});

describe("buildManuscriptContext", () => {
  it("includes the whole draft when it fits", () => {
    const text = buildManuscriptContext(manuscript(), ["memory"]);
    expect(text).toContain("We argue that sleep deprivation");
    expect(text).toContain("Survey of 200 students");
    expect(text).toContain("Outline:");
  });

  it("selects question-relevant paragraphs from a long draft within budget", () => {
    const filler = Array.from({ length: 120 }, (_, i) => ({
      kind: "paragraph" as const,
      section: "Background",
      text: `Filler paragraph number ${i} about unrelated municipal budgeting topics and roads. `.repeat(4),
    }));
    const needle = {
      kind: "paragraph" as const,
      section: "Discussion",
      text: "Caffeine intake moderates the relationship between insomnia and exam performance.",
    };
    const blocks = [...filler.slice(0, 60), needle, ...filler.slice(60)];
    const text = buildManuscriptContext(manuscript(blocks), ["caffeine insomnia"], 3000);
    expect(text.length).toBeLessThan(3600);
    expect(text).toContain("Caffeine intake moderates");
  });
});

describe("hybrid retrieval helpers", () => {
  it("turns a question into safe OR-able keyword terms", () => {
    expect(keywordTerms("What was the sample size & how were they recruited?")).toEqual([
      "sample",
      "size",
      "recruited",
    ]);
    expect(keywordTerms("'; DROP TABLE documents; --")).toEqual(["drop", "table", "documents"]);
  });

  it("spots bibliography chunks", () => {
    const refs =
      "[http://dx.doi.org/10.1016/j.jiph.2017.04.005] [PMID: 28579268]\nBadahdah AM. Stigma.\n[http://dx.doi.org/10.1/x] [PMID: 1]";
    expect(looksLikeReferenceList(refs)).toBe(true);
    expect(looksLikeReferenceList("A total of 691 questionnaires were analyzed.")).toBe(false);
  });
});

describe("fallbackPlan", () => {
  it("treats 'does this support our claim' as a claim check that needs the manuscript", () => {
    const plan = fallbackPlan("will this support our claim in the paper?");
    expect(plan.intent).toBe("claim_check");
    expect(plan.usesManuscript).toBe(true);
  });

  it("adds the selected passage as a query", () => {
    const plan = fallbackPlan("explain this", "the sample was 42 adults");
    expect(plan.queries).toContain("the sample was 42 adults");
  });
});
