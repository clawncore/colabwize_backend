import { Node, mergeAttributes } from '@tiptap/core';

export const MathExtension = Node.create({
    name: 'math',

    group: 'inline',

    inline: true,

    draggable: true,

    atom: true,

    addAttributes() {
        return {
            latex: {
                default: 'x',
            },
            block: {
                default: false,
                parseHTML: (element) => element.getAttribute('data-block') === 'true',
                renderHTML: (attributes) => attributes.block ? { 'data-block': 'true' } : {},
            },
        };
    },

    parseHTML() {
        return [
            {
                tag: 'span[data-type="math"]',
            },
        ];
    },

    renderHTML({ HTMLAttributes }) {
        return ['span', mergeAttributes(HTMLAttributes, { 'data-type': 'math' })];
    },
});

export default MathExtension;
