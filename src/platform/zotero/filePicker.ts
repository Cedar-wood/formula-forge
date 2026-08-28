interface FilePickerHelperLike {
  open(): Promise<string | false>;
}

interface FilePickerToolkitLike {
  FilePicker: new (
    title: string,
    mode: "save",
    filters?: [string, string][],
    suggestion?: string,
    window?: Window,
  ) => FilePickerHelperLike;
}

export interface SaveFilePickerRequest {
  filterLabel: string;
  filterPattern: string;
  suggestedName: string;
  title: string;
}

export interface ZoteroSaveFileAdapter {
  chooseSavePath(request: SaveFilePickerRequest): Promise<string | undefined>;
  writeFileAtomically(path: string, bytes: Uint8Array): Promise<void>;
}

interface ZoteroSaveFileAdapterOptions {
  io?: Pick<typeof IOUtils, "exists" | "move" | "remove" | "write">;
  parentWindow?: Window;
  toolkit?: FilePickerToolkitLike;
}

export function createZoteroSaveFileAdapter(
  options: ZoteroSaveFileAdapterOptions = {},
): ZoteroSaveFileAdapter {
  const io = options.io ?? IOUtils;
  const toolkit = options.toolkit ?? ztoolkit;
  return {
    chooseSavePath: async (request) => {
      const picker = new toolkit.FilePicker(
        request.title,
        "save",
        [[request.filterLabel, request.filterPattern]],
        request.suggestedName,
        options.parentWindow ?? Zotero.getMainWindow() ?? undefined,
      );
      const selected = await picker.open();
      return typeof selected === "string" && selected ? selected : undefined;
    },
    writeFileAtomically: async (path, bytes) => {
      if (!path) throw new Error("Save destination is empty");
      const temporaryPath = `${path}.part-${createNonce()}`;
      try {
        await io.write(temporaryPath, bytes, { flush: true });
        await io.move(temporaryPath, path, { noOverwrite: false });
      } catch (error) {
        try {
          if (await io.exists(temporaryPath)) {
            await io.remove(temporaryPath, { ignoreAbsent: true });
          }
        } catch (cleanupError) {
          Zotero.logError(toError(cleanupError));
        }
        throw error;
      }
    },
  };
}

function createNonce(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
