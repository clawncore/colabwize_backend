/**
 * Publisher profiles.
 *
 * Each profile encodes a target venue's submission rules so the UI can offer
 * one-click formatting: citation style, where figures/tables live, expected
 * image format + minimum DPI, color-space requirement, running title / cover
 * page, and the placeholder wording used when objects are pulled out of the
 * manuscript. This is the "exceptional" differentiator — users pick a journal
 * instead of hand-configuring every export setting.
 */
import type { CslStyle } from "../cdm";
import type { ImageFormat, PlacementMode } from "./types";
import {
  defaultPlaceholderFormatter,
  type PlaceholderFormatter,
} from "./serializers/placeholder";

export interface PublisherProfile {
  id: string;
  label: string;
  cslStyle: CslStyle;
  figurePlacement: PlacementMode;
  tablePlacement: PlacementMode;
  imageFormat: ImageFormat;
  allowedImageFormats: ImageFormat[];
  dpi: number;
  targetFormat: "docx" | "latex" | "pdf";
  /** What this journal's package contains, shown under the menu. */
  note: string;
  requireCmyk: boolean;
  runningTitle: boolean;
  coverPage: boolean;
  placeholderStyle: PlaceholderFormatter;
  columnLayout: 1 | 2;
}

export interface PublisherProfileInfo {
  id: string;
  label: string;
  cslStyle: CslStyle;
  dpi: number;
  figurePlacement: PlacementMode;
  tablePlacement: PlacementMode;
  imageFormat: ImageFormat;
  targetFormat: "docx" | "latex" | "pdf";
  note: string;
  columnLayout: 1 | 2;
}

const NEAR_HERE: PlaceholderFormatter = (_kind, displayNumber) =>
  `[Insert ${displayNumber} near here]`;
const PLAIN: PlaceholderFormatter = (_kind, displayNumber) => displayNumber;

const ALL_FORMATS: ImageFormat[] = [
  "png",
  "tiff",
  "jpg",
  "jpeg",
  "svg",
  "pdf",
];

function defineProfile(p: Partial<PublisherProfile> & { id: string; label: string }): PublisherProfile {
  return {
    cslStyle: "apa",
    // Default to true separation so every export cleanly splits the manuscript
    // from its figures/tables/images unless a profile overrides it.
    figurePlacement: "separate-doc",
    tablePlacement: "separate-doc",
    imageFormat: "png",
    allowedImageFormats: ALL_FORMATS,
    dpi: 300,
    targetFormat: "docx",
    note: "Manuscript in Word. Figures and tables each get their own file.",
    requireCmyk: false,
    runningTitle: false,
    coverPage: false,
    placeholderStyle: defaultPlaceholderFormatter,
    columnLayout: 1,
    ...p,
  };
}

const TIFF: ImageFormat[] = ["tiff", "pdf", "png", "jpg", "jpeg"];

export const PUBLISHER_PROFILES: Record<string, PublisherProfile> = {
  generic: defineProfile({ id: "generic", label: "Generic / Custom" }),

  nature: defineProfile({
    id: "nature",
    label: "Nature",
    figurePlacement: "separate-folder",
    tablePlacement: "separate-doc",
    imageFormat: "tiff",
    allowedImageFormats: TIFF,
    dpi: 300,
    runningTitle: true,
    coverPage: true,
    placeholderStyle: NEAR_HERE,
    note: "Word manuscript. Each figure is its own TIFF at 300 DPI. Tables are a separate file.",
  }),

  science: defineProfile({
    id: "science",
    label: "Science",
    figurePlacement: "separate-folder",
    tablePlacement: "inline",
    imageFormat: "tiff",
    allowedImageFormats: TIFF,
    dpi: 300,
    coverPage: true,
    placeholderStyle: NEAR_HERE,
    note: "Word manuscript. Figures are separate TIFF files at 300 DPI. Tables stay in the manuscript.",
  }),

  cell: defineProfile({
    id: "cell",
    label: "Cell",
    figurePlacement: "separate-folder",
    tablePlacement: "inline",
    imageFormat: "tiff",
    allowedImageFormats: TIFF,
    dpi: 300,
    coverPage: true,
    placeholderStyle: NEAR_HERE,
    note: "Word manuscript. Figures are separate TIFF files at 300 DPI. Tables stay in the manuscript.",
  }),

  lancet: defineProfile({
    id: "lancet",
    label: "The Lancet",
    figurePlacement: "separate-folder",
    tablePlacement: "separate-doc",
    imageFormat: "tiff",
    allowedImageFormats: TIFF,
    dpi: 300,
    runningTitle: true,
    coverPage: true,
    placeholderStyle: NEAR_HERE,
    note: "Word manuscript. Figures are separate TIFF files at 300 DPI. Tables are a separate file.",
  }),

  nejm: defineProfile({
    id: "nejm",
    label: "NEJM",
    figurePlacement: "separate-folder",
    tablePlacement: "inline",
    imageFormat: "tiff",
    allowedImageFormats: TIFF,
    dpi: 300,
    runningTitle: true,
    coverPage: true,
    placeholderStyle: NEAR_HERE,
    note: "Word manuscript. Each figure is a separate TIFF at 300 DPI. Tables stay in the manuscript.",
  }),

  jama: defineProfile({
    id: "jama",
    label: "JAMA",
    figurePlacement: "separate-folder",
    tablePlacement: "inline",
    imageFormat: "tiff",
    allowedImageFormats: TIFF,
    dpi: 300,
    runningTitle: true,
    coverPage: true,
    placeholderStyle: NEAR_HERE,
    note: "Word manuscript. Figures are separate TIFF files at 300 DPI. Tables stay in the manuscript.",
  }),

  bmj: defineProfile({
    id: "bmj",
    label: "BMJ",
    figurePlacement: "separate-folder",
    tablePlacement: "separate-doc",
    imageFormat: "tiff",
    allowedImageFormats: TIFF,
    dpi: 300,
    runningTitle: true,
    coverPage: true,
    placeholderStyle: NEAR_HERE,
    note: "Word manuscript. Figures are separate TIFF files at 300 DPI. Tables are a separate file.",
  }),

  pnas: defineProfile({
    id: "pnas",
    label: "PNAS",
    figurePlacement: "separate-folder",
    tablePlacement: "inline",
    imageFormat: "tiff",
    allowedImageFormats: TIFF,
    dpi: 300,
    coverPage: true,
    placeholderStyle: NEAR_HERE,
    note: "Word manuscript. Figures are separate TIFF files at 300 DPI. Tables stay in the manuscript.",
  }),

  "plos-one": defineProfile({
    id: "plos-one",
    label: "PLOS ONE",
    figurePlacement: "separate-folder",
    tablePlacement: "inline",
    imageFormat: "tiff",
    allowedImageFormats: TIFF,
    dpi: 300,
    coverPage: true,
    placeholderStyle: NEAR_HERE,
    note: "Word manuscript. Each figure is a separate TIFF at 300 DPI. Tables stay in the manuscript.",
  }),

  ieee: defineProfile({
    id: "ieee",
    label: "IEEE Transactions",
    cslStyle: "ieee",
    figurePlacement: "separate-folder",
    tablePlacement: "inline",
    imageFormat: "pdf",
    allowedImageFormats: ["pdf", "tiff", "png", "jpg", "jpeg"],
    dpi: 600,
    columnLayout: 2,
    coverPage: true,
    placeholderStyle: PLAIN,
    note: "Word manuscript. Figures are separate PDF files at 600 DPI. Tables stay in the manuscript.",
  }),
};

export function getPublisherProfile(id?: string): PublisherProfile {
  if (id && PUBLISHER_PROFILES[id]) return PUBLISHER_PROFILES[id];
  return PUBLISHER_PROFILES.generic;
}

export function listPublisherProfiles(): PublisherProfileInfo[] {
  return Object.values(PUBLISHER_PROFILES).map((p) => ({
    id: p.id,
    label: p.label,
    cslStyle: p.cslStyle,
    dpi: p.dpi,
    figurePlacement: p.figurePlacement,
    tablePlacement: p.tablePlacement,
    imageFormat: p.imageFormat,
    targetFormat: p.targetFormat,
    note: p.note,
    columnLayout: p.columnLayout,
  }));
}
