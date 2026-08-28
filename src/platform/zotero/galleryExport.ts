import {
  createZoteroClipboardAdapter,
  type ZoteroClipboardAdapter,
} from "./clipboard";
import {
  createZoteroSaveFileAdapter,
  type SaveFilePickerRequest,
  type ZoteroSaveFileAdapter,
} from "./filePicker";

export interface GalleryExportPlatform {
  chooseSavePath(request: SaveFilePickerRequest): Promise<string | undefined>;
  copyPng(bytes: Uint8Array): void;
  copyText(text: string): void;
  getAttachment(libraryID: number, key: string): Promise<Zotero.Item | false>;
  readFile(path: string): Promise<Uint8Array>;
  statFile(path: string): Promise<{ lastModified: number; size: number }>;
  writeFileAtomically(path: string, bytes: Uint8Array): Promise<void>;
}

export function createZoteroGalleryExportPlatform(
  clipboard: ZoteroClipboardAdapter = createZoteroClipboardAdapter(),
  files: ZoteroSaveFileAdapter = createZoteroSaveFileAdapter(),
): GalleryExportPlatform {
  return {
    chooseSavePath: (request) => files.chooseSavePath(request),
    copyPng: (bytes) => clipboard.copyPng(bytes),
    copyText: (text) => clipboard.copyText(text),
    getAttachment: (libraryID, key) =>
      Zotero.Items.getByLibraryAndKeyAsync(libraryID, key),
    readFile: (path) => IOUtils.read(path),
    statFile: async (path) => {
      const stat = await IOUtils.stat(path);
      if (
        typeof stat.lastModified !== "number" ||
        typeof stat.size !== "number"
      ) {
        throw new Error("Gallery result image stat is unavailable");
      }
      return { lastModified: stat.lastModified, size: stat.size };
    },
    writeFileAtomically: (path, bytes) =>
      files.writeFileAtomically(path, bytes),
  };
}
