import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const markup = readFileSync("addon/chrome/content/preferences.xhtml", "utf8");
const zhLocale = readFileSync("addon/locale/zh-CN/preferences.ftl", "utf8");
const packageDetails = JSON.parse(readFileSync("package.json", "utf8")) as {
  version: string;
};
const script = readFileSync(
  "src/features/preferences/preferenceScript.ts",
  "utf8",
);
const formulaScript = readFileSync(
  "src/features/preferences/formulaProviderPreferencesController.ts",
  "utf8",
);
const storageScript = readFileSync(
  "src/features/preferences/storagePreferencesController.ts",
  "utf8",
);
const hooks = readFileSync("src/hooks.ts", "utf8");
const rootSelector = "#zotero-prefpane-__addonRef__";

test("shows model maintenance, annotation sync, and multi-provider formula preferences", () => {
  const styles = getInlineStyles();
  const helpIcon = getRule(`${rootSelector} .help-icon`);
  const helpIconSvg = getRule(`${rootSelector} .help-icon > svg`);
  const buttonRow = getRule(`${rootSelector} .button-row`);
  const adjacentButton = getRule(
    `${rootSelector} .button-row > .model-action-button + .model-action-button`,
  );
  const fieldRow = getRule(`${rootSelector} .field-row`);
  const galleryEntry = getRule(`${rootSelector} .interface-gallery-entry`);
  const galleryDescription = getRule(
    `${rootSelector} .interface-gallery-description`,
  );
  const galleryButton = getRule(`${rootSelector} #open-figure-gallery`);

  assert.doesNotMatch(markup, /id="model-path"/);
  assert.doesNotMatch(markup, /id="managed-model-path"/);
  assert.doesNotMatch(markup, /id="model-metadata"/);
  assert.doesNotMatch(markup, /id="duplicate-mode"/);
  assert.doesNotMatch(markup, /preferences-model-path/);
  assert.doesNotMatch(
    script,
    /pathInput|#model-path|storagePath|metadata|duplicateMode/,
  );
  assert.match(markup, /id="sync-annotations"[\s\S]*native="true"/);
  assert.match(markup, /id="formula-provider-api-key"[\s\S]*type="password"/);
  assert.match(markup, /id="verify-formula-provider"/);
  assert.match(
    markup,
    /id="formula-provider-profile"[\s\S]*id="new-formula-provider-profile"[\s\S]*id="delete-formula-provider-profile"/,
  );
  assert.match(markup, /value="openai-compatible"[\s\S]*value="anthropic"/);
  assert.match(
    markup,
    /id="verify-formula-provider"[\s\S]*class="help-icon api-key-help-icon"[\s\S]*data-l10n-id="preferences-formula-provider-security-help"/,
  );
  assert.doesNotMatch(markup, /siliconflow-api-key/);
  assert.match(markup, /id="auto-recognize-formula-row"[\s\S]*hidden="true"/);
  assert.match(markup, /id="recognize-existing-formulae"/);
  assert.match(markup, /id="existing-formula-status"[\s\S]*hidden="true"/);
  assert.match(formulaScript, /providers\.require\(profile\)/);
  assert.match(formulaScript, /adapter\.validateProfile/);
  assert.match(formulaScript, /recognizeExistingFormulae/);
  assert.match(formulaScript, /preferences-existing-formulae-progress/);
  assert.doesNotMatch(formulaScript, /setPref\("siliconFlowApiKey"/);
  assert.match(formulaScript, /toggleAttribute\("hidden", !valid\)/);
  assert.match(markup, /data-l10n-id="preferences-sync-annotations-help"/);
  assert.match(markup, /class="help-icon"[\s\S]*role="img"/);
  assert.match(markup, /<circle cx="12" cy="12" r="10"/);
  assert.match(markup, /<hbox class="button-row" align="center">/);
  assert.equal(countMatches(markup, /class="model-action-button"/g), 3);
  assert.doesNotMatch(markup, /model-button-slot|rel="stylesheet"/);
  assert.match(styles, /#zotero-prefpane-__addonRef__/);
  assert.doesNotMatch(markup, /vertical-gap/);
  assert.match(zhLocale, /\.tooltiptext\s*=/);
  assert.match(
    zhLocale,
    /preferences-formula-provider-security-help\s*=\s*\n\s+\.tooltiptext\s*=/,
  );
  assert.doesNotMatch(zhLocale, /\.title\s*=/);
  assert.doesNotMatch(script, /helpURL/);
  assert.match(helpIcon, /color\s*:\s*var\(--fill-secondary, #666\)/);
  assert.match(helpIcon, /cursor\s*:\s*help/);
  assert.match(helpIcon, /height\s*:\s*16px/);
  assert.match(helpIcon, /margin-inline-start\s*:\s*8px/);
  assert.match(helpIcon, /opacity\s*:\s*0\.65/);
  assert.match(helpIconSvg, /pointer-events\s*:\s*none/);
  assert.match(buttonRow, /display\s*:\s*flex/);
  assert.match(buttonRow, /margin-top\s*:\s*10px/);
  assert.match(adjacentButton, /margin-inline-start\s*:\s*8px/);
  assert.match(fieldRow, /margin-top\s*:\s*16px/);
  assert.match(galleryEntry, /align-items\s*:\s*center/);
  assert.match(galleryEntry, /display\s*:\s*flex/);
  assert.match(galleryEntry, /gap\s*:\s*10px/);
  assert.match(galleryDescription, /flex\s*:\s*0 1 auto/);
  assert.match(galleryDescription, /margin-top\s*:\s*0/);
  assert.match(galleryButton, /margin-inline-start\s*:\s*0/);
  assert.match(
    markup,
    /<vbox class="interface-entry">\s*<html:span\s+class="interface-entry-title"\s+data-l10n-id="preferences-interface-gallery-title"\s*\/>\s*<hbox class="interface-gallery-entry" align="center">[\s\S]*?preferences-interface-gallery-description[\s\S]*?id="open-figure-gallery"[\s\S]*?<\/hbox>\s*<\/vbox>/,
  );
});

test("groups preferences under interface, model, formula recognition, storage, and other headings", () => {
  assert.match(
    markup,
    /id="interface-preferences"[\s\S]*preferences-section-interface[\s\S]*preferences-interface-reader-description[\s\S]*preferences-interface-gallery-description[\s\S]*id="open-figure-gallery"[\s\S]*<\/groupbox>/,
  );
  assert.match(
    markup,
    /id="model-preferences"[\s\S]*preferences-section-model[\s\S]*id="model-status-row"[\s\S]*id="restore-model"[\s\S]*<\/groupbox>/,
  );
  assert.match(
    markup,
    /id="formula-recognition-preferences"[\s\S]*preferences-section-formula-recognition[\s\S]*id="formula-provider-profile"[\s\S]*id="formula-provider-api-key"[\s\S]*id="auto-recognize-formula-row"[\s\S]*<\/groupbox>/,
  );
  assert.match(
    markup,
    /id="storage-preferences"[\s\S]*preferences-section-storage[\s\S]*id="inspect-storage"[\s\S]*id="storage-inventory"[\s\S]*<\/groupbox>/,
  );
  assert.match(markup, /id="storage-diagnostics"/);
  assert.match(storageScript, /renderDiagnostics\(inventory\.diagnostics\)/);
  assert.match(storageScript, /preferences-storage-confirm-approved-target/);
  assert.match(storageScript, /approvedFormulaCount > 0/);
  assert.match(storageScript, /restoreRecycleOperation/);
  assert.match(storageScript, /purgeRecycleOperation/);
  assert.match(storageScript, /operation\.kind/);
  assert.match(storageScript, /operation\.resultCount/);
  assert.match(storageScript, /operation\.approvedFormulaCount/);
  assert.match(storageScript, /operation\.attachmentCount/);
  assert.match(storageScript, /\.storage-dynamic-action/);
  assert.match(storageScript, /\.storage-candidate-checkbox/);
  assert.match(
    markup,
    /id="other-preferences"[\s\S]*preferences-section-other[\s\S]*id="sync-annotations"[\s\S]*<\/groupbox>/,
  );
  assert.match(
    markup,
    /id="interface-preferences"[\s\S]*id="model-preferences"[\s\S]*id="formula-recognition-preferences"[\s\S]*id="storage-preferences"[\s\S]*id="other-preferences"[\s\S]*class="about-section"/,
  );
  assert.equal(countMatches(markup, /class="section-heading"/g), 5);
  assert.match(zhLocale, /preferences-section-interface = 界面/);
  assert.match(zhLocale, /preferences-section-model = 模型/);
  assert.match(zhLocale, /preferences-section-formula-recognition = 公式识别/);
  assert.match(zhLocale, /preferences-section-storage = 本地存储/);
  assert.match(zhLocale, /preferences-section-other = 其它/);
});

test("opens the existing figure gallery from preferences", () => {
  assert.match(
    script,
    /openGalleryButton\.addEventListener\("command", \(\) => \{[\s\S]*this\.options\.openGallery\(\)/,
  );
  assert.match(hooks, /openGallery: openFigureGallery/);
  assert.match(hooks, /galleryControllers\.get\(mainWindow\)/);
  assert.match(hooks, /controller\.open\(\)/);
  assert.match(hooks, /mainWindow\.focus\(\)/);
});

test("invalidates and cancels stale formula API work", () => {
  assert.match(
    formulaScript,
    /input\.addEventListener\("input", \(\) => this\.markDirty\(\)\)/,
  );
  assert.match(
    formulaScript,
    /adapter\.validateProfile\(\{[\s\S]*signal: controller\.signal/,
  );
  assert.match(formulaScript, /validationController\?\.abort\(\)/);
  assert.match(formulaScript, /existingFormulaController\?\.abort\(\)/);
});

test("shows explicit upstream attribution and the package version", () => {
  assert.match(markup, /class="about-section"/);
  assert.match(
    markup,
    /href="https:\/\/github\.com\/MuiseDestiny\/zotero-figure"/,
  );
  assert.match(markup, /data-l10n-id="preferences-about-upstream"/);
  assert.doesNotMatch(markup, /preferences-about-star/);
  assert.doesNotMatch(markup, /preferences-about-pro-plugins/);
  assert.match(markup, /id="about-version"/);
  assert.match(script, /import \{ config, version \} from/);
  assert.match(script, /preferences-about-version[\s\S]*args: \{ version \}/);
  assert.ok(packageDetails.version);
  assert.match(
    zhLocale,
    /preferences-about-upstream = 上游项目：Zotero Figure/,
  );
});

function getRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = getInlineStyles().match(
    new RegExp(`${escaped}\\s*\\{([^}]*)\\}`),
  );
  assert.ok(match, `Missing CSS rule for ${selector}`);
  return match[1];
}

function getInlineStyles(): string {
  const match = markup.match(/<html:style>([\s\S]*?)<\/html:style>/);
  assert.ok(match, "Preferences must define styles in an inline html:style");
  return match[1];
}

function countMatches(source: string, expression: RegExp): number {
  return source.match(expression)?.length ?? 0;
}
