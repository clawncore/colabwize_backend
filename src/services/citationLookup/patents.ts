/**
 * Patent lookup via Google Patents public pages (no API key required).
 * Metadata comes from the Dublin Core / Highwire <meta> tags on each patent page.
 */
import * as cheerio from "cheerio";
import { cleanText, parseName, toCslDate } from "./names";
import { safeGet } from "./safeFetch";
import { LookupError, type CslItemData, type CslName } from "./types";

/** Short jurisdiction used by CSL styles ("U.S. Patent No. ..."). */
const JURISDICTIONS: Record<string, string> = {
  US: "U.S.",
  EP: "European",
  WO: "International (WIPO)",
  JP: "Japanese",
  CN: "Chinese",
  KR: "Korean",
  GB: "U.K.",
  DE: "German",
  FR: "French",
  CA: "Canadian",
  AU: "Australian",
  RU: "Russian",
  IN: "Indian",
  BR: "Brazilian",
};

const OFFICES: Record<string, string> = {
  US: "U.S. Patent and Trademark Office",
  EP: "European Patent Office",
  WO: "World Intellectual Property Organization",
  JP: "Japan Patent Office",
  CN: "China National Intellectual Property Administration",
  KR: "Korean Intellectual Property Office",
  GB: "UK Intellectual Property Office",
  DE: "German Patent and Trade Mark Office",
  FR: "French National Institute of Industrial Property",
  CA: "Canadian Intellectual Property Office",
  AU: "IP Australia",
  RU: "Federal Service for Intellectual Property (Rospatent)",
  IN: "Indian Patent Office",
  BR: "Brazilian National Institute of Industrial Property",
};

/**
 * Display number for a patent. US grants get thousands separators and drop the
 * country prefix and kind code ("US11894512B2" -> "11,894,512") because the
 * citation styles print the jurisdiction ("U.S. Patent No. ...") themselves.
 * Other offices keep their prefix/kind code ("EP 1234567 B1").
 */
export function formatPatentNumber(normalized: string): string {
  const match = normalized.match(/^([A-Z]{2})([A-Z]{0,2}\d+)([A-Z]\d?)?$/);
  if (!match) return normalized;
  const [, country, digits, kind] = match;
  if (country === "US") {
    const isApplication = /^\d{11}$/.test(digits);
    return isApplication ? digits : digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }
  return [country, digits, kind].filter(Boolean).join(" ");
}

/** Human-readable form for messages: "US 11,894,512 B2". */
function displayPatentNumber(normalized: string): string {
  const match = normalized.match(/^([A-Z]{2})([A-Z]{0,2}\d+)([A-Z]\d?)?$/);
  if (!match) return normalized;
  const [, country, digits, kind] = match;
  const body = country === "US" && !/^\d{11}$/.test(digits) ? digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",") : digits;
  return [country, body, kind].filter(Boolean).join(" ");
}

export async function lookupPatent(normalized: string): Promise<CslItemData> {
  const country = normalized.slice(0, 2);
  const res = await safeGet(`https://patents.google.com/patent/${encodeURIComponent(normalized)}/en`, {
    timeoutMs: 10000,
  });
  if (res.status === 404) {
    throw new LookupError(
      `We couldn't find patent ${displayPatentNumber(normalized)}. Check the number (include the kind code, e.g. B2) and try again.`,
    );
  }
  if (res.status >= 400) {
    throw new LookupError("The patent database didn't respond. Please try again.", 502);
  }

  const $ = cheerio.load(res.body);
  const title = cleanText($('meta[name="DC.title"]').attr("content"));
  if (!title) {
    throw new LookupError(`We couldn't read details for patent ${displayPatentNumber(normalized)}.`);
  }

  const inventors: CslName[] = [];
  let assignee: string | undefined;
  $('meta[name="DC.contributor"]').each((_, el) => {
    const scheme = $(el).attr("scheme");
    const value = cleanText($(el).attr("content"));
    if (!value) return;
    if (scheme === "inventor") {
      const name = parseName(value);
      if (name) inventors.push(name);
    } else if (scheme === "assignee" && !assignee) {
      assignee = value;
    }
  });

  let issued: string | undefined;
  let filed: string | undefined;
  $('meta[name="DC.date"]').each((_, el) => {
    const scheme = $(el).attr("scheme");
    const value = $(el).attr("content");
    if (scheme === "issue") issued = value;
    if (scheme === "dateSubmitted") filed = value;
  });

  const item: CslItemData = {
    id: `patent_${normalized}`,
    type: "patent",
    title,
    author: inventors.length ? inventors : assignee ? [{ literal: assignee }] : undefined,
    issued: toCslDate(issued),
    submitted: toCslDate(filed),
    number: formatPatentNumber(normalized),
    authority: JURISDICTIONS[country] ?? country,
    publisher: OFFICES[country] ?? country,
    URL: `https://patents.google.com/patent/${normalized}/en`,
    "x-country": country,
    "x-kind": normalized.match(/([A-Z]\d?)$/)?.[1],
  };
  return Object.fromEntries(Object.entries(item).filter(([, v]) => v !== undefined)) as unknown as CslItemData;
}
