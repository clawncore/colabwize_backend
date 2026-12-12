import { Mark, mergeAttributes } from "@tiptap/core";

export const UserHighlightExtension = Mark.create({
  name: "user-highlight",

  addOptions() {
    return {
      HTMLAttributes: {
        class: "user-highlight",
      },
    };
  },

  addAttributes() {
    return {
      color: {
        default: "yellow",
        parseHTML: (el) => el.getAttribute("data-color") || "yellow",
        renderHTML: (attrs) => ({
          "data-color": attrs.color,
          style: `background-color: ${attrs.color}`,
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: "mark.user-highlight" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["mark", mergeAttributes(this.options.HTMLAttributes, HTMLAttributes), 0];
  },
});
