import express, { Request, Response } from "express";
import fs from "fs";
import path from "path";

const router = express.Router();

interface CatalogJournal {
  id: string;
  title: string;
  publisher: string;
  subjects: string[];
  issn: string;
  homepage: string;
  openAccess: boolean;
  worksCount: number;
}

const cache = new Map<string, { at: number; journals: CatalogJournal[] }>();

function loadCatalog(): CatalogJournal[] {
  const candidates = [
    path.resolve(__dirname, "../../../data/journals.json"),
    path.resolve(process.cwd(), "data/journals.json"),
    path.resolve(process.cwd(), "backend/data/journals.json"),
    path.resolve(process.cwd(), "src/data/journals.json"),
    path.resolve(__dirname, "../../../../src/data/journals.json"),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  }
  return [];
}

const catalog = loadCatalog();

function localMatches(query: string, subjects: string[]): CatalogJournal[] {
  const terms = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((term) => term.length >= 3);
  const wanted = new Set(subjects);
  if (terms.length === 0 && wanted.size === 0) {
    return [...catalog].sort((a, b) => (b.worksCount || 0) - (a.worksCount || 0)).slice(0, 40);
  }
  return catalog
    .map((journal) => {
      const title = journal.title.toLowerCase();
      let score = 0;
      for (const subject of journal.subjects || []) {
        if (wanted.has(subject)) score += 5;
      }
      for (const term of terms) {
        if (title.includes(term)) score += 3;
        else if ((journal.publisher || "").toLowerCase().includes(term)) score += 1;
      }
      if (journal.issn && query.replace(/-/g, "") === journal.issn.replace(/-/g, "")) score += 8;
      return { journal, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || (b.journal.worksCount || 0) - (a.journal.worksCount || 0))
    .slice(0, 40)
    .map((item) => item.journal);
}

async function openAlexMatches(query: string, outlet: string): Promise<CatalogJournal[]> {
  const sourceType = outlet === "conference" ? "conference" : "journal";
  const key = `${sourceType}:${query.toLowerCase()}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.journals;
  const url = new URL("https://api.openalex.org/sources");
  url.searchParams.set("search", query);
  url.searchParams.set("filter", `type:${sourceType}`);
  url.searchParams.set("per_page", "20");
  url.searchParams.set("sort", "cited_by_count:desc");
  url.searchParams.set("select", "id,display_name,host_organization_name,issn_l,homepage_url,is_oa,works_count");
  const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) return [];
  const body = (await response.json()) as { results?: Array<Record<string, unknown>> };
  const journals = (body.results || [])
    .filter((source) => typeof source.display_name === "string")
    .map((source) => ({
      id: String(source.id || source.display_name).replace("https://openalex.org/", ""),
      title: String(source.display_name),
      publisher: String(source.host_organization_name || ""),
      subjects: [],
      issn: String(source.issn_l || ""),
      homepage: String(source.homepage_url || ""),
      openAccess: Boolean(source.is_oa),
      worksCount: Number(source.works_count) || 0,
    }));
  cache.set(key, { at: Date.now(), journals });
  return journals;
}

/**
 * GET /api/journals?q=&subjects=Artificial intelligence|Biology
 * Public so PubRooter can read the same catalog ColabWize shows.
 */
router.get("/", async (req: Request, res: Response) => {
  const query = String(req.query.q || "").slice(0, 180);
  const outlet = String(req.query.outlet || "journal");
  const subjects = String(req.query.subjects || "")
    .split("|")
    .map((subject) => subject.trim())
    .filter(Boolean)
    .slice(0, 8);

  const local = localMatches(query, subjects);
  let remote: CatalogJournal[] = [];
  const remoteQuery = [query, ...subjects].filter(Boolean).join(" ").slice(0, 180);
  if (remoteQuery) {
    try {
      remote = await openAlexMatches(remoteQuery, outlet);
    } catch {
      remote = [];
    }
  }

  const seen = new Set(local.map((journal) => journal.title.toLowerCase()));
  const journals = [
    ...local,
    ...remote.filter((journal) => {
      const key = journal.title.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  ].slice(0, 60);

  res.json({
    success: true,
    data: {
      journals,
      total: journals.length,
      catalogSize: catalog.length,
    },
  });
});

export default router;
