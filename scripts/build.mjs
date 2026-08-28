import { build } from "esbuild";
import { createHash } from "crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import path from "path";
import { pathToFileURL } from "url";
import replaceInFile from "replace-in-file";
import { createDeterministicZip } from "./deterministic-zip.mjs";
import {
  getGitMetadata,
  getSourceDateEpoch,
  loadReleaseContext,
} from "./release-common.mjs";
import {
  Logger,
  clearFolder,
  copyFileSync,
  copyFolderRecursiveSync,
} from "./utils.mjs";

const { replaceInFileSync } = replaceInFile;
const BUILD_DIR = "build";
const releaseContext = loadReleaseContext();
const details = releaseContext.details;
const modelManifest = releaseContext.modelManifest;
const gitMetadata = getGitMetadata({ allowDirty: true });
const sourceDateEpoch = getSourceDateEpoch(gitMetadata);
const RUNTIME_DIST_FILES = [
  "ort-wasm-simd-threaded.jsep.mjs",
  "ort-wasm-simd-threaded.jsep.wasm",
  "transformers.js",
];
const MUPDF_DIST_FILES = ["mupdf-wasm.js", "mupdf-wasm.wasm", "mupdf.js"];
const EMBEDDED_MODEL = modelManifest.variants.find(
  ({ id }) => id === modelManifest.recommendedVariant,
);
if (!EMBEDDED_MODEL) throw new Error("Recommended embedded model is missing");
const EMBEDDED_MODEL_PATH = path.join(
  "addon/chrome/content",
  EMBEDDED_MODEL.embeddedPath,
);
const GENERATED_TRANSFORMERS_PATH = path.resolve(
  "addon/chrome/content/transformers",
);

process.env.NODE_ENV =
  process.argv[2] === "production" ? "production" : "development";

const { author, description, version, config } = details;
const hasUpdateURL = isNonEmptyString(config.updateURL);
const hasUpdateLink = isNonEmptyString(config.updateLink);
if (!hasUpdateURL) {
  throw new Error(
    "Zotero 10 requires config.updateURL in the install manifest",
  );
}
if (hasUpdateLink) {
  throw new Error(
    "Formula Forge releases are manual-only; config.updateLink must stay unset",
  );
}
const resolvedUpdateURL = config.updateURL;
const buildIdentifier =
  process.env.NODE_ENV === "production"
    ? createHash("sha256")
        .update(`${version}\0${gitMetadata.commit}\0${gitMetadata.tree}`)
        .digest("hex")
        .slice(0, 16)
    : createHash("sha256")
        .update(
          `${version}\0${gitMetadata.commit}\0${gitMetadata.tree}\0development`,
        )
        .digest("hex")
        .slice(0, 16);

export const esbuildOptions = {
  bundle: true,
  define: {
    __env__: `"${process.env.NODE_ENV}"`,
    __pluginIconDataURL__: JSON.stringify(
      `data:image/png;base64,${readFileSync(
        "addon/chrome/content/icons/favicon.png",
      ).toString("base64")}`,
    ),
  },
  entryPoints: {
    "gallery/gallery": "src/features/gallery/figureGalleryView.ts",
    "latex-editor/latex-editor": "src/features/latex-editor/latexEditorView.ts",
    "review/formula-review": "src/features/review/formulaReviewView.ts",
    [`scripts/${config.addonRef}`]: "src/index.ts",
  },
  outdir: path.join(BUILD_DIR, "addon/chrome/content"),
  sourcemap: process.env.NODE_ENV === "development" ? "inline" : false,
  target: "firefox128",
};

export async function main() {
  const startedAt = performance.now();
  Logger.info(
    `[Build] dir=${BUILD_DIR}, version=${version}, source=${gitMetadata.commit.slice(0, 12)}, env=${process.env.NODE_ENV}`,
  );

  validateSourceAssets();
  clearFolder(BUILD_DIR);
  copyFolderRecursiveSync("addon", BUILD_DIR, {
    filter: (source) => path.resolve(source) !== GENERATED_TRANSFORMERS_PATH,
  });
  removeBuildNoise(path.join(BUILD_DIR, "addon"));
  removeLegacyAssets();
  prepareRuntimeAssets();
  prepareReleaseAssets();
  replacePlaceholders();
  prepareLocaleFiles();

  Logger.debug("[Build] Bundling plugin source");
  await build(esbuildOptions);

  if (process.env.NODE_ENV === "production") {
    Logger.debug("[Build] Packing XPI");
    const packed = createDeterministicZip({
      epochSeconds: sourceDateEpoch,
      outputFile: path.join(BUILD_DIR, config.xpiFileName),
      sourceDirectory: path.join(BUILD_DIR, "addon"),
    });
    Logger.debug(
      `[Build] Packed ${packed.entries} deterministic entries (${packed.size} bytes)`,
    );
  }

  Logger.info(
    `[Build] Finished in ${(performance.now() - startedAt) / 1_000} s`,
  );
}

function validateSourceAssets() {
  const requiredFiles = [
    "addon/bootstrap.js",
    "addon/chrome/content/gallery/gallery.css",
    "addon/chrome/content/gallery/index.html",
    "addon/chrome/content/latex-editor/index.html",
    "addon/chrome/content/latex-editor/latex-editor.css",
    "addon/chrome/content/review/formula-review.css",
    "addon/chrome/content/review/index.html",
    "addon/chrome/content/preferences.xhtml",
    "addon/chrome/content/mupdf-worker.js",
    "addon/chrome/content/yolo-worker.js",
    EMBEDDED_MODEL_PATH,
    "addon/chrome/content/models/darknoah99/DocLayout-YOLO-DocStructBench-onnx/config.json",
    "addon/chrome/content/models/darknoah99/DocLayout-YOLO-DocStructBench-onnx/preprocessor_config.json",
    "addon/manifest.json",
    "LICENSE",
    "UPSTREAM.md",
    "THIRD_PARTY_NOTICES.md",
    "SOURCE_CODE.md",
    "docs/MODEL_CARD.md",
    "model-manifest.json",
    "release/release-config.json",
    releaseContext.specFile,
    "src/features/gallery/figureGalleryView.ts",
    "src/features/latex-editor/latexEditorView.ts",
    "src/features/review/formulaReviewView.ts",
    "node_modules/@codemirror/language/LICENSE",
    "node_modules/@codemirror/legacy-modes/LICENSE",
    "node_modules/@codemirror/state/LICENSE",
    "node_modules/@huggingface/transformers/LICENSE",
    "node_modules/codemirror/LICENSE",
    "node_modules/mupdf/LICENSE",
    "node_modules/katex/LICENSE",
    "node_modules/zotero-plugin-toolkit/LICENSE",
    "third_party/licenses/onnxruntime-MIT.txt",
    ...MUPDF_DIST_FILES.map((file) => `node_modules/mupdf/dist/${file}`),
    ...RUNTIME_DIST_FILES.map(
      (file) => `node_modules/@huggingface/transformers/dist/${file}`,
    ),
  ];
  const missing = requiredFiles.filter((file) => !existsSync(file));
  if (missing.length > 0) {
    throw new Error(`Missing required build assets:\n${missing.join("\n")}`);
  }
  if (
    !isNonEmptyString(config.xpiFileName) ||
    path.basename(config.xpiFileName) !== config.xpiFileName ||
    !config.xpiFileName.endsWith(".xpi")
  ) {
    throw new Error("config.xpiFileName must be a plain .xpi file name");
  }
  const size = statSync(EMBEDDED_MODEL_PATH).size;
  const sha256 = createHash("sha256")
    .update(readFileSync(EMBEDDED_MODEL_PATH))
    .digest("hex");
  if (size !== EMBEDDED_MODEL.size || sha256 !== EMBEDDED_MODEL.sha256) {
    throw new Error(
      `Embedded model integrity mismatch: size=${size}, sha256=${sha256}`,
    );
  }
}

function prepareReleaseAssets() {
  const addonRoot = path.join(BUILD_DIR, "addon");
  for (const [source, target] of [
    ["LICENSE", "LICENSE"],
    ["UPSTREAM.md", "UPSTREAM.md"],
    ["THIRD_PARTY_NOTICES.md", "THIRD_PARTY_NOTICES.md"],
    ["SOURCE_CODE.md", "SOURCE_CODE.md"],
    ["docs/MODEL_CARD.md", "MODEL_CARD.md"],
    ["model-manifest.json", "model-manifest.json"],
  ]) {
    copyFileSync(source, path.join(addonRoot, target));
  }
  writeFileSync(
    path.join(addonRoot, "formula-forge-build.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        packageName: details.name,
        version,
        addonID: config.addonID,
        addonName: config.addonName,
        sourceCommit: gitMetadata.commit,
        sourceTree: gitMetadata.tree,
        sourceDateEpoch,
        dirty: gitMetadata.dirty,
        nodeVersion: process.versions.node,
        canonicalNodeVersion: releaseContext.config.canonicalNodeVersion,
        compatibilityNodeVersion:
          releaseContext.config.compatibilityNodeVersion,
        compatibility: {
          zoteroMinVersion: releaseContext.config.zoteroMinVersion,
          zoteroMaxVersion: releaseContext.config.zoteroMaxVersion,
          releaseChannel: releaseContext.spec.channel,
        },
        distribution: {
          updatePolicy: releaseContext.config.updatePolicy,
          updateURL: config.updateURL,
        },
        archive: {
          format: "zip",
          compression: "deflate-raw-level-9-or-store",
          zlibVersion: process.versions.zlib,
        },
        model: {
          id: EMBEDDED_MODEL.id,
          fileName: EMBEDDED_MODEL.fileName,
          sha256: EMBEDDED_MODEL.sha256,
          size: EMBEDDED_MODEL.size,
          sourceRevision: modelManifest.sourceRevision,
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

function prepareRuntimeAssets() {
  const target = path.join(BUILD_DIR, "addon/chrome/content/transformers");
  const targetDist = path.join(target, "dist");
  clearFolder(target);
  mkdirSync(targetDist, { recursive: true });

  copyFileSync("node_modules/@huggingface/transformers/LICENSE", target);
  for (const file of RUNTIME_DIST_FILES) {
    copyFileSync(
      path.join("node_modules/@huggingface/transformers/dist", file),
      targetDist,
    );
  }

  const mupdfTarget = path.join(BUILD_DIR, "addon/chrome/content/mupdf");
  clearFolder(mupdfTarget);
  copyFileSync("node_modules/mupdf/LICENSE", mupdfTarget);
  for (const file of MUPDF_DIST_FILES) {
    copyFileSync(path.join("node_modules/mupdf/dist", file), mupdfTarget);
  }

  const katexTarget = path.join(BUILD_DIR, "addon/chrome/content/katex");
  clearFolder(katexTarget);
  copyFileSync("node_modules/katex/LICENSE", katexTarget);

  const codeMirrorTarget = path.join(
    BUILD_DIR,
    "addon/chrome/content/codemirror",
  );
  clearFolder(codeMirrorTarget);
  copyFileSync(
    "node_modules/codemirror/LICENSE",
    path.join(codeMirrorTarget, "codemirror-LICENSE"),
  );
  copyFileSync(
    "node_modules/@codemirror/language/LICENSE",
    path.join(codeMirrorTarget, "language-LICENSE"),
  );
  copyFileSync(
    "node_modules/@codemirror/legacy-modes/LICENSE",
    path.join(codeMirrorTarget, "legacy-modes-LICENSE"),
  );
  copyFileSync(
    "node_modules/@codemirror/state/LICENSE",
    path.join(codeMirrorTarget, "state-LICENSE"),
  );

  const thirdPartyTarget = path.join(
    BUILD_DIR,
    "addon/chrome/content/third-party",
  );
  clearFolder(thirdPartyTarget);
  copyFileSync(
    "third_party/licenses/onnxruntime-MIT.txt",
    path.join(thirdPartyTarget, "onnxruntime-LICENSE"),
  );
  copyFileSync(
    "node_modules/zotero-plugin-toolkit/LICENSE",
    path.join(thirdPartyTarget, "zotero-plugin-toolkit-LICENSE"),
  );
}

function removeLegacyAssets() {
  for (const file of ["chrome.manifest", "install.rdf"]) {
    rmSync(path.join(BUILD_DIR, "addon", file), { force: true });
  }

  const localesPath = path.join(BUILD_DIR, "addon/locale");
  for (const locale of readdirSync(localesPath, { withFileTypes: true })) {
    if (!locale.isDirectory()) continue;
    const localePath = path.join(localesPath, locale.name);
    for (const file of readdirSync(localePath, { withFileTypes: true })) {
      if (file.isFile() && !file.name.endsWith(".ftl")) {
        rmSync(path.join(localePath, file.name), { force: true });
      }
    }
  }
}

function replacePlaceholders() {
  const replacements = {
    author,
    buildTimestamp: buildIdentifier,
    buildVersion: version,
    description,
    ...config,
  };

  replaceInFileSync({
    countMatches: true,
    files: [
      `${BUILD_DIR}/addon/**/*.css`,
      `${BUILD_DIR}/addon/**/*.html`,
      `${BUILD_DIR}/addon/**/*.js`,
      `${BUILD_DIR}/addon/**/*.json`,
      `${BUILD_DIR}/addon/**/*.manifest`,
      `${BUILD_DIR}/addon/**/*.rdf`,
      `${BUILD_DIR}/addon/**/*.xhtml`,
    ],
    from: Object.keys(replacements).map((key) => new RegExp(`__${key}__`, "g")),
    to: Object.values(replacements),
  });
  validateBuiltManifest();
}

function validateBuiltManifest() {
  const file = path.join(BUILD_DIR, "addon/manifest.json");
  const raw = readFileSync(file, "utf8");
  if (/__[A-Za-z][A-Za-z0-9]*__/.test(raw)) {
    throw new Error(`${file} contains an unresolved build placeholder`);
  }
  const manifest = JSON.parse(raw);
  const application = manifest.applications?.zotero;
  const expected = {
    id: config.addonID,
    max: "10.0.*",
    min: "10.0",
    name: config.addonName,
    updateURL: resolvedUpdateURL,
    version,
  };
  const actual = {
    id: application?.id,
    max: application?.strict_max_version,
    min: application?.strict_min_version,
    name: manifest.name,
    updateURL: application?.update_url,
    version: manifest.version,
  };
  for (const [key, value] of Object.entries(expected)) {
    if (actual[key] !== value) {
      throw new Error(
        `${file} ${key} must be ${JSON.stringify(value)}, got ${JSON.stringify(actual[key])}`,
      );
    }
  }
}

function prepareLocaleFiles() {
  const messagesInMarkup = new Set();
  replaceInFileSync({
    files: [`${BUILD_DIR}/addon/**/*.html`, `${BUILD_DIR}/addon/**/*.xhtml`],
    processor: (input) =>
      input.replace(/(data-l10n-id)="(\S*)"/g, (_, attribute, message) => {
        messagesInMarkup.add(message);
        return `${attribute}="${config.addonRef}-${message}"`;
      }),
  });

  const localesPath = path.join(BUILD_DIR, "addon/locale");
  const localeNames = readdirSync(localesPath, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);

  for (const localeName of localeNames) {
    const localePath = path.join(localesPath, localeName);
    const fluentFiles = readdirSync(localePath, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ftl"))
      .map((entry) => entry.name);

    for (const file of fluentFiles) {
      renameSync(
        path.join(localePath, file),
        path.join(localePath, `${config.addonRef}-${file}`),
      );
    }

    const localizedMessages = new Set();
    for (const file of fluentFiles) {
      const builtFile = path.join(localePath, `${config.addonRef}-${file}`);
      const localized = readFileSync(builtFile, "utf8")
        .split("\n")
        .map((line) => {
          const match = line.match(/^([a-zA-Z]\S*)([ ]*=[ ]*)(.*)$/);
          if (!match) return line;
          localizedMessages.add(match[1]);
          return `${config.addonRef}-${line}`;
        })
        .join("\n");
      writeFileSync(builtFile, localized, "utf8");
    }

    const missing = [...messagesInMarkup].filter(
      (message) => !localizedMessages.has(message),
    );
    if (missing.length > 0) {
      throw new Error(
        `Locale ${localeName} is missing markup messages: ${missing.join(", ")}`,
      );
    }
  }
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function removeBuildNoise(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.name === ".DS_Store") {
      rmSync(entryPath, { force: true });
    } else if (entry.isDirectory()) {
      removeBuildNoise(entryPath);
    }
  }
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  main().catch((error) => {
    Logger.error(error);
    process.exitCode = 1;
  });
}
