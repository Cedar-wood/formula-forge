import * as assert from "node:assert/strict";
import test from "node:test";
import { createZoteroClipboardAdapter } from "../src/platform/zotero/clipboard";
import { createZoteroSaveFileAdapter } from "../src/platform/zotero/filePicker";

test("copies PNG and text through the toolkit clipboard adapter", () => {
  const operations: Array<[string, string, string?]> = [];
  class Clipboard {
    addImage(source: string): this {
      operations.push(["image", source]);
      return this;
    }
    addText(source: string, type?: string): this {
      operations.push(["text", source, type]);
      return this;
    }
    copy(): this {
      operations.push(["copy", ""]);
      return this;
    }
  }
  const adapter = createZoteroClipboardAdapter({ Clipboard });
  adapter.copyPng(Uint8Array.from([137, 80, 78, 71]));
  adapter.copyText("x^2");
  assert.deepEqual(operations, [
    ["image", "data:image/png;base64,iVBORw=="],
    ["copy", ""],
    ["text", "x^2", "text/plain"],
    ["copy", ""],
  ]);
});

test("uses the toolkit save picker and atomically replaces the destination", async () => {
  const pickerCalls: unknown[][] = [];
  class FilePicker {
    constructor(...args: unknown[]) {
      pickerCalls.push(args);
    }
    async open(): Promise<string> {
      return "C:/exports/结果.png";
    }
  }
  const writes: Array<{ flush?: boolean; path: string }> = [];
  const moves: Array<[string, string, { noOverwrite?: boolean }?]> = [];
  const io = {
    exists: async () => false,
    move: async (
      source: string,
      destination: string,
      options?: { noOverwrite?: boolean },
    ) => {
      moves.push([source, destination, options]);
    },
    remove: async () => undefined,
    write: async (
      path: string,
      bytes: Uint8Array,
      options?: { flush?: boolean },
    ) => {
      writes.push({ flush: options?.flush, path });
      return bytes.byteLength;
    },
  };
  const adapter = createZoteroSaveFileAdapter({
    io: io as unknown as Pick<
      typeof IOUtils,
      "exists" | "move" | "remove" | "write"
    >,
    parentWindow: {} as Window,
    toolkit: { FilePicker },
  });
  assert.equal(
    await adapter.chooseSavePath({
      filterLabel: "PNG",
      filterPattern: "*.png",
      suggestedName: "结果.png",
      title: "Save",
    }),
    "C:/exports/结果.png",
  );
  assert.equal(pickerCalls.length, 1);
  await adapter.writeFileAtomically(
    "C:/exports/结果.png",
    Uint8Array.from([1, 2, 3]),
  );
  assert.equal(writes.length, 1);
  assert.equal(writes[0].flush, true);
  assert.match(writes[0].path, /^C:\/exports\/结果\.png\.part-/);
  assert.deepEqual(moves, [
    [writes[0].path, "C:/exports/结果.png", { noOverwrite: false }],
  ]);
});
