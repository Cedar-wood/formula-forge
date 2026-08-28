import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("packages the formula review workbench and hooks API", () => {
  const build = readFileSync("scripts/build.mjs", "utf8");
  const hooks = readFileSync("src/hooks.ts", "utf8");
  const reviewIndex = readFileSync(
    "src/services/formula/formulaReviewIndex.ts",
    "utf8",
  );
  const markup = readFileSync("addon/chrome/content/review/index.html", "utf8");
  const view = readFileSync("src/features/review/formulaReviewView.ts", "utf8");
  const styles = readFileSync(
    "addon/chrome/content/review/formula-review.css",
    "utf8",
  );

  assert.match(build, /review\/formula-review/);
  assert.match(hooks, /addon\.api\.formulaReview/);
  assert.match(hooks, /new FormulaReviewController/);
  assert.match(reviewIndex, /subscribeCommits\?[\s\S]*refreshAttachment\(/);
  assert.match(
    reviewIndex,
    /isFormulaReviewEqualGenerationConflict[\s\S]*scheduleTargetedRefresh/,
  );
  assert.match(hooks, /saveDraft/);
  assert.match(styles, /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/);
  assert.match(styles, /grid-template-columns:\s*clamp\(/);
  assert.match(styles, /\.review-queue-document-heading/);
  assert.match(styles, /\.review-queue-attachment-heading/);
  assert.match(styles, /\.review-queue-page-heading/);
  const documentTitleStart = styles.indexOf(".review-queue-document-title");
  const documentTitleEnd = styles.indexOf("}", documentTitleStart);
  assert.ok(documentTitleStart >= 0 && documentTitleEnd > documentTitleStart);
  const documentTitleStyles = styles.slice(
    documentTitleStart,
    documentTitleEnd,
  );
  assert.match(documentTitleStyles, /white-space:\s*nowrap/);
  assert.doesNotMatch(documentTitleStyles, /-webkit-line-clamp/);
  assert.match(
    styles,
    /\.review-queue-document-count[\s\S]*white-space:\s*nowrap/,
  );
  assert.match(
    styles,
    /\.review-queue-document-body[\s\S]*border-inline-start/,
  );
  assert.match(
    styles,
    /\.review-queue-attachment-body[\s\S]*border-inline-start/,
  );
  assert.match(styles, /\.review-queue-page-list[\s\S]*border-inline-start/);
  assert.match(styles, /\.review-queue-item[\s\S]*min-height:\s*58px/);
  assert.match(styles, /\.review-queue-pdf-badge/);
  assert.doesNotMatch(styles, /position:\s*sticky/);
  assert.match(styles, /@media \(max-width:\s*840px\)/);
  assert.match(styles, /@media \(max-width:\s*840px\)[\s\S]*min-width:\s*0/);
  assert.match(
    styles,
    /@media \(max-width:\s*840px\)[\s\S]*\.review-toolbar[\s\S]*grid-template-columns:\s*minmax\(0, 1fr\)/,
  );
  assert.match(
    styles,
    /grid-template-rows:\s*minmax\(180px, 35vh\) minmax\(0, 1fr\)/,
  );
  assert.match(styles, /\.review-queue-resizer\s*\{\s*display:\s*none/);
  assert.match(styles, /--review-queue-width/);
  assert.match(styles, /clamp\(\s*280px,[^;]*420px\s*\)/s);
  assert.match(styles, /aria-expanded="false"/);
  assert.match(styles, /\.review-candidate-card\.is-viewed/);
  assert.match(view, /const requestID = \+\+this\.refreshRequestID/);
  assert.doesNotMatch(
    view,
    /this\.allEntries\s*=\s*\[\.\.\.snapshot\.entries\]/,
  );
  assert.match(view, /this\.mergeSnapshot\(snapshot\)/);
  assert.match(view, /this\.tombstoneGenerations/);
  assert.match(
    view,
    /preserveDraft[\s\S]*this\.externalConflict = true[\s\S]*preserveWorkspace: true/,
  );
  assert.match(view, /errorGeneration < this\.highestSourceGeneration/);
  assert.match(view, /const blocksWorkspace = !this\.snapshotLoaded/);
  assert.match(
    view,
    /const actionBusy = this\.busy \|\| this\.decisionBusy;[\s\S]*editorInteraction\.reconfigure/,
  );
  assert.match(view, /groupFormulaReviewQueue\(this\.filteredEntries\)/);
  assert.match(view, /buildFormulaReviewDocumentOrdinals/);
  assert.match(view, /this\.documentOrdinals\.get\(entry\.id\)/);
  const domain = readFileSync("src/domain/formulaReview.ts", "utf8");
  assert.match(domain, /attachmentsByKey:\s*Map/);
  assert.match(domain, /pagesByIndex:\s*Map/);
  assert.match(view, /group\.attachments/);
  assert.match(view, /attachmentGroup\.pages/);
  assert.match(view, /const REVIEW_SEARCH_DEBOUNCE_MS = 120/);
  assert.match(view, /this\.scheduleReviewSearch\(\)/);
  assert.match(
    view,
    /event\.key !== "Escape"[\s\S]*this\.cancelReviewSearch\(\)[\s\S]*this\.searchQuery = ""/,
  );
  assert.match(view, /!this\.searchExpandsQueue/);
  assert.match(view, /const populateDocumentBody = \(\) =>/);
  assert.match(view, /const populateAttachmentBody = \(\) =>/);
  assert.match(view, /const populatePageList = \(\) =>/);
  assert.match(view, /shouldShowFormulaReviewLibraryName\(entries\)/);
  assert.match(
    view,
    /shouldShowFormulaReviewLibraryName\(\s*this\.filteredEntries/,
  );
  assert.match(view, /if \(showLibraryName\)/);
  assert.match(view, /library\.textContent = group\.libraryName/);
  assert.match(view, /setLocalizedText\(kind, "review-tree-document"\)/);
  assert.match(view, /setLocalizedText\(attachmentKind, "review-tree-pdf"\)/);
  assert.match(view, /review-queue-pdf-badge/);
  assert.match(
    view,
    /const hasSingleAttachment = group\.attachments\.length === 1/,
  );
  assert.match(view, /"is-single-attachment"/);
  assert.match(view, /"review-visually-hidden"/);
  assert.match(view, /setLocalizedText\(this\.elements\.sourceMeta/);
  assert.match(view, /className = "review-queue-row"/);
  assert.match(view, /row\.append\(checkbox\)/);
  assert.match(view, /row\.append\(button\)/);
  assert.match(view, /status === "unrecognized"/);
  assert.match(view, /button\.setAttribute\("aria-current", "true"\)/);
  assert.match(view, /filter\(\(item\) => !item\.closest\("\[hidden\]"\)\)/);
  assert.match(view, /const visibleButtons = this\.getVisibleQueueButtons\(\)/);
  assert.match(view, /visibleEntryIndex >= visibleButtons\.length - 1/);
  for (const id of [
    "status-filter",
    "document-filter",
    "queue-search",
    "queue-list",
    "formula-image",
    "copy-image",
    "queue-resizer",
    "candidate-select",
    "candidate-list",
    "review-history",
    "provider-profile",
    "latex-editor",
    "latex-preview",
    "save-draft",
    "reset-draft",
    "save-approve",
    "reject",
    "batch-approve",
    "batch-recognize",
    "cancel-recognition",
    "select-visible",
    "selection-count",
    "recognition-selection-title",
  ]) {
    assert.match(markup, new RegExp(`id="${id}"`));
  }
  assert.match(view, /review-formula-reference-missing/);
  assert.match(view, /receiveExternalUpdate/);
  assert.match(view, /patchVisibleExternalUpdate/);
  assert.match(view, /row\.replaceWith\(this\.createQueueItem\(updated\)\)/);
  assert.match(view, /prepareExternalFocus/);
  assert.match(view, /userExpandedAttachmentKeys\.add/);
  assert.match(view, /userExpandedPageKeys\.add/);
  assert.match(view, /dirty \? this\.editorText : undefined/);
  assert.match(view, /review-copy-dirty-warning/);
  assert.match(view, /summary\.representativeFailure/);
  assert.match(view, /review-batch-recognize-result-with-reason/);
  assert.match(view, /reason:\s*failure\.message/);

  const queueItemStart = view.indexOf("private createQueueItem(");
  const queueItemEnd = view.indexOf("private selectEntry(", queueItemStart);
  assert.ok(queueItemStart >= 0 && queueItemEnd > queueItemStart);
  const queueItemSource = view.slice(queueItemStart, queueItemEnd);
  assert.doesNotMatch(queueItemSource, /entry\.libraryName/);
  assert.doesNotMatch(queueItemSource, /entry\.documentTitle/);
  assert.doesNotMatch(queueItemSource, /aria-selected/);
  assert.doesNotMatch(queueItemSource, /latex\.title/);
  assert.match(queueItemSource, /button\.append\(heading, latex\)/);
});

test("copies the stored review PNG through the Zotero clipboard adapter", () => {
  const index = readFileSync(
    "src/services/formula/formulaReviewIndex.ts",
    "utf8",
  );
  const platform = readFileSync("src/platform/zotero/formulaReview.ts", "utf8");

  assert.match(index, /copyImage\(entryID: string\)/);
  assert.match(index, /platform\.copyImage\(bytes\)/);
  assert.match(platform, /createZoteroClipboardAdapter/);
  assert.match(platform, /clipboard\.copyPng\(image\)/);
  assert.doesNotMatch(platform, /_onCopyImage/);
});

test("checks current human approval before Reader LaTeX copy", () => {
  const controller = readFileSync(
    "src/features/reader/figureReaderController.ts",
    "utf8",
  );
  const panel = readFileSync(
    "src/features/reader/figureSidebarPanel.ts",
    "utf8",
  );

  assert.match(controller, /isFormulaCaseHumanApproved/);
  assert.match(controller, /onConfirmLatexCopy/);
  assert.match(panel, /review-copy-unapproved-warning/);
});

test("explains the two formula recognition paths in every runtime locale", () => {
  for (const locale of ["en-US", "it-IT", "ru-RU", "zh-CN"]) {
    const messages = readFileSync(`addon/locale/${locale}/addon.ftl`, "utf8");
    for (const messageID of [
      "review-batch-recognize",
      "review-request-first-recognition",
      "review-request-recognition",
    ]) {
      assert.match(
        messages,
        new RegExp(`^${messageID}\\s*=.*\\n\\s+\\.title\\s*=`, "m"),
        `${locale} must explain ${messageID}`,
      );
    }
  }
});

test("exposes a Reader status badge and review entry point", () => {
  const controller = readFileSync(
    "src/features/reader/figureReaderController.ts",
    "utf8",
  );
  const panel = readFileSync(
    "src/features/reader/figureSidebarPanel.ts",
    "utf8",
  );
  const styles = readFileSync(
    "addon/chrome/content/figure-sidebar.css",
    "utf8",
  );

  assert.match(controller, /getFormulaCaseStatuses/);
  assert.match(controller, /openFormulaReview/);
  assert.match(panel, /formulaforge-formula-status/);
  assert.match(panel, /sidebar-open-formula-review/);
  assert.match(styles, /\[data-status="approved"\]/);
  assert.match(styles, /\[data-status="stale"\]/);
});
