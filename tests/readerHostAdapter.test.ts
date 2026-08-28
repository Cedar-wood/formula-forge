import * as assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import type { PdfReader } from "../src/platform/zotero/reader";
import { ReaderHostAdapter } from "../src/platform/zotero/readerHostAdapter";

test("reports Reader capabilities independently and restores a sidebar lease", () => {
  const ownerWindow = {} as Window;
  const document = { querySelector: () => null } as unknown as Document;
  const sidebarViews: string[] = [];
  const internalReader = {
    _annotationManager: {
      _annotations: [],
      _filter: { authors: [], colors: [], query: "", tags: [] },
      render() {},
    },
    _lastView: {
      _pdfRenderer: { _renderAnnotationImage: async () => "image" },
    },
    _state: { sidebarView: "outline" },
    setSidebarView(view: string) {
      sidebarViews.push(view);
      this._state.sidebarView = view;
    },
  };
  const reader = {
    _iframeWindow: { document },
    _internalReader: internalReader,
    _item: { key: "ATTACHMENT" },
    _window: ownerWindow,
    navigate() {},
    type: "pdf",
  } as unknown as PdfReader;
  const adapter = new ReaderHostAdapter({
    _readers: [reader],
    registerEventListener() {},
    unregisterEventListener() {},
  });

  assert.deepEqual(adapter.getCapabilities(reader), {
    annotations: true,
    attachment: true,
    cropRendering: true,
    iframeDocument: true,
    instanceEnumeration: true,
    lifecycle: true,
    navigation: true,
    sidebar: true,
  });

  const lease = adapter.acquireSidebarLease(reader, "formulaforge");
  assert.equal(lease.active, true);
  assert.deepEqual(sidebarViews, ["formulaforge"]);
  assert.equal(lease.release(), undefined);
  assert.equal(lease.active, false);
  assert.equal(lease.release(), undefined);
  assert.deepEqual(sidebarViews, ["formulaforge", "outline"]);
});

test("degrades inaccessible Reader capabilities without throwing", () => {
  const api = {};
  Object.defineProperties(api, {
    _readers: {
      get() {
        throw new Error("reader enumeration changed");
      },
    },
    registerEventListener: {
      get() {
        throw new Error("lifecycle changed");
      },
    },
  });
  const reader = { type: "pdf" };
  for (const field of [
    "_iframeWindow",
    "_internalReader",
    "_item",
    "navigate",
  ]) {
    Object.defineProperty(reader, field, {
      get() {
        throw new Error(`${field} changed`);
      },
    });
  }

  const adapter = new ReaderHostAdapter(api);
  assert.deepEqual(adapter.getCapabilities(reader as unknown as PdfReader), {
    annotations: false,
    attachment: false,
    cropRendering: false,
    iframeDocument: false,
    instanceEnumeration: false,
    lifecycle: false,
    navigation: false,
    sidebar: false,
  });
  const lease = adapter.acquireSidebarLease(
    reader as unknown as PdfReader,
    "formulaforge",
  );
  assert.equal(lease.active, false);
  assert.match(lease.error?.message ?? "", /_internalReader changed/);
});

test("does not claim a Reader whose owner window is unavailable", () => {
  const reader = { type: "pdf" } as unknown as PdfReader;
  const adapter = new ReaderHostAdapter({ _readers: [reader] });

  assert.equal(adapter.isOwnedByWindow(reader, {} as Window), false);
  assert.deepEqual(
    adapter.probeExistingPdfReaderDocuments({} as Window).readers,
    [],
  );
});

test("does not restore a sidebar after the user switches views", () => {
  const sidebarViews: string[] = [];
  const internalReader = {
    _state: { sidebarView: "outline" },
    setSidebarView(view: string) {
      sidebarViews.push(view);
      this._state.sidebarView = view;
    },
  };
  const reader = { _internalReader: internalReader } as unknown as PdfReader;
  const lease = new ReaderHostAdapter().acquireSidebarLease(
    reader,
    "formulaforge",
  );

  assert.equal(lease.active, true);
  internalReader.setSidebarView("annotations");
  assert.equal(lease.release(), undefined);
  assert.deepEqual(sidebarViews, ["formulaforge", "annotations"]);
});

test("does not restore a sidebar lease into a replaced Reader instance", () => {
  const restored: string[] = [];
  const original = {
    _state: { sidebarView: "outline" },
    setSidebarView(view: string) {
      restored.push(view);
      this._state.sidebarView = view;
    },
  };
  const reader = { _internalReader: original } as unknown as PdfReader;
  const lease = new ReaderHostAdapter().acquireSidebarLease(
    reader,
    "formulaforge",
  );
  (reader as unknown as { _internalReader: object })._internalReader = {
    _state: { sidebarView: "annotations" },
    setSidebarView() {},
  };

  assert.equal(lease.release(), undefined);
  assert.deepEqual(restored, ["formulaforge"]);
});

test("allows toolbar unregistration to be retried after a host failure", () => {
  let unregisterCalls = 0;
  const registration = new ReaderHostAdapter({
    _readers: [],
    registerEventListener() {},
    unregisterEventListener() {
      unregisterCalls++;
      if (unregisterCalls === 1) throw new Error("Reader temporarily busy");
    },
  }).registerToolbarListener(() => {}, "formula-forge@example.invalid");

  assert.equal(registration.active, true);
  assert.match(registration.dispose()?.message ?? "", /temporarily busy/);
  assert.equal(registration.active, true);
  assert.equal(registration.dispose(), undefined);
  assert.equal(registration.active, false);
});

test("keeps all Zotero Reader private fields inside the host adapter", () => {
  const adapterPath = join("src", "platform", "zotero", "readerHostAdapter.ts");
  const privateField = new RegExp(
    "\\b_(?:annotationManager|annotations|filter|iframeWindow|internalReader|item|lastView|pdfRenderer|primaryView|readers|renderAnnotationImage|state|window)\\b",
  );
  const violations = listTypeScriptFiles("src")
    .filter((path) => path !== adapterPath)
    .flatMap((path) => {
      const source = readFileSync(path, "utf8");
      return privateField.test(source) ? [relative(".", path)] : [];
    });

  assert.deepEqual(violations, []);
});

function listTypeScriptFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return listTypeScriptFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}
