import type { PdfReader } from "./reader";

export type ReaderToolbarHandler =
  _ZoteroTypes.Reader.EventHandler<"renderToolbar">;

export interface ReaderToolbarRegistration {
  readonly active: boolean;
  readonly error?: Error;
  dispose(): Error | undefined;
}

export interface ExistingPdfReaderDocument {
  document?: Document;
  reader: PdfReader;
}

export interface ExistingPdfReaderProbe {
  readonly available: boolean;
  readonly error?: Error;
  readonly readers: readonly ExistingPdfReaderDocument[];
}

interface ReaderApiCompat {
  _readers?: unknown;
  registerEventListener?: (
    type: "renderToolbar",
    handler: ReaderToolbarHandler,
    pluginID?: string,
  ) => void;
  unregisterEventListener?: (
    type: "renderToolbar",
    handler: ReaderToolbarHandler,
  ) => void;
}

interface ReaderInstanceCompat {
  _iframeWindow?: unknown;
  _window?: unknown;
  type?: unknown;
}

/**
 * Register Zotero's public Reader toolbar event without allowing an API or
 * runtime mismatch to abort the rest of the plugin startup sequence.
 */
export function registerReaderToolbarListener(
  handler: ReaderToolbarHandler,
  pluginID: string,
  readerApi: unknown = Zotero.Reader,
): ReaderToolbarRegistration {
  let api: ReaderApiCompat;
  let register: ReaderApiCompat["registerEventListener"];
  let unregister: ReaderApiCompat["unregisterEventListener"];
  try {
    api = asReaderApi(readerApi);
    register = api.registerEventListener;
    unregister = api.unregisterEventListener;
  } catch (error) {
    return inactiveRegistration(error);
  }
  if (typeof register !== "function" || typeof unregister !== "function") {
    return inactiveRegistration(
      new Error("Zotero Reader toolbar event lifecycle is unavailable"),
    );
  }
  const unregisterListener = unregister;

  try {
    register.call(api, "renderToolbar", handler, pluginID);
  } catch (error) {
    return inactiveRegistration(error);
  }

  let active = true;
  return {
    get active() {
      return active;
    },
    dispose() {
      if (!active) return undefined;
      active = false;
      try {
        unregisterListener.call(api, "renderToolbar", handler);
        return undefined;
      } catch (error) {
        return toError(error);
      }
    },
  };
}

/**
 * Probe already-open PDF readers. `_readers` and `_iframeWindow` are private
 * Zotero compatibility seams and must not leak into feature controllers.
 */
export function probeExistingPdfReaderDocuments(
  ownerWindow: Window,
  readerApi: unknown = Zotero.Reader,
): ExistingPdfReaderProbe {
  let readers: unknown;
  try {
    readers = asReaderApi(readerApi)._readers;
  } catch (error) {
    return unavailableProbe(error);
  }
  if (!Array.isArray(readers)) {
    return unavailableProbe(
      new Error("Zotero Reader instance enumeration is unavailable"),
    );
  }

  const matches: ExistingPdfReaderDocument[] = [];
  for (const candidate of readers) {
    if (!isPdfReader(candidate)) continue;
    if (!isReaderOwnedByWindow(candidate, ownerWindow)) continue;
    matches.push({
      document: getReaderDocument(candidate),
      reader: candidate,
    });
  }
  return { available: true, readers: matches };
}

export function isReaderOwnedByWindow(
  reader: _ZoteroTypes.ReaderInstance,
  ownerWindow: Window,
): boolean {
  try {
    const readerWindow = (reader as ReaderInstanceCompat)._window;
    return !readerWindow || readerWindow === ownerWindow;
  } catch {
    return false;
  }
}

function asReaderApi(value: unknown): ReaderApiCompat {
  if ((typeof value !== "object" && typeof value !== "function") || !value) {
    throw new Error("Zotero Reader API is unavailable");
  }
  return value as ReaderApiCompat;
}

function getReaderDocument(reader: PdfReader): Document | undefined {
  try {
    const iframeWindow = (reader as ReaderInstanceCompat)._iframeWindow;
    if (!iframeWindow || typeof iframeWindow !== "object") return undefined;
    const document = (iframeWindow as { document?: unknown }).document;
    if (
      !document ||
      typeof document !== "object" ||
      typeof (document as { querySelector?: unknown }).querySelector !==
        "function"
    ) {
      return undefined;
    }
    return document as Document;
  } catch {
    return undefined;
  }
}

function inactiveRegistration(error: unknown): ReaderToolbarRegistration {
  return {
    active: false,
    dispose: () => undefined,
    error: toError(error),
  };
}

function unavailableProbe(error: unknown): ExistingPdfReaderProbe {
  return {
    available: false,
    error: toError(error),
    readers: [],
  };
}

function isPdfReader(value: unknown): value is PdfReader {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as ReaderInstanceCompat).type === "pdf"
  );
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
