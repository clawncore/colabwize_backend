import { extractStructure, locateQuote, plainText, type JsonNode } from "./anchors";

describe("review anchors", () => {
  it("keeps a quote that still matches after an earlier deletion", () => {
    const original = "alpha beta gamma";
    const beta = locateQuote(original, 6, 10, "beta");
    expect(beta).toEqual({ start: 6, end: 10 });
    const after = original.slice(0, beta!.start) + original.slice(beta!.end);
    expect(after).toBe("alpha  gamma");
    expect(locateQuote(after, 11, 16, "gamma")).toEqual({ start: 7, end: 12 });
  });

  it("reports a conflict when the quoted passage is gone", () => {
    expect(locateQuote("alpha gamma", 6, 10, "beta")).toBeNull();
  });

  it("reads citation atoms as their visible label", () => {
    const block: JsonNode = {
      type: "paragraph",
      content: [
        { type: "text", text: "See " },
        { type: "citation", attrs: { text: "[1]" } },
        { type: "text", text: "." },
      ],
    };
    expect(plainText(block)).toBe("See [1].");
  });

  it("records IMRaD headings and a two-column layout", () => {
    const doc: JsonNode = {
      type: "doc",
      content: [
        { type: "heading", content: [{ type: "text", text: "Introduction" }] },
        { type: "columnLayout", content: [{ type: "heading", content: [{ type: "text", text: "Methods" }] }] },
      ],
    };
    expect(extractStructure(doc, 1)).toEqual({
      columns: 2,
      layout: "nodes",
      sections: [
        { title: "Introduction", role: "introduction" },
        { title: "Methods", role: "methods" },
      ],
    });
  });
});
