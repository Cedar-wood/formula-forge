import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const runtimeNamespaceFiles = [
  "addon/chrome/content/figure-sidebar.css",
  "src/features/gallery/figureGalleryView.ts",
  "src/features/reader/codeMirrorLatexEditor.ts",
  "src/features/reader/figureSidebarIcons.ts",
  "src/features/reader/figureSidebarPanel.ts",
  "src/features/reader/pinnedFigureCardView.ts",
  "src/features/reader/resultRegionEditor.ts",
  "src/features/reader/sidebarImageLoadCoordinator.ts",
  "src/features/reader/sidebarResultEditorController.ts",
  "src/platform/zotero/annotations.ts",
  "src/services/figureOutputService.ts",
];

test("uses a Reader and output namespace independent from Zotero Figure", () => {
  for (const file of runtimeNamespaceFiles) {
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, /zoterofigure/i, file);
  }

  assert.match(
    readFileSync("src/platform/zotero/annotations.ts", "utf8"),
    /GENERATED_ANNOTATION_AUTHOR = "formulaforge"/,
  );
  assert.match(
    readFileSync("src/services/figureOutputService.ts", "utf8"),
    /class="formula-forge-note"/,
  );
});

test("never falls back to plaintext SiliconFlow preferences", () => {
  const coordinator = readFileSync(
    "src/services/formula/formulaLatexCoordinator.ts",
    "utf8",
  );
  assert.doesNotMatch(coordinator, /siliconFlowApiKey/);
  assert.doesNotMatch(coordinator, /siliconFlowApiKeyValidated/);
});
