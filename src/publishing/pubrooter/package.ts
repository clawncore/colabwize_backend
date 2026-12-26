/**
 * Pubrooter package: one zip, separate XML for the manuscript, citations,
 * images, and tables. The manuscript points at the others by id. It does not
 * embed their bytes.
 */
import JSZip from "jszip";
import { renderFrontMatter } from "../serializers/frontMatter";
import type {
  BlockNode,
  CanonicalDocument,
  CitationRun,
  Figure,
  InlineNode,
  Table,
} from "../cdm";

export interface PubrooterImage {
  id: string;
  filename?: string;
  src?: string;
  alt?: string;
  caption: string;
}

export interface PubrooterTable {
  id: string;
  caption: string;
  rows: string[][];
}

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function textOf(nodes: InlineNode[] | BlockNode[] | undefined): string {
  if (!nodes) return "";
  return nodes
    .map((node) => {
      if (node.type === "text") return node.text;
      if ("content" in node && Array.isArray(node.content)) return textOf(node.content as InlineNode[]);
      if ("items" in node && Array.isArray(node.items)) {
        return node.items.map((item) => textOf(item.content)).join(" ");
      }
      return "";
    })
    .join("");
}

function inlineXml(nodes: InlineNode[]): string {
  return nodes
    .map((node) => {
      if (node.type === "text") return esc(node.text);
      if (node.type === "citation") {
        const label = node.text || node.citationId;
        return `<xref ref-type="citation" rid="${esc(node.citationId)}" href="citations.xml#${esc(node.citationId)}">${esc(label)}</xref>`;
      }
      if (node.type === "hardBreak") return "<break/>";
      if (node.type === "math") return `<math>${esc(node.latex)}</math>`;
      return "";
    })
    .join("");
}

function imageExt(mime: string): string {
  if (mime.includes("jpeg") || mime.includes("jpg")) return "jpg";
  if (mime.includes("gif")) return "gif";
  if (mime.includes("webp")) return "webp";
  if (mime.includes("svg")) return "svg";
  return "png";
}

function takeDataImage(src: string): { mime: string; bytes: Buffer } | null {
  const match = src.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([a-zA-Z0-9+/=\s]+)$/);
  if (!match) return null;
  return { mime: match[1], bytes: Buffer.from(match[2].replace(/\s/g, ""), "base64") };
}

export function buildPubrooterParts(doc: CanonicalDocument): {
  images: PubrooterImage[];
  tables: PubrooterTable[];
  files: { path: string; bytes: Buffer }[];
  manuscriptBody: string;
} {
  const images: PubrooterImage[] = [];
  const tables: PubrooterTable[] = [];
  const files: { path: string; bytes: Buffer }[] = [];
  let figureN = 0;
  let tableN = 0;

  const blocks = (list: BlockNode[]): string =>
    list
      .map((block) => {
        if (block.type === "figure") {
          figureN += 1;
          const id = block.id || `fig-${figureN}`;
          const record: PubrooterImage = {
            id,
            caption: textOf(block.caption).trim() || block.title || block.alt || "",
            alt: block.alt,
          };
          if (block.src) {
            const embedded = takeDataImage(block.src);
            if (embedded) {
              const filename = `images/${id}.${imageExt(embedded.mime)}`;
              record.filename = filename;
              files.push({ path: filename, bytes: embedded.bytes });
            } else {
              record.src = block.src;
            }
          }
          images.push(record);
          return `<xref ref-type="figure" rid="${esc(id)}" href="images.xml#${esc(id)}"/>`;
        }
        if (block.type === "table") {
          tableN += 1;
          const id = block.id || `tbl-${tableN}`;
          tables.push({
            id,
            caption: "",
            rows: block.rows.map((row) =>
              row.cells.map((cell) => textOf(cell.content).trim()),
            ),
          });
          return `<xref ref-type="table" rid="${esc(id)}" href="tables.xml#${esc(id)}"/>`;
        }
        if (block.type === "heading") {
          return `<heading level="${block.level}">${inlineXml(block.content)}</heading>`;
        }
        if (block.type === "paragraph") {
          return `<p>${inlineXml(block.content)}</p>`;
        }
        if (block.type === "blockquote") return `<quote>${blocks(block.content)}</quote>`;
        if (block.type === "bulletList" || block.type === "orderedList") {
          const items = block.items.map((item) => `<item>${blocks(item.content)}</item>`).join("");
          return `<list type="${block.type === "orderedList" ? "ordered" : "bullet"}">${items}</list>`;
        }
        if (block.type === "codeBlock") return `<code>${esc(block.text)}</code>`;
        if (block.type === "equation") return `<math id="${esc(block.id || "")}">${esc(block.latex)}</math>`;
        if (block.type === "horizontalRule") return "<rule/>";
        if (block.type === "pageBreak") return "<page-break/>";
        if (block.type === "appendix") {
          return `<appendix title="${esc(block.title || "")}">${blocks(block.content)}</appendix>`;
        }
        return "";
      })
      .join("\n");

  return { images, tables, files, manuscriptBody: blocks(doc.body) };
}

function citationXml(doc: CanonicalDocument): string {
  const cites: CitationRun[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    const record = node as { type?: string };
    if (record.type === "citation") cites.push(record as CitationRun);
    Object.values(record).forEach(walk);
  };
  walk(doc.body);
  const seen = new Set<string>();
  const byId = new Map(doc.references.map((ref) => [ref.id, ref]));
  const items = cites
    .filter((cite) => {
      if (!cite.citationId || seen.has(cite.citationId)) return false;
      seen.add(cite.citationId);
      return true;
    })
    .map((cite) => {
      const ref = byId.get(cite.citationId);
      const csl = ref?.cslJson;
      return `<citation id="${esc(cite.citationId)}">
  <label>${esc(cite.text || cite.citationId)}</label>
  <formatted>${esc(ref?.raw || ref?.refText || "")}</formatted>
  ${ref?.doi ? `<doi>${esc(ref.doi)}</doi>` : ""}
  ${ref?.url ? `<url>${esc(ref.url)}</url>` : ""}
  ${csl ? `<csl>${esc(JSON.stringify(csl))}</csl>` : ""}
</citation>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<citations>\n${items}\n</citations>\n`;
}

function readingHtml(
  doc: CanonicalDocument,
  title: string,
  parts: { images: PubrooterImage[]; tables: PubrooterTable[] },
): string {
  let figureN = 0;
  let tableN = 0;
  const seen = new Set<string>();

  const inline = (nodes: InlineNode[]): string =>
    nodes
      .map((node) => {
        if (node.type === "text") return esc(node.text);
        if (node.type === "hardBreak") return "<br/>";
        if (node.type === "math") return `<span class="math">${esc(node.latex)}</span>`;
        if (node.type === "citation") {
          const id = node.citationId;
          const label = node.text || id;
          const anchor = seen.has(id) ? "" : ` id="cite-${esc(id)}"`;
          seen.add(id);
          return `<a${anchor} class="citation" href="#ref-${esc(id)}">${esc(label)}</a>`;
        }
        return "";
      })
      .join("");

  const blocks = (list: BlockNode[]): string =>
    list
      .map((block) => {
        if (block.type === "figure") {
          figureN += 1;
          const image = parts.images[figureN - 1];
          const src = image?.filename || image?.src || "";
          return `<figure id="${esc(image?.id || `fig-${figureN}`)}"><img src="${esc(src)}" alt="${esc(image?.alt || "")}"/><figcaption>${esc(image?.caption || "")}</figcaption></figure>`;
        }
        if (block.type === "table") {
          tableN += 1;
          const table = parts.tables[tableN - 1];
          const rows = (table?.rows || [])
            .map((row) => `<tr>${row.map((cell) => `<td>${esc(cell)}</td>`).join("")}</tr>`)
            .join("");
          return `<table id="${esc(table?.id || `tbl-${tableN}`)}"><tbody>${rows}</tbody></table>`;
        }
        if (block.type === "heading") return `<h${block.level}>${inline(block.content)}</h${block.level}>`;
        if (block.type === "paragraph") return `<p>${inline(block.content)}</p>`;
        if (block.type === "blockquote") return `<blockquote>${blocks(block.content)}</blockquote>`;
        if (block.type === "bulletList" || block.type === "orderedList") {
          const tag = block.type === "orderedList" ? "ol" : "ul";
          return `<${tag}>${block.items.map((item) => `<li>${blocks(item.content)}</li>`).join("")}</${tag}>`;
        }
        if (block.type === "codeBlock") return `<pre>${esc(block.text)}</pre>`;
        if (block.type === "equation") return `<p class="math">${esc(block.latex)}</p>`;
        if (block.type === "appendix") return `<section>${blocks(block.content)}</section>`;
        return "";
      })
      .join("\n");

  const references = doc.references
    .map((ref) => {
      const body = esc(ref.raw || ref.refText || ref.id);
      const doi = ref.doi
        ? ` <a href="https://doi.org/${esc(ref.doi.replace(/^https?:\/\/(dx\.)?doi\.org\//i, ""))}">${esc(ref.doi)}</a>`
        : "";
      const back = seen.has(ref.id)
        ? ` <a href="#cite-${esc(ref.id)}">Back</a>`
        : "";
      return `<li id="ref-${esc(ref.id)}">${body}${doi}${back}</li>`;
    })
    .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<title>${esc(title)}</title>
<style>
  body { font-family: Georgia, serif; max-width: 760px; margin: 2rem auto; line-height: 1.5; color: #111; }
  a.citation { color: inherit; text-decoration: none; border-bottom: 1px solid #1a56db; }
  img { max-width: 100%; height: auto; }
  table { border-collapse: collapse; width: 100%; margin: 1rem 0; }
  td { border: 1px solid #999; padding: 6px 8px; }
  figure { margin: 1.5rem 0; }
  .references { padding-left: 1.2rem; }
</style>
</head>
<body>
${renderFrontMatter(doc) || `<h1>${esc(title)}</h1>`}
${blocks(doc.body)}
<h2>References</h2>
<ol class="references">
${references}
</ol>
</body>
</html>
`;
}

function frontInner(doc: CanonicalDocument, title: string): string {
  const meta = doc.metadata;
  const authorXml = meta.authors
    .map((author) => `<author><name>${esc(author.name)}</name><affiliation>${esc(author.affiliation || "")}</affiliation><orcid>${esc(author.orcid || "")}</orcid></author>`)
    .join("");
  const keywords = meta.keywords.map((word) => `<keyword>${esc(word)}</keyword>`).join("");
  return `<title>${esc(title)}</title>
  <runningHead>${esc(meta.runningHead || "")}</runningHead>
  <authors>${authorXml}</authors>
  <correspondingEmail>${esc(meta.correspondingEmail || "")}</correspondingEmail>
  <date>${esc(meta.date || "")}</date>
  <course>${esc(meta.course || "")}</course>
  <instructor>${esc(meta.instructor || "")}</instructor>
  <abstract>${esc(meta.abstract || "")}</abstract>
  <keywords>${keywords}</keywords>
  <funding>${esc(meta.funding || "")}</funding>
  <conflictOfInterest>${esc(meta.conflictOfInterest || "")}</conflictOfInterest>
  <dataAvailability>${esc(meta.dataAvailability || "")}</dataAvailability>
  <doi>${esc(meta.doi || "")}</doi>
  <license>${esc(meta.license || "")}</license>
  <citationStyle>${esc(doc.settings?.cslStyle || "")}</citationStyle>
  <targetJournal>${esc(meta.targetJournal || "")}</targetJournal>
  <journalStatus>${meta.targetJournal ? "selected" : "unassigned"}</journalStatus>`;
}

export async function buildPubrooterZip(doc: CanonicalDocument): Promise<Buffer> {
  const parts = buildPubrooterParts(doc);
  const title = doc.metadata.title || "Untitled";
  const meta = doc.metadata;
  const frontBlock = frontInner(doc, title);
  const frontXml = `<?xml version="1.0" encoding="UTF-8"?>
<front>
  ${frontBlock}
</front>
`;
  const manuscript = `<?xml version="1.0" encoding="UTF-8"?>
<manuscript>
  <front>
  ${frontBlock}
  </front>
  <body>
${parts.manuscriptBody}
  </body>
</manuscript>
`;
  const imagesXml = `<?xml version="1.0" encoding="UTF-8"?>
<images>
${parts.images
  .map(
    (image) => `<image id="${esc(image.id)}"${image.filename ? ` href="${esc(image.filename)}"` : ""}${image.src ? ` src="${esc(image.src)}"` : ""}>
  <alt>${esc(image.alt || "")}</alt>
  <caption>${esc(image.caption)}</caption>
</image>`,
  )
  .join("\n")}
</images>
`;
  const tablesXml = `<?xml version="1.0" encoding="UTF-8"?>
<tables>
${parts.tables
  .map(
    (table) => `<table id="${esc(table.id)}">
${table.rows
  .map(
    (row) => `  <row>${row.map((cell) => `<cell>${esc(cell)}</cell>`).join("")}</row>`,
  )
  .join("\n")}
</table>`,
  )
  .join("\n")}
</tables>
`;
  const manifestItems = [
    ...[...new Set(
      (manuscript.match(/rid="([^"]+)"/g) || []).map((token) => token.slice(5, -1)),
    )].map((id) => {
      if (id.startsWith("fig-") || parts.images.some((image) => image.id === id)) {
        const image = parts.images.find((item) => item.id === id);
        return `<item id="${esc(id)}" role="image" href="${esc(image?.filename || "images.xml")}#${esc(id)}"/>`;
      }
      if (id.startsWith("tbl-") || parts.tables.some((table) => table.id === id)) {
        return `<item id="${esc(id)}" role="table" href="tables.xml#${esc(id)}"/>`;
      }
      return `<item id="${esc(id)}" role="citation" href="citations.xml#${esc(id)}"/>`;
    }),
  ].join("\n");
  const manifest = `<?xml version="1.0" encoding="UTF-8"?>
<colabwize-package version="1" title="${esc(title)}" target-journal="${esc(meta.targetJournal || "")}">
  <part role="front-matter" href="front-matter.xml"/>
  <part role="manuscript" href="manuscript.xml"/>
  <part role="reading" href="manuscript.html"/>
  <part role="citations" href="citations.xml"/>
  <part role="images" href="images.xml"/>
  <part role="tables" href="tables.xml"/>
${manifestItems}
</colabwize-package>
`;

  const zip = new JSZip();
  zip.file("manifest.xml", manifest);
  zip.file("front-matter.xml", frontXml);
  zip.file("manuscript.xml", manuscript);
  zip.file("manuscript.html", readingHtml(doc, title, parts));
  zip.file("citations.xml", citationXml(doc));
  zip.file("images.xml", imagesXml);
  zip.file("tables.xml", tablesXml);
  for (const file of parts.files) zip.file(file.path, file.bytes);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
