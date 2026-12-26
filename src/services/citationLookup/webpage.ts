/**
 * Webpage metadata extraction (Highwire/Dublin Core/OpenGraph/JSON-LD/<title>).
 */
import * as cheerio from "cheerio";
import { cleanText, parseName, toCslDate, todayCslDate } from "./names";
import { parsePublicUrl, safeGet } from "./safeFetch";
import { LookupError, type CslItemData, type CslName } from "./types";

export interface WebpageResult {
  item: CslItemData;
  /** DOI advertised by the page (scholarly publisher pages) so the caller can upgrade the record. */
  doi?: string;
  warnings: string[];
}

type CheerioRoot = ReturnType<typeof cheerio.load>;

function metaValues($: CheerioRoot, names: string[]): string[] {
  const values: string[] = [];
  for (const name of names) {
    const wanted = name.toLowerCase();
    $("meta").each((_, el) => {
      const key = ($(el).attr("name") ?? $(el).attr("property") ?? $(el).attr("itemprop") ?? "").toLowerCase();
      const content = cleanText($(el).attr("content"));
      if (key === wanted && content) values.push(content);
    });
  }
  return values;
}

const firstMeta = ($: CheerioRoot, names: string[]) => metaValues($, names)[0];

interface JsonLdNode {
  "@type"?: string | string[];
  headline?: string;
  name?: string;
  author?: unknown;
  datePublished?: string;
  publisher?: unknown;
  "@graph"?: JsonLdNode[];
}

function readJsonLd($: CheerioRoot): JsonLdNode[] {
  const nodes: JsonLdNode[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const parsed = JSON.parse($(el).contents().text()) as JsonLdNode | JsonLdNode[];
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const node of list) {
        if (node["@graph"]) nodes.push(...node["@graph"]);
        else nodes.push(node);
      }
    } catch {
      // ignore malformed JSON-LD
    }
  });
  return nodes;
}

function jsonLdTypes(node: JsonLdNode): string[] {
  const t = node["@type"];
  return Array.isArray(t) ? t : t ? [t] : [];
}

function namesFromJsonLd(raw: unknown): string[] {
  if (!raw) return [];
  if (typeof raw === "string") return [raw];
  if (Array.isArray(raw)) return raw.flatMap(namesFromJsonLd);
  if (typeof raw === "object") {
    const name = (raw as { name?: unknown }).name;
    return typeof name === "string" ? [name] : [];
  }
  return [];
}

function stripSiteSuffix(title: string, siteName?: string): string {
  if (!siteName) return title;
  const escaped = siteName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return title.replace(new RegExp(`\\s*[|\\-–—:·•]\\s*${escaped}\\s*$`, "i"), "").trim() || title;
}

function cleanAuthor(raw: string): string {
  return raw.replace(/^by\s+/i, "").replace(/\s*\|.*$/, "").trim();
}

function toNames(raws: string[], siteName?: string): CslName[] {
  const seen = new Set<string>();
  const names: CslName[] = [];
  for (const raw of raws) {
    const cleaned = cleanAuthor(raw);
    if (!cleaned || /^https?:\/\//i.test(cleaned)) continue;
    if (siteName && cleaned.toLowerCase() === siteName.toLowerCase()) {
      names.push({ literal: cleaned });
      continue;
    }
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const name = parseName(cleaned);
    if (name) names.push(name);
  }
  return names;
}

export async function lookupUrl(rawUrl: string): Promise<WebpageResult> {
  const requested = parsePublicUrl(rawUrl);
  const res = await safeGet(requested.toString(), { timeoutMs: 9000 });
  const warnings: string[] = [];

  if (res.status >= 400) {
    throw new LookupError(
      `That page returned an error (${res.status}). Check the URL, or add the source manually.`,
      422,
    );
  }

  const finalUrl = new URL(res.finalUrl);
  const hostname = finalUrl.hostname.replace(/^www\./, "");

  if (!/html|xml/i.test(res.contentType)) {
    warnings.push("This link is a file rather than a web page, so details were guessed from its address. Please review the title and authors.");
    const filename = decodeURIComponent(finalUrl.pathname.split("/").filter(Boolean).pop() ?? hostname)
      .replace(/\.[a-z0-9]+$/i, "")
      .replace(/[-_]+/g, " ");
    return {
      item: {
        id: `web_${Date.now()}`,
        type: "webpage",
        title: filename || hostname,
        "container-title": hostname,
        URL: finalUrl.toString(),
        accessed: todayCslDate(),
      },
      warnings,
    };
  }

  const $ = cheerio.load(res.body);
  const ld = readJsonLd($);
  const article = ld.find((n) =>
    jsonLdTypes(n).some((t) => /(Article|BlogPosting|NewsArticle|Report|WebPage)$/i.test(t)),
  );

  const siteName =
    firstMeta($, ["og:site_name", "application-name", "citation_publisher", "dc.publisher"]) ??
    cleanText(namesFromJsonLd(article?.publisher)[0]) ??
    hostname;

  const rawTitle =
    firstMeta($, ["citation_title", "dc.title", "og:title", "twitter:title"]) ??
    cleanText(article?.headline ?? article?.name) ??
    cleanText($("title").first().text()) ??
    cleanText($("h1").first().text());

  if (!rawTitle) {
    throw new LookupError(
      "We couldn't find a title on that page. Please add this source manually.",
      422,
    );
  }
  const title = stripSiteSuffix(rawTitle, siteName);

  const authorRaws = [
    ...metaValues($, ["citation_author"]),
    ...namesFromJsonLd(article?.author),
    ...metaValues($, ["author", "dc.creator", "article:author", "parsely-author", "sailthru.author"]),
  ];
  const authors = toNames(authorRaws, siteName);

  const dateRaw =
    firstMeta($, [
      "citation_publication_date",
      "citation_date",
      "article:published_time",
      "datepublished",
      "dc.date",
      "dc.date.issued",
      "date",
      "pubdate",
      "og:published_time",
    ]) ?? article?.datePublished;

  const jsonLdKinds = article ? jsonLdTypes(article) : [];
  let type = "webpage";
  if (jsonLdKinds.some((t) => /NewsArticle$/i.test(t))) type = "article-newspaper";
  else if (jsonLdKinds.some((t) => /BlogPosting$/i.test(t))) type = "post-weblog";

  const canonicalHref = $('link[rel="canonical"]').attr("href");
  let url = finalUrl.toString();
  if (canonicalHref) {
    try {
      const canonical = new URL(canonicalHref, finalUrl);
      if (canonical.hostname === finalUrl.hostname) url = canonical.toString();
    } catch {
      // keep final URL
    }
  }

  const doiRaw = firstMeta($, ["citation_doi", "dc.identifier", "prism.doi"]);
  const doiMatch = doiRaw?.match(/10\.\d{4,9}\/\S+/);

  const item: CslItemData = {
    id: `web_${Date.now()}`,
    type,
    title,
    author: authors.length ? authors : undefined,
    issued: toCslDate(dateRaw),
    "container-title": siteName,
    URL: url,
    accessed: todayCslDate(),
  };

  if (!authors.length) warnings.push("No author was found on this page. Add one if the page names its author.");
  if (!item.issued) warnings.push("No publication date was found. Citations will use \"n.d.\" unless you add one.");

  return {
    item: Object.fromEntries(Object.entries(item).filter(([, v]) => v !== undefined)) as unknown as CslItemData,
    doi: doiMatch?.[0],
    warnings,
  };
}

/** YouTube pages expose little metadata in HTML, so use the oEmbed endpoint. */
export function isYouTubeUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.replace(/^www\.|^m\./, "");
    return host === "youtube.com" || host === "youtu.be";
  } catch {
    return false;
  }
}

export async function lookupYouTube(rawUrl: string): Promise<WebpageResult> {
  const warnings: string[] = [];
  const oembed = await safeGet(
    `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(rawUrl)}`,
    { timeoutMs: 8000, headers: { Accept: "application/json" } },
  );
  if (oembed.status >= 400) {
    throw new LookupError("We couldn't find that YouTube video. Check the link and try again.", 422);
  }
  let data: { title?: string; author_name?: string };
  try {
    data = JSON.parse(oembed.body) as { title?: string; author_name?: string };
  } catch {
    throw new LookupError("We couldn't read that YouTube video's details.", 422);
  }

  // The upload date is only available in the watch page markup.
  let issued: CslItemData["issued"];
  try {
    const page = await safeGet(rawUrl, { timeoutMs: 8000 });
    const $ = cheerio.load(page.body);
    issued = toCslDate(
      $('meta[itemprop="datePublished"]').attr("content") ?? $('meta[itemprop="uploadDate"]').attr("content"),
    );
  } catch {
    // date is optional
  }
  if (!issued) warnings.push("The upload date couldn't be read. Add it manually if your style needs it.");

  const channel = cleanText(data.author_name);
  const item: CslItemData = {
    id: `yt_${Date.now()}`,
    type: "motion_picture",
    title: cleanText(data.title),
    author: channel ? [{ literal: channel }] : undefined,
    issued,
    publisher: "YouTube",
    medium: "Video",
    URL: rawUrl,
    accessed: todayCslDate(),
  };
  return {
    item: Object.fromEntries(Object.entries(item).filter(([, v]) => v !== undefined)) as unknown as CslItemData,
    warnings,
  };
}
