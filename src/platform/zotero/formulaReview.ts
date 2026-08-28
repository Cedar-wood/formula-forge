import type { Rect } from "../../domain/layout";
import { createZoteroClipboardAdapter } from "./clipboard";

export interface FormulaReviewLibrary {
  id: number;
  name: string;
}

export interface FormulaReviewPlatform {
  copyImage(image: Uint8Array): void;
  copyText(text: string): void;
  getAttachment(libraryID: number, key: string): Promise<Zotero.Item | false>;
  listLibraries(): FormulaReviewLibrary[];
  logError(error: Error): void;
  openPdf(attachmentID: number, pageIndex: number, rect: Rect): Promise<void>;
  readFile(path: string): Promise<Uint8Array>;
}

export function createZoteroFormulaReviewPlatform(): FormulaReviewPlatform {
  const clipboard = createZoteroClipboardAdapter();
  return {
    copyImage: (image) => clipboard.copyPng(image),
    copyText: (text) => clipboard.copyText(text),
    getAttachment: (libraryID, key) =>
      Zotero.Items.getByLibraryAndKeyAsync(libraryID, key),
    listLibraries: () =>
      Zotero.Libraries.getAll()
        .filter(({ libraryType }) => libraryType !== "feed")
        .map(({ libraryID, name }) => ({ id: libraryID, name })),
    logError: (error) => Zotero.logError(error),
    openPdf: async (attachmentID, pageIndex, rect) => {
      await Zotero.Reader.open(
        attachmentID,
        { position: { pageIndex, rects: [rect] } },
        { openInBackground: false },
      );
    },
    readFile: (path) => IOUtils.read(path),
  };
}
