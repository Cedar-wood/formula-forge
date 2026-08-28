import * as assert from "node:assert/strict";
import test from "node:test";
import { parseFormulaBatchEntryID } from "../src/domain/formulaBatch";

test("parses a gallery or review entry ID into a formula batch target", () => {
  assert.deepEqual(parseFormulaBatchEntryID("1:ABCDEFGH:formula-2"), {
    attachmentKey: "ABCDEFGH",
    libraryID: 1,
    resultID: "formula-2",
  });
  assert.deepEqual(parseFormulaBatchEntryID("0:ATTACH:formula:part"), {
    attachmentKey: "ATTACH",
    libraryID: 0,
    resultID: "formula:part",
  });
});

test("rejects malformed formula batch entry IDs", () => {
  for (const value of [
    "",
    "1",
    "1::result",
    "1:key:",
    "not-a-library:key:result",
    "-1:key:result",
    "1.5:key:result",
  ]) {
    assert.equal(parseFormulaBatchEntryID(value), undefined, value);
  }
});
