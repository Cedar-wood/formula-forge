import { bytesToDataURL } from "../../utils/dataURL";

interface ClipboardHelperLike {
  addImage(source: string): ClipboardHelperLike;
  addText(
    source: string,
    type?: "text/html" | "text/plain" | "text/unicode",
  ): ClipboardHelperLike;
  copy(): ClipboardHelperLike;
}

interface ClipboardToolkitLike {
  Clipboard: new () => ClipboardHelperLike;
}

export interface ZoteroClipboardAdapter {
  copyPng(bytes: Uint8Array): void;
  copyPngDataURL(source: string): void;
  copyText(text: string): void;
}

/** Uses the toolkit's XPCOM transferable instead of Reader-private actions. */
export function createZoteroClipboardAdapter(
  toolkit: ClipboardToolkitLike = ztoolkit,
): ZoteroClipboardAdapter {
  const copyPngDataURL = (source: string): void => {
    if (!/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/i.test(source)) {
      throw new Error("Cannot copy an invalid PNG data URL");
    }
    new toolkit.Clipboard().addImage(source).copy();
  };
  return {
    copyPng: (bytes) => {
      if (!bytes.byteLength) throw new Error("Cannot copy an empty PNG image");
      copyPngDataURL(bytesToDataURL(bytes, "image/png"));
    },
    copyPngDataURL,
    copyText: (text) => {
      new toolkit.Clipboard().addText(text, "text/plain").copy();
    },
  };
}
