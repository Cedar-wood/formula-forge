import * as assert from "node:assert/strict";
import test from "node:test";
import {
  isGenericAttachmentTitle,
  resolveAttachmentTitle,
} from "../src/utils/attachmentTitle";

test("recognizes Zotero's generic attachment labels across locales", () => {
  for (const title of ["PDF", "Full Text", "Full-Text", "全文", "全文 PDF"]) {
    assert.equal(isGenericAttachmentTitle(title), true, title);
  }
  assert.equal(isGenericAttachmentTitle("Main manuscript"), false);
});

test("uses a PDF filename instead of a generic attachment label", () => {
  assert.equal(
    resolveAttachmentTitle({
      attachmentFilename: "Smith-2026-main.pdf",
      getDisplayTitle: () => "全文",
      key: "ABCD1234",
    }),
    "Smith-2026-main",
  );
});

test("preserves a meaningful attachment title and has safe fallbacks", () => {
  assert.equal(
    resolveAttachmentTitle({
      attachmentFilename: "supplement.pdf",
      getDisplayTitle: () => "Supplementary equations",
      key: "ABCD1234",
    }),
    "Supplementary equations",
  );
  assert.equal(
    resolveAttachmentTitle({
      getDisplayTitle: () => "",
      key: "ABCD1234",
    }),
    "ABCD1234",
  );
});
