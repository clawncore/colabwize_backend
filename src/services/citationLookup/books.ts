/**
 * Book lookups: Open Library (primary) with Google Books as fallback.
 */
import axios from "axios";
import { cleanText, parseNames, toCslDate } from "./names";
import { LookupError, type CslItemData } from "./types";

const TIMEOUT_MS = 8000;
const UA = "ColabWizeCitationTool/1.0 (https://app.colabwize.com; support@colabwize.com)";

interface OpenLibraryName {
  name?: string;
}

interface OpenLibraryBook {
  title?: string;
  subtitle?: string;
  authors?: OpenLibraryName[];
  publishers?: OpenLibraryName[];
  publish_places?: OpenLibraryName[];
  publish_date?: string;
}

interface OpenLibrarySearchDoc {
  title?: string;
  subtitle?: string;
  author_name?: string[];
  publisher?: string[];
  first_publish_year?: number;
  publish_year?: number[];
  isbn?: string[];
  publish_place?: string[];
}

interface GoogleVolume {
  volumeInfo?: {
    title?: string;
    subtitle?: string;
    authors?: string[];
    publisher?: string;
    publishedDate?: string;
  };
}

function withSubtitle(title?: string, subtitle?: string): string | undefined {
  const t = cleanText(title);
  const s = cleanText(subtitle);
  if (!t) return undefined;
  if (!s) return t;
  return /[:?!.]$/.test(t) ? `${t} ${s}` : `${t}: ${s}`;
}

function compact(item: CslItemData): CslItemData {
  return Object.fromEntries(Object.entries(item).filter(([, v]) => v !== undefined)) as unknown as CslItemData;
}

async function fromOpenLibrary(isbn: string): Promise<CslItemData | null> {
  const res = await axios.get<Record<string, OpenLibraryBook>>("https://openlibrary.org/api/books", {
    params: { bibkeys: `ISBN:${isbn}`, format: "json", jscmd: "data" },
    headers: { "User-Agent": UA },
    timeout: TIMEOUT_MS,
  });
  const book = res.data?.[`ISBN:${isbn}`];
  if (!book?.title) return null;
  return compact({
    id: `isbn_${isbn}`,
    type: "book",
    title: withSubtitle(book.title, book.subtitle),
    author: book.authors?.length
      ? parseNames(book.authors.map((a) => a.name ?? "").filter(Boolean))
      : undefined,
    issued: toCslDate(book.publish_date),
    publisher: cleanText(book.publishers?.[0]?.name),
    "publisher-place": cleanText(book.publish_places?.[0]?.name),
    ISBN: isbn,
  });
}

async function fromGoogleBooks(isbn: string): Promise<CslItemData | null> {
  const res = await axios.get<{ items?: GoogleVolume[] }>("https://www.googleapis.com/books/v1/volumes", {
    params: { q: `isbn:${isbn}`, maxResults: 1 },
    timeout: TIMEOUT_MS,
  });
  const info = res.data?.items?.[0]?.volumeInfo;
  if (!info?.title) return null;
  return compact({
    id: `isbn_${isbn}`,
    type: "book",
    title: withSubtitle(info.title, info.subtitle),
    author: info.authors?.length ? parseNames(info.authors) : undefined,
    issued: toCslDate(info.publishedDate),
    publisher: cleanText(info.publisher),
    ISBN: isbn,
  });
}

export async function lookupIsbn(isbn: string): Promise<{ item: CslItemData; source: string }> {
  const attempts: Array<{ source: string; run: () => Promise<CslItemData | null> }> = [
    { source: "Open Library", run: () => fromOpenLibrary(isbn) },
    { source: "Google Books", run: () => fromGoogleBooks(isbn) },
  ];
  let reachedAny = false;
  for (const attempt of attempts) {
    try {
      const item = await attempt.run();
      reachedAny = true;
      if (item) return { item, source: attempt.source };
    } catch {
      // try the next provider
    }
  }
  if (reachedAny) throw new LookupError(`No book found for ISBN ${isbn}.`);
  throw new LookupError("The book database didn't respond. Please try again.", 502);
}

export async function searchBooks(text: string, rows = 5): Promise<CslItemData[]> {
  try {
    const res = await axios.get<{ docs?: OpenLibrarySearchDoc[] }>("https://openlibrary.org/search.json", {
      params: {
        q: text,
        limit: rows,
        fields: "title,subtitle,author_name,publisher,first_publish_year,isbn,publish_place",
      },
      headers: { "User-Agent": UA },
      timeout: TIMEOUT_MS,
    });
    return (res.data?.docs ?? [])
      .filter((doc) => doc.title)
      .map((doc, i) =>
        compact({
          id: `ol_${i}_${doc.isbn?.[0] ?? i}`,
          type: "book",
          title: withSubtitle(doc.title, doc.subtitle),
          author: doc.author_name?.length ? parseNames(doc.author_name.slice(0, 10)) : undefined,
          issued: doc.first_publish_year ? { "date-parts": [[doc.first_publish_year]] } : undefined,
          publisher: cleanText(doc.publisher?.[0]),
          "publisher-place": cleanText(doc.publish_place?.[0]),
          ISBN: doc.isbn?.[0],
        }),
      );
  } catch {
    throw new LookupError("The book search service didn't respond. Please try again.", 502);
  }
}
