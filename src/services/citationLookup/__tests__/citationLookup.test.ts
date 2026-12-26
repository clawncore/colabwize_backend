import { detectQuery, isValidIsbn, normalizePatentNumber } from "../detect";
import { parseDateParts, parseName, parseNames } from "../names";
import { formatPatentNumber } from "../patents";
import { isBlockedAddress, parsePublicUrl } from "../safeFetch";
import { normalizeWork } from "../crossref";

describe("detectQuery", () => {
  it("detects DOIs in bare, prefixed and URL form", () => {
    expect(detectQuery("10.1038/s41586-019-1666-5")).toEqual({ kind: "doi", value: "10.1038/s41586-019-1666-5" });
    expect(detectQuery("doi:10.1038/s41586-019-1666-5.")).toEqual({ kind: "doi", value: "10.1038/s41586-019-1666-5" });
    expect(detectQuery("https://doi.org/10.1038/s41586-019-1666-5").kind).toBe("doi");
  });

  it("maps arXiv identifiers to their DataCite DOI", () => {
    expect(detectQuery("arXiv:1706.03762v5")).toEqual({ kind: "doi", value: "10.48550/arXiv.1706.03762" });
    expect(detectQuery("https://arxiv.org/abs/1706.03762")).toEqual({ kind: "doi", value: "10.48550/arXiv.1706.03762" });
  });

  it("validates ISBN checksums", () => {
    expect(isValidIsbn("9780306406157")).toBe(true);
    expect(isValidIsbn("0306406152")).toBe(true);
    expect(isValidIsbn("9780306406158")).toBe(false);
    expect(detectQuery("ISBN 978-0-306-40615-7")).toEqual({ kind: "isbn", value: "9780306406157" });
  });

  it("normalises patent numbers", () => {
    expect(normalizePatentNumber("US 11,894,512 B2")).toBe("US11894512B2");
    expect(normalizePatentNumber("WO2023/012345 A1")).toBe("WO2023012345A1");
    expect(normalizePatentNumber("US 2024")).toBeNull();
    expect(detectQuery("US11894512B2").kind).toBe("patent");
    expect(detectQuery("https://patents.google.com/patent/US11894512B2/en")).toEqual({ kind: "patent", value: "US11894512B2" });
  });

  it("detects URLs, bare domains and free text", () => {
    expect(detectQuery("https://www.nature.com/articles/xyz").kind).toBe("url");
    expect(detectQuery("www.bbc.com/news/world").value).toBe("https://www.bbc.com/news/world");
    expect(detectQuery("attention is all you need").kind).toBe("text");
  });
});

describe("parseName", () => {
  it("splits Given Family and Family, Given", () => {
    expect(parseName("Jane Q. Smith")).toEqual({ given: "Jane Q.", family: "Smith" });
    expect(parseName("Smith, Jane")).toEqual({ given: "Jane", family: "Smith" });
  });
  it("keeps particles and suffixes with the family name", () => {
    expect(parseName("Ludwig van Beethoven")).toEqual({ given: "Ludwig", family: "van Beethoven" });
    expect(parseName("Martin Luther King Jr.")).toEqual({ given: "Martin Luther", family: "King", suffix: "Jr." });
  });
  it("fixes ALL-CAPS names and removes duplicates", () => {
    expect(parseName("VALDES, Bruno A.")).toEqual({ family: "Valdes", given: "Bruno A." });
    expect(parseNames(["George C. Clark", "George C. Clark Jr.", "J. Bibb Cain"])).toHaveLength(2);
  });
  it("treats organisations as literal names", () => {
    expect(parseName("World Health Organization")).toEqual({ literal: "World Health Organization" });
  });
});

describe("parseDateParts", () => {
  it("handles ISO, year-only and textual dates", () => {
    expect(parseDateParts("2024-02-06")).toEqual([2024, 2, 6]);
    expect(parseDateParts("2019")).toEqual([2019]);
    expect(parseDateParts("2024-02")).toEqual([2024, 2]);
    expect(parseDateParts("March 2005")).toEqual([2005, 3]);
    expect(parseDateParts("garbage")).toBeUndefined();
  });
});

describe("formatPatentNumber", () => {
  it("formats US grants for CSL and keeps other offices prefixed", () => {
    expect(formatPatentNumber("US11894512B2")).toBe("11,894,512");
    expect(formatPatentNumber("WO2023012345A1")).toBe("WO 2023012345 A1");
    expect(formatPatentNumber("EP1234567B1")).toBe("EP 1234567 B1");
  });
});

describe("SSRF guard", () => {
  it("blocks private, loopback and link-local addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.0.5", "172.20.1.1", "169.254.169.254", "::1", "fd00::1", "::ffff:127.0.0.1"]) {
      expect(isBlockedAddress(ip)).toBe(true);
    }
    expect(isBlockedAddress("8.8.8.8")).toBe(false);
    expect(isBlockedAddress("2606:4700:4700::1111")).toBe(false);
  });

  it("rejects unsafe URLs before any request is made", () => {
    expect(() => parsePublicUrl("ftp://example.com/file")).toThrow();
    expect(() => parsePublicUrl("http://127.0.0.1/admin")).toThrow();
    expect(() => parsePublicUrl("http://localhost:3000")).toThrow();
    expect(() => parsePublicUrl("https://user:pass@example.com")).toThrow();
    expect(() => parsePublicUrl("https://example.com:22/")).toThrow();
    expect(parsePublicUrl("https://example.com/a?b=1").hostname).toBe("example.com");
  });
});

describe("normalizeWork", () => {
  it("cleans titles and maps Crossref types to CSL types", () => {
    const item = normalizeWork(
      {
        type: "journal-article",
        title: ["Deep <i>learning</i> &amp; vision"],
        author: [{ given: "Ann", family: "Lee" }, { name: "The Consortium" }],
        issued: { "date-parts": [[2021, 5]] },
        "container-title": ["Nature"],
        DOI: "10.1/x",
      },
      "id1",
    );
    expect(item.type).toBe("article-journal");
    expect(item.title).toBe("Deep learning & vision");
    expect(item.author).toEqual([{ family: "Lee", given: "Ann" }, { literal: "The Consortium" }]);
    expect(item.issued).toEqual({ "date-parts": [[2021, 5]] });
    expect(item["container-title"]).toBe("Nature");
    expect(item.URL).toBe("https://doi.org/10.1/x");
  });
});
