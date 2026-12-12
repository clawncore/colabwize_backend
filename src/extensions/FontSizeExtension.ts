import { Extension } from "@tiptap/core";

/** Font size stored on the textStyle mark so it survives collaboration. */
export const FontSize = Extension.create({
  name: "fontSize",

  addGlobalAttributes() {
    return [
      {
        types: ["textStyle"],
        attributes: {
          fontSize: {
            default: null,
            parseHTML: (element) => element.style.fontSize || null,
            renderHTML: (attributes) => {
              const parts: string[] = [];
              if (attributes.color) parts.push(`color: ${attributes.color}`);
              if (attributes.fontSize) parts.push(`font-size: ${attributes.fontSize}`);
              return parts.length ? { style: parts.join("; ") } : {};
            },
          },
        },
      },
    ];
  },
});
