import * as assert from "node:assert/strict";
import test from "node:test";
import {
  isReaderOwnedByWindow,
  probeExistingPdfReaderDocuments,
  registerReaderToolbarListener,
  type ReaderToolbarHandler,
} from "../src/platform/zotero/readerSidebarBridge";

const handler = (() => undefined) as ReaderToolbarHandler;

test("registers and idempotently unregisters the Reader toolbar listener", () => {
  const calls: string[] = [];
  const api = {
    registerEventListener(
      this: unknown,
      type: string,
      receivedHandler: ReaderToolbarHandler,
      pluginID: string,
    ) {
      assert.equal(this, api);
      assert.equal(receivedHandler, handler);
      calls.push(`${type}:${pluginID}`);
    },
    unregisterEventListener(
      this: unknown,
      type: string,
      receivedHandler: ReaderToolbarHandler,
    ) {
      assert.equal(this, api);
      assert.equal(receivedHandler, handler);
      calls.push(`unregister:${type}`);
    },
  };

  const registration = registerReaderToolbarListener(
    handler,
    "addon@test",
    api,
  );
  assert.equal(registration.active, true);
  assert.equal(registration.error, undefined);
  assert.equal(registration.dispose(), undefined);
  assert.equal(registration.active, false);
  assert.equal(registration.dispose(), undefined);
  assert.deepEqual(calls, [
    "renderToolbar:addon@test",
    "unregister:renderToolbar",
  ]);
});

test("degrades when Reader toolbar registration is unavailable or throws", () => {
  const unavailable = registerReaderToolbarListener(handler, "addon@test", {});
  assert.equal(unavailable.active, false);
  assert.match(unavailable.error?.message ?? "", /unavailable/);

  const incomplete = registerReaderToolbarListener(handler, "addon@test", {
    registerEventListener() {},
  });
  assert.equal(incomplete.active, false);
  assert.match(incomplete.error?.message ?? "", /lifecycle/);

  const failed = registerReaderToolbarListener(handler, "addon@test", {
    registerEventListener() {
      throw new Error("registration failed");
    },
    unregisterEventListener() {},
  });
  assert.equal(failed.active, false);
  assert.match(failed.error?.message ?? "", /registration failed/);
  assert.equal(failed.dispose(), undefined);
});

test("probes only PDF readers owned by the target window", () => {
  const ownerWindow = {} as Window;
  const otherWindow = {} as Window;
  const document = {
    querySelector: () => null,
  } as unknown as Document;
  const readerWithoutWindow = {
    _iframeWindow: { document },
    type: "pdf",
  };
  const readerForOwner = {
    _iframeWindow: { document },
    _window: ownerWindow,
    type: "pdf",
  };
  const readerForOtherWindow = {
    _iframeWindow: { document },
    _window: otherWindow,
    type: "pdf",
  };

  const probe = probeExistingPdfReaderDocuments(ownerWindow, {
    _readers: [
      readerWithoutWindow,
      readerForOwner,
      readerForOtherWindow,
      { type: "epub" },
      null,
    ],
  });

  assert.equal(probe.available, true);
  assert.deepEqual(
    probe.readers.map(({ document: foundDocument, reader }) => ({
      document: foundDocument,
      reader,
    })),
    [
      { document, reader: readerWithoutWindow },
      { document, reader: readerForOwner },
    ],
  );
});

test("contains inaccessible private Reader state inside the compatibility probe", () => {
  const ownerWindow = {} as Window;
  const reader = { type: "pdf" };
  Object.defineProperty(reader, "_iframeWindow", {
    get() {
      throw new Error("private iframe changed");
    },
  });

  const probe = probeExistingPdfReaderDocuments(ownerWindow, {
    _readers: [reader],
  });
  assert.equal(probe.available, true);
  assert.equal(probe.readers.length, 1);
  assert.equal(probe.readers[0].document, undefined);

  const api = {};
  Object.defineProperty(api, "_readers", {
    get() {
      throw new Error("private reader list changed");
    },
  });
  const failedProbe = probeExistingPdfReaderDocuments(ownerWindow, api);
  assert.equal(failedProbe.available, false);
  assert.match(failedProbe.error?.message ?? "", /reader list changed/);
});

test("treats an unreadable Reader owner as unsupported", () => {
  const reader = { type: "pdf" };
  Object.defineProperty(reader, "_window", {
    get() {
      throw new Error("private owner changed");
    },
  });
  assert.equal(
    isReaderOwnedByWindow(
      reader as unknown as _ZoteroTypes.ReaderInstance,
      {} as Window,
    ),
    false,
  );
});
