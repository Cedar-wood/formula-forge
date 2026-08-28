import * as assert from "node:assert/strict";
import test from "node:test";
import { EditorState } from "@codemirror/state";
import { EditorView } from "codemirror";
import { createReviewEditorInteractionExtensions } from "../src/features/review/formulaReviewView";

test("locks CodeMirror commands throughout a busy review operation", () => {
  const locked = EditorState.create({
    extensions: createReviewEditorInteractionExtensions(true),
  });
  assert.equal(locked.readOnly, true);
  assert.equal(locked.facet(EditorView.editable), false);

  const editable = EditorState.create({
    extensions: createReviewEditorInteractionExtensions(false),
  });
  assert.equal(editable.readOnly, false);
  assert.equal(editable.facet(EditorView.editable), true);
});
