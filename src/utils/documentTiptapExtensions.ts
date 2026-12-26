import { Extension } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import Bold from "@tiptap/extension-bold";
import Italic from "@tiptap/extension-italic";
import Underline from "@tiptap/extension-underline";
import Strike from "@tiptap/extension-strike";
import Subscript from "@tiptap/extension-subscript";
import Superscript from "@tiptap/extension-superscript";
import Code from "@tiptap/extension-code";
import Heading from "@tiptap/extension-heading";
import BulletList from "@tiptap/extension-bullet-list";
import OrderedList from "@tiptap/extension-ordered-list";
import ListItem from "@tiptap/extension-list-item";
import Blockquote from "@tiptap/extension-blockquote";
import HorizontalRule from "@tiptap/extension-horizontal-rule";
import HardBreak from "@tiptap/extension-hard-break";
import Link from "@tiptap/extension-link";
import TextAlign from "@tiptap/extension-text-align";
import TextStyle from "@tiptap/extension-text-style";
import FontFamily from "@tiptap/extension-font-family";
import { Color } from "@tiptap/extension-color";
import Image from "@tiptap/extension-image";
import { Table } from "@tiptap/extension-table";
import { TableCell } from "@tiptap/extension-table-cell";
import { TableHeader } from "@tiptap/extension-table-header";
import { TableRow } from "@tiptap/extension-table-row";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import { CalloutBlockExtension } from "../extensions/CalloutBlockExtension";
import { QuoteBlockExtension } from "../extensions/QuoteBlockExtension";
import { PricingTableExtension } from "../extensions/PricingTableExtension";
import { VisualElementExtension } from "../extensions/VisualElementExtension";
import { AuthorBlockExtension } from "../extensions/AuthorBlockExtension";
import { AuthorExtension } from "../extensions/AuthorExtension";
import { SectionExtension } from "../extensions/SectionExtension";
import { KeywordsExtension } from "../extensions/KeywordsExtension";
import { CustomCodeBlockExtension } from "../extensions/CustomCodeBlockExtension";
import { FigureExtension } from "../extensions/FigureExtension";
import { ListExtension } from "../extensions/ListExtension";
import { CoverPageExtension } from "../extensions/CoverPageExtension";

const ImportedDocumentStyles = Extension.create({
  name: "importedDocumentStyles",

  addGlobalAttributes() {
    return [
      {
        types: ["paragraph", "heading"],
        attributes: {
          lineHeight: {
            default: null,
            parseHTML: (element) => element.style.lineHeight || null,
          },
          indent: {
            default: 0,
            parseHTML: (element) => {
              const marginLeft = Number.parseFloat(element.style.marginLeft);
              return Number.isFinite(marginLeft) ? Math.round(marginLeft / 24) : 0;
            },
          },
        },
      },
      {
        types: ["textStyle"],
        attributes: {
          fontSize: {
            default: null,
            parseHTML: (element) => element.style.fontSize || null,
          },
        },
      },
    ];
  },
});

export const documentTiptapExtensions = [
  Document,
  Paragraph,
  Text,
  Bold,
  Italic,
  Underline,
  Strike,
  Subscript,
  Superscript,
  Code,
  Heading,
  BulletList,
  OrderedList,
  ListItem,
  Blockquote,
  HorizontalRule,
  HardBreak,
  Link.configure({ openOnClick: false }),
  TextAlign.configure({ types: ["heading", "paragraph"] }),
  TextStyle,
  Color,
  FontFamily,
  ImportedDocumentStyles,
  Image,
  Table.configure({ resizable: true }),
  TableRow,
  TableHeader,
  TableCell,
  TaskList,
  TaskItem.configure({ nested: true }),
  CalloutBlockExtension,
  QuoteBlockExtension,
  PricingTableExtension,
  VisualElementExtension,
  AuthorBlockExtension,
  AuthorExtension,
  SectionExtension,
  KeywordsExtension,
  CustomCodeBlockExtension,
  FigureExtension,
  ListExtension,
  CoverPageExtension,
];
