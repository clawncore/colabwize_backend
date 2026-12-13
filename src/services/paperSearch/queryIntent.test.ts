import { arxivQuery, parseQueryIntent, pubmedTerm } from "./queryIntent";

describe("parseQueryIntent", () => {
  it("recognizes a bare DOI and a doi.org URL", () => {
    expect(parseQueryIntent("10.1038/nature12373").kind).toBe("doi");
    expect(parseQueryIntent("https://doi.org/10.1145/3292500.3330701").kind).toBe("doi");
    const parsed = parseQueryIntent("doi:10.1038/nature12373.");
    expect(parsed).toMatchObject({ kind: "doi", doi: "10.1038/nature12373" });
  });

  it("does not treat a DOI buried in a sentence as an exact lookup", () => {
    const parsed = parseQueryIntent("see 10.1038/nature12373 for the method");
    expect(parsed.kind).toBe("keywords");
  });

  it("uses the DOI when a Google Scholar citation includes one", () => {
    const parsed = parseQueryIntent(
      "Attention is all you need. Vaswani 2017 https://doi.org/10.48550/arXiv.1706.03762",
    );
    expect(parsed).toMatchObject({ kind: "doi", doi: "10.48550/arxiv.1706.03762" });
    expect(parseQueryIntent("Attention is all you need 10.48550/arXiv.1706.03762").kind).toBe("doi");
  });

  it("reads author and year", () => {
    expect(parseQueryIntent("Vaswani 2017")).toEqual({
      kind: "author_year",
      author: "Vaswani",
      year: 2017,
      raw: "Vaswani 2017",
    });
    expect(parseQueryIntent("Vaswani et al., 2017").kind).toBe("author_year");
  });

  it("keeps topic phrases that happen to end in a year as keywords", () => {
    expect(parseQueryIntent("deep learning 2017").kind).toBe("keywords");
  });

  it("treats quoted text and long titles as titles", () => {
    expect(parseQueryIntent('"Attention is all you need"')).toMatchObject({
      kind: "title",
      title: "Attention is all you need",
    });
    expect(parseQueryIntent("Language models are few shot learners at scale").kind).toBe("title");
  });

  it("leaves short keyword bags as keywords", () => {
    expect(parseQueryIntent("transformer attention").kind).toBe("keywords");
  });
});

describe("provider query syntax", () => {
  it("sends arXiv keywords as separate terms instead of one quoted phrase", () => {
    const intent = parseQueryIntent("transformer attention efficiency");
    const query = arxivQuery(intent);
    expect(query).toContain("all:transformer AND all:attention AND all:efficiency");
    expect(query).not.toContain('ti:"transformer attention efficiency"');
  });

  it("quotes arXiv titles and constrains author-year", () => {
    const title = parseQueryIntent("Language models are few shot learners at scale");
    expect(arxivQuery(title)).toContain('ti:"Language models are few shot learners at scale"');
    const author = parseQueryIntent("Vaswani 2017");
    expect(arxivQuery(author, 2017, 2017)).toContain('au:"Vaswani"');
    expect(arxivQuery(author, 2017, 2017)).toContain("submittedDate:[201701010000 TO 201712312359]");
  });

  it("uses PubMed field tags", () => {
    const title = parseQueryIntent('"CRISPR gene editing outcomes in humans"');
    expect(pubmedTerm(title)).toContain("[Title]");
    expect(pubmedTerm(parseQueryIntent("cancer immunotherapy"), 2020, 2024)).toContain("2020:2024[pdat]");
  });
});
