import { build, transform } from "esbuild";
import { createHash } from "crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import path from "path";
import details from "../package.json" with { type: "json" };
import { esbuildOptions } from "./build.mjs";

const hasUpdateURL = isNonEmptyString(details.config.updateURL);
const hasUpdateLink = isNonEmptyString(details.config.updateLink);
if (!hasUpdateURL) {
  throw new Error(
    "Zotero 10 requires config.updateURL in the install manifest",
  );
}

const result = await build({
  ...esbuildOptions,
  logLevel: "warning",
  metafile: true,
  write: false,
});
if (!result.outputFiles?.length) {
  throw new Error("Build check did not produce an output bundle");
}

const requiredInputs = [
  "src/domain/figureGallery.ts",
  "src/domain/figureResultMaintenance.ts",
  "src/domain/galleryExport.ts",
  "src/domain/layout.ts",
  "src/domain/pdfCoordinates.ts",
  "src/domain/resultRegion.ts",
  "src/domain/figureResults.ts",
  "src/domain/formulaReview.ts",
  "src/features/library/figureBatchController.ts",
  "src/features/gallery/figureGalleryController.ts",
  "src/features/gallery/galleryFilters.ts",
  "src/features/gallery/galleryImageLoadCoordinator.ts",
  "src/features/gallery/figureGalleryView.ts",
  "src/features/gallery/galleryLibraryLoadCoordinator.ts",
  "src/features/preferences/storagePreferencesController.ts",
  "src/features/latex-editor/latexEditorView.ts",
  "src/features/review/formulaReviewController.ts",
  "src/features/review/formulaReviewView.ts",
  "src/features/reader/codeMirrorLatexEditor.ts",
  "src/features/reader/figureSidebarPanel.ts",
  "src/features/reader/imageLoadMonitor.ts",
  "src/features/reader/figureReaderController.ts",
  "src/platform/zotero/pdfTranslate.ts",
  "src/platform/zotero/figureGallery.ts",
  "src/platform/zotero/mainTab.ts",
  "src/platform/zotero/formulaReview.ts",
  "src/platform/zotero/galleryExport.ts",
  "src/platform/zotero/readerHostAdapter.ts",
  "src/platform/zotero/annotations.ts",
  "src/platform/zotero/attachmentFile.ts",
  "src/services/figureOutputService.ts",
  "src/services/formula/formulaLatexCoordinator.ts",
  "src/services/formula/formulaLatexService.ts",
  "src/services/formula/formulaReviewIndex.ts",
  "src/services/layout/layoutAnalyzer.ts",
  "src/services/results/figureResultStore.ts",
  "src/services/results/figureResultAttachmentLocks.ts",
  "src/services/results/figureGalleryIndex.ts",
  "src/services/results/figureResultMaintenanceService.ts",
  "src/services/results/galleryExportService.ts",
  "src/services/portable/storedZip.ts",
  "src/services/layout/workerPool.ts",
  "src/services/pdf/muPdfEngine.ts",
  "src/services/model/modelCatalog.ts",
  "src/services/model/modelManager.ts",
  "src/utils/cancellation.ts",
  "src/utils/renderLatex.ts",
];
const inputs = new Set(Object.keys(result.metafile?.inputs ?? {}));
for (const input of requiredInputs) {
  if (!inputs.has(input)) throw new Error(`Build graph is missing ${input}`);
}

const outputPaths = new Set(
  result.outputFiles.map(({ path }) => path.replaceAll("\\", "/")),
);
for (const output of [
  `/build/addon/chrome/content/gallery/gallery.js`,
  `/build/addon/chrome/content/latex-editor/latex-editor.js`,
  `/build/addon/chrome/content/review/formula-review.js`,
  `/build/addon/chrome/content/scripts/${details.config.addonRef}.js`,
]) {
  if (![...outputPaths].some((path) => path.endsWith(output))) {
    throw new Error(`Build check did not emit ${output}`);
  }
}

const requiredAssets = [
  "LICENSE",
  "UPSTREAM.md",
  "THIRD_PARTY_NOTICES.md",
  "SOURCE_CODE.md",
  "docs/MODEL_CARD.md",
  "model-manifest.json",
  "release/release-config.json",
  "release/versions/0.1.0-beta.10.json",
  "release/versions/0.1.0-beta.11.json",
  "release/versions/0.1.0-beta.12.json",
  "release/templates/windows-test-report-v1.json",
  "release/templates/windows-test-report-beta-minimum-v1.json",
  "addon/chrome/content/figure-sidebar.css",
  "addon/chrome/content/gallery/gallery.css",
  "addon/chrome/content/gallery/index.html",
  "addon/chrome/content/latex-editor/index.html",
  "addon/chrome/content/latex-editor/latex-editor.css",
  "addon/chrome/content/review/formula-review.css",
  "addon/chrome/content/review/index.html",
  "addon/chrome/content/models/darknoah99/DocLayout-YOLO-DocStructBench-onnx/config.json",
  "addon/chrome/content/models/darknoah99/DocLayout-YOLO-DocStructBench-onnx/preprocessor_config.json",
  "node_modules/@huggingface/transformers/dist/ort-wasm-simd-threaded.jsep.mjs",
  "node_modules/@huggingface/transformers/dist/ort-wasm-simd-threaded.jsep.wasm",
  "node_modules/@huggingface/transformers/dist/transformers.js",
  "node_modules/@codemirror/language/LICENSE",
  "node_modules/@codemirror/legacy-modes/LICENSE",
  "node_modules/codemirror/LICENSE",
  "node_modules/mupdf/dist/mupdf-wasm.js",
  "node_modules/mupdf/dist/mupdf-wasm.wasm",
  "node_modules/mupdf/dist/mupdf.js",
  "node_modules/katex/LICENSE",
  "node_modules/zotero-plugin-toolkit/LICENSE",
  "third_party/licenses/onnxruntime-MIT.txt",
];
for (const asset of requiredAssets) {
  if (!existsSync(asset))
    throw new Error(`Required asset is missing: ${asset}`);
}

validateZotero10Manifest("addon/manifest.json");
validatePluginIdentity();
const embeddedModel = validateModelManifest();
validateEmbeddedModel(embeddedModel);
validatePreferencesMarkup();
validateGalleryMarkup();
validateLatexEditorMarkup();
validateFormulaReviewMarkup();

await transform(readFileSync("addon/chrome/content/yolo-worker.js", "utf8"), {
  loader: "js",
  target: "firefox128",
});
await transform(readFileSync("addon/chrome/content/mupdf-worker.js", "utf8"), {
  loader: "js",
  target: "firefox128",
});
for (const key of [
  "addonID",
  "addonRef",
  "addonInstance",
  "addonName",
  "updateURL",
  "xpiFileName",
]) {
  if (!details.config[key])
    throw new Error(`package.json config.${key} is missing`);
}
const bundleBytes = result.outputFiles.reduce(
  (total, output) => total + output.contents.byteLength,
  0,
);
console.log(`Build check passed (${bundleBytes} bundle bytes)`);

function validateZotero10Manifest(file) {
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  const application = manifest.applications?.zotero;
  validateZotero10Application(application, file);
  if (application?.update_url !== "__updateURL__") {
    throw new Error(
      `${file} must expose the required __updateURL__ placeholder`,
    );
  }
}

function validatePluginIdentity() {
  const releaseConfig = JSON.parse(
    readFileSync("release/release-config.json", "utf8"),
  );
  const versionSpec = JSON.parse(
    readFileSync(`release/versions/${details.version}.json`, "utf8"),
  );
  if (details.name !== "formula-forge" || details.private !== true) {
    throw new Error("Root package must be private and named formula-forge");
  }
  if (details.engines?.node !== ">=22") {
    throw new Error("Root package must require Node >=22");
  }
  if (
    releaseConfig.canonicalNodeVersion !== "24.20.0" ||
    releaseConfig.compatibilityNodeVersion !== "22.23.2"
  ) {
    throw new Error("Release runtimes must be exact Node 24.20.0 and 22.23.2");
  }
  if (
    releaseConfig.releaseRecordRoot !== "../local-releases/formula-forge" ||
    releaseConfig.candidateDirectory !==
      "../local-releases/formula-forge/.candidates"
  ) {
    throw new Error(
      "Release and candidate records must remain outside the repository",
    );
  }
  if (
    releaseConfig.windowsReportTemplate !==
      "release/templates/windows-test-report-v1.json" ||
    releaseConfig.windowsReportTemplates?.["windows-full-matrix-v1"] !==
      releaseConfig.windowsReportTemplate ||
    releaseConfig.windowsReportTemplates?.[
      "beta-minimum-single-platform-v1"
    ] !== "release/templates/windows-test-report-beta-minimum-v1.json" ||
    versionSpec.version !== details.version
  ) {
    throw new Error(
      "Release metadata must resolve through versioned specs/templates",
    );
  }
  if (
    details.devDependencies?.["release-it"] ||
    details.scripts?.release?.includes("release-it")
  ) {
    throw new Error("release-it must not participate in local-only releases");
  }
  for (const script of [
    "release:scan-canary",
    "release:verify",
    "release:candidate",
    "release:bundle",
    "release:tag",
    "release:backup",
  ]) {
    if (!details.scripts?.[script])
      throw new Error(`package.json is missing ${script}`);
  }
  const expected = {
    addonID: "formulaforge@formula-forge.invalid",
    addonInstance: "FormulaForge",
    addonName: "Formula Forge",
    addonRef: "formulaforge",
    prefsPrefix: "extensions.zotero.formulaforge",
    updateURL: "https://formula-forge.invalid/update.json",
    xpiFileName: "formula-forge.xpi",
  };
  for (const [key, value] of Object.entries(expected)) {
    if (details.config[key] !== value) {
      throw new Error(`package.json config.${key} must be ${value}`);
    }
  }
  if (
    path.basename(details.config.xpiFileName) !== details.config.xpiFileName ||
    !details.config.xpiFileName.endsWith(".xpi")
  ) {
    throw new Error("config.xpiFileName must be a plain .xpi file name");
  }
  const updateURL = new URL(details.config.updateURL);
  if (
    updateURL.protocol !== "https:" ||
    updateURL.hostname !== "formula-forge.invalid" ||
    updateURL.pathname !== "/update.json"
  ) {
    throw new Error(
      "config.updateURL must remain the independent inert Formula Forge URL until a release channel exists",
    );
  }
  if (hasUpdateLink) {
    throw new Error(
      "config.updateLink must stay unset until Formula Forge publishes an independent XPI",
    );
  }
  const metadata = JSON.stringify(details);
  if (
    metadata.includes("MuiseDestiny/zotero-figure") ||
    metadata.includes("zoterofigure@polygon.org")
  ) {
    throw new Error("Formula Forge metadata must not reuse upstream identity");
  }
}

function validateZotero10Application(application, file) {
  if (
    application?.strict_min_version !== "10.0" ||
    application?.strict_max_version !== "10.0.*"
  ) {
    throw new Error(`${file} must support Zotero 10.0.* only`);
  }
}

function validateModelManifest() {
  const modelManifest = JSON.parse(readFileSync("model-manifest.json", "utf8"));
  const variants = modelManifest.variants;
  if (
    modelManifest.schemaVersion !== 1 ||
    !Array.isArray(variants) ||
    variants.length < 1
  ) {
    throw new Error("model-manifest.json has an unsupported structure");
  }
  const recommended = variants.find(
    ({ id }) => id === modelManifest.recommendedVariant,
  );
  if (!recommended) {
    throw new Error("Recommended model variant is missing from the manifest");
  }
  const ids = new Set();
  const fileNames = new Set();
  for (const variant of variants) {
    if (
      typeof variant.id !== "string" ||
      ids.has(variant.id) ||
      typeof variant.fileName !== "string" ||
      !variant.fileName.endsWith(".onnx") ||
      typeof variant.embeddedPath !== "string" ||
      !variant.embeddedPath.endsWith(`/${variant.fileName}`) ||
      fileNames.has(variant.fileName) ||
      !/^[a-f0-9]{64}$/.test(variant.sha256) ||
      !Number.isInteger(variant.size) ||
      variant.size < 1 ||
      typeof variant.quantized !== "boolean"
    ) {
      throw new Error(`Invalid model variant: ${variant.id ?? "unknown"}`);
    }
    ids.add(variant.id);
    fileNames.add(variant.fileName);
  }
  if (variants.length !== 1 || recommended.quantized !== true) {
    throw new Error("The embedded optimized Q8 model must be the only variant");
  }
  return recommended;
}

function validateEmbeddedModel(model) {
  const expectedPath = `addon/chrome/content/${model.embeddedPath}`;
  const onnxFiles = findFiles("addon").filter((file) => file.endsWith(".onnx"));
  if (onnxFiles.length !== 1 || onnxFiles[0] !== expectedPath) {
    throw new Error(
      `Plugin must embed exactly one model at ${expectedPath}: ${onnxFiles.join(", ")}`,
    );
  }
  const size = statSync(expectedPath).size;
  const sha256 = createHash("sha256")
    .update(readFileSync(expectedPath))
    .digest("hex");
  if (size !== model.size || sha256 !== model.sha256) {
    throw new Error(
      `Embedded model integrity mismatch: size=${size}, sha256=${sha256}`,
    );
  }
}

function validatePreferencesMarkup() {
  const markup = readFileSync("addon/chrome/content/preferences.xhtml", "utf8");
  for (const id of [
    "model-status",
    "model-status-row",
    "reveal-model",
    "restore-model",
    "sync-annotations",
    "verify-model",
  ]) {
    if (!markup.includes(`id="${id}"`)) {
      throw new Error(`Preferences markup is missing #${id}`);
    }
  }
  if (
    !markup.includes("<html:style>") ||
    !markup.includes(
      "#zotero-prefpane-__addonRef__ .button-row > .model-action-button + .model-action-button",
    ) ||
    !markup.includes('data-l10n-id="preferences-sync-annotations-help"') ||
    markup.includes('id="duplicate-mode"') ||
    markup.includes('id="model-path"') ||
    markup.includes('id="managed-model-path"') ||
    markup.includes('id="model-metadata"')
  ) {
    throw new Error(
      "Preferences must expose only model maintenance and annotation synchronization controls",
    );
  }
}

function validateGalleryMarkup() {
  const markup = readFileSync(
    "addon/chrome/content/gallery/index.html",
    "utf8",
  );
  for (const id of [
    "collection-filter",
    "document-filter",
    "gallery-grid",
    "keyword-filter",
    "type-filter",
    "year-filter",
  ]) {
    if (!markup.includes(`id="${id}"`)) {
      throw new Error(`Gallery markup is missing #${id}`);
    }
  }
  if (
    !markup.includes("chrome://zotero/content/include.js") ||
    !markup.includes('src="gallery.js?v=__buildTimestamp__"') ||
    !markup.includes('href="gallery.css?v=__buildTimestamp__"')
  ) {
    throw new Error("Gallery must load the Zotero bridge and local assets");
  }
}

function validateLatexEditorMarkup() {
  const markup = readFileSync(
    "addon/chrome/content/latex-editor/index.html",
    "utf8",
  );
  for (const id of [
    "latex-cancel",
    "latex-editor",
    "latex-preview",
    "latex-preview-error",
    "latex-save",
  ]) {
    if (!markup.includes(`id="${id}"`)) {
      throw new Error(`LaTeX editor markup is missing #${id}`);
    }
  }
  if (
    !markup.includes('src="latex-editor.js?v=__buildTimestamp__"') ||
    !markup.includes('href="latex-editor.css?v=__buildTimestamp__"')
  ) {
    throw new Error("LaTeX editor must load its bundled local assets");
  }
}

function validateFormulaReviewMarkup() {
  const markup = readFileSync("addon/chrome/content/review/index.html", "utf8");
  for (const id of [
    "candidate-select",
    "case-view",
    "formula-image",
    "latex-editor",
    "latex-preview",
    "queue-list",
    "reject",
    "save-approve",
    "status-filter",
  ]) {
    if (!markup.includes(`id="${id}"`)) {
      throw new Error(`Formula review markup is missing #${id}`);
    }
  }
  if (
    !markup.includes("chrome://zotero/content/include.js") ||
    !markup.includes('src="formula-review.js?v=__buildTimestamp__"') ||
    !markup.includes('href="formula-review.css?v=__buildTimestamp__"')
  ) {
    throw new Error(
      "Formula review must load the Zotero bridge and local assets",
    );
  }
}

function findFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = `${directory}/${entry.name}`;
    return entry.isDirectory() ? findFiles(entryPath) : [entryPath];
  });
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}
