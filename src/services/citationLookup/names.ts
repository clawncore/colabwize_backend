/**
 * Helpers for turning display names into CSL name objects.
 */
import type { CslName } from "./types";

const ORG_HINTS =
  /\b(inc|llc|ltd|corp|corporation|company|co|gmbh|university|universit[a-z]*|college|institute|association|organi[sz]ation|society|committee|council|department|ministry|agency|bureau|foundation|laboratory|laboratories|labs?|group|team|center|centre|press|news|times|network|office|authority|commission|board|world|national|international|united)\b/i;

const SUFFIXES = new Set(["jr", "jr.", "sr", "sr.", "ii", "iii", "iv", "v", "phd", "md"]);
const PARTICLES = new Set(["van", "von", "de", "del", "della", "der", "den", "di", "da", "du", "la", "le", "ten", "ter", "bin", "ibn", "al", "el"]);

/** "Bruno A. VALDES" -> "Bruno A. Valdes". Roman-numeral suffixes are kept. */
function fixShoutingCase(text: string): string {
  return text.replace(/\b[A-Z]{3,}\b/g, (w) => (/^[IVX]+$/.test(w) ? w : w[0] + w.slice(1).toLowerCase()));
}

/** Parse "Given Family" or "Family, Given" into a CSL name. */
export function parseName(raw: string): CslName | null {
  const name = fixShoutingCase(raw.replace(/\s+/g, " ").trim());
  if (!name) return null;

  if (name.includes(",")) {
    const [family, ...rest] = name.split(",");
    const given = rest.join(",").trim();
    if (family.trim() && given) return { family: family.trim(), given };
    if (family.trim()) return { literal: family.trim() };
  }

  const tokens = name.split(" ");
  if (tokens.length === 1) return { literal: name };
  if (ORG_HINTS.test(name) && tokens.length > 2) return { literal: name };

  let end = tokens.length;
  let suffix = "";
  if (SUFFIXES.has(tokens[end - 1].toLowerCase().replace(/,$/, ""))) {
    suffix = tokens[end - 1];
    end -= 1;
  }
  let familyStart = end - 1;
  while (familyStart > 1 && PARTICLES.has(tokens[familyStart - 1].toLowerCase())) {
    familyStart -= 1;
  }
  const given = tokens.slice(0, familyStart).join(" ");
  const family = tokens.slice(familyStart, end).join(" ");
  if (!given || !family) return { literal: name };
  return suffix ? { family, given, suffix } : { family, given };
}

export function parseNames(raws: string[]): CslName[] {
  const seen = new Set<string>();
  const names: CslName[] = [];
  for (const raw of raws) {
    const name = parseName(raw);
    if (!name) continue;
    const key = `${name.family ?? ""}|${name.given ?? ""}|${name.literal ?? ""}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return names;
}

/** Parse many date formats into CSL date-parts. */
export function parseDateParts(raw: string | undefined | null): number[] | undefined {
  if (!raw) return undefined;
  const text = String(raw).trim();
  if (!text) return undefined;

  const iso = text.match(/^(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?/);
  if (iso && /^\d{4}(-|$|T|\s)/.test(text)) {
    const parts = [Number(iso[1])];
    if (iso[2] && Number(iso[2]) >= 1 && Number(iso[2]) <= 12) parts.push(Number(iso[2]));
    if (parts.length === 2 && iso[3] && Number(iso[3]) >= 1 && Number(iso[3]) <= 31) {
      parts.push(Number(iso[3]));
    }
    return parts;
  }

  const slash = text.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})/);
  if (slash) return [Number(slash[1]), Number(slash[2]), Number(slash[3])];

  const ts = Date.parse(text);
  if (!Number.isNaN(ts)) {
    const d = new Date(ts);
    const yearOnly = /^\d{4}$/.test(text);
    if (yearOnly) return [d.getFullYear()];
    const hasDay = /\d{1,2}(st|nd|rd|th)?[,\s]/.test(text) || /\s\d{1,2}$/.test(text);
    return hasDay
      ? [d.getFullYear(), d.getMonth() + 1, d.getDate()]
      : [d.getFullYear(), d.getMonth() + 1];
  }

  const year = text.match(/\b(1[5-9]\d{2}|20\d{2})\b/);
  return year ? [Number(year[1])] : undefined;
}

export function toCslDate(raw: string | undefined | null) {
  const parts = parseDateParts(raw);
  return parts ? { "date-parts": [parts] } : undefined;
}

export function todayCslDate() {
  const d = new Date();
  return { "date-parts": [[d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()]] };
}

/** Strip HTML tags/entities that Crossref and some sites leave in titles. */
export function cleanText(input: string | undefined | null): string | undefined {
  if (!input) return undefined;
  const text = input
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text || undefined;
}
