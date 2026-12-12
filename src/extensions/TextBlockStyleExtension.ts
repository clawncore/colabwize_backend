import { Extension } from "@tiptap/core";

function blockStyle(attributes: { lineHeight?: string | null; indent?: number | null }) {
  const parts: string[] = [];
  if (attributes.lineHeight) parts.push(`line-height: ${attributes.lineHeight}`);
  const indent = Number(attributes.indent || 0);
  if (indent > 0) parts.push(`margin-left: ${indent * 1.5}rem`);
  return parts.length ? { style: parts.join("; ") } : {};
}

/** Line spacing and indent on paragraphs and headings. */
export const TextBlockStyle = Extension.create({
  name: "textBlockStyle",

  addGlobalAttributes() {
    return [
      {
        types: ["paragraph", "heading"],
        attributes: {
          lineHeight: {
            default: null,
            parseHTML: (element) => element.style.lineHeight || null,
            renderHTML: (attributes) => blockStyle(attributes),
          },
          indent: {
            default: 0,
            parseHTML: (element) => {
              const match = element.style.marginLeft?.match(/^([\d.]+)rem$/);
              return match ? Math.round(Number(match[1]) / 1.5) : 0;
            },
            renderHTML: () => ({}),
          },
        },
      },
    ];
  },
});
