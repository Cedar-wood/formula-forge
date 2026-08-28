import {
  ReaderHostAdapter,
  readerHostAdapter,
  type ExistingPdfReaderProbe,
  type ReaderToolbarHandler,
  type ReaderToolbarRegistration,
} from "./readerHostAdapter";

export type {
  ExistingPdfReaderDocument,
  ExistingPdfReaderProbe,
  ReaderToolbarHandler,
  ReaderToolbarRegistration,
} from "./readerHostAdapter";

/** @deprecated Use ReaderHostAdapter from readerHostAdapter.ts. */
export function registerReaderToolbarListener(
  handler: ReaderToolbarHandler,
  pluginID: string,
  readerApi?: unknown,
): ReaderToolbarRegistration {
  return selectAdapter(readerApi).registerToolbarListener(handler, pluginID);
}

/** @deprecated Use ReaderHostAdapter from readerHostAdapter.ts. */
export function probeExistingPdfReaderDocuments(
  ownerWindow: Window,
  readerApi?: unknown,
): ExistingPdfReaderProbe {
  return selectAdapter(readerApi).probeExistingPdfReaderDocuments(ownerWindow);
}

/** @deprecated Use ReaderHostAdapter from readerHostAdapter.ts. */
export function isReaderOwnedByWindow(
  reader: _ZoteroTypes.ReaderInstance,
  ownerWindow: Window,
): boolean {
  return readerHostAdapter.isOwnedByWindow(reader, ownerWindow);
}

function selectAdapter(readerApi: unknown): ReaderHostAdapter {
  return readerApi === undefined
    ? readerHostAdapter
    : new ReaderHostAdapter(readerApi);
}
