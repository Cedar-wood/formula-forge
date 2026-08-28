import { config, version } from "../../../package.json";
import {
  formatFileSize,
  RECOMMENDED_MODEL,
  shortHash,
} from "../../services/model/modelCatalog";
import {
  modelManager,
  type ModelValidation,
} from "../../services/model/modelManager";
import { isCancellationError } from "../../utils/cancellation";
import { getString } from "../../utils/locale";
import { getPref, setPref } from "../../utils/prefs";
import {
  FormulaProviderPreferencesController,
  type FormulaProviderPreferencesOptions,
} from "./formulaProviderPreferencesController";
import {
  StoragePreferencesController,
  type StoragePreferencesOptions,
} from "./storagePreferencesController";

let preferencePaneID: string | undefined;
const controllers = new WeakMap<Window, ModelPreferencesController>();

export interface PreferencesOptions
  extends FormulaProviderPreferencesOptions, StoragePreferencesOptions {
  openGallery(): void;
}

export async function registerPrefs(): Promise<void> {
  if (preferencePaneID) return;
  preferencePaneID = await Zotero.PreferencePanes.register({
    image: `chrome://${config.addonRef}/content/icons/favicon.png`,
    label: config.addonName,
    pluginID: config.addonID,
    src: rootURI + "chrome/content/preferences.xhtml",
  });
}

export function registerPrefsScripts(
  window: Window,
  options: PreferencesOptions,
): void {
  if (controllers.has(window)) return;
  const controller = new ModelPreferencesController(window, options);
  controllers.set(window, controller);
  controller.start();
}

class ModelPreferencesController {
  private readonly aboutVersion: Element;
  private closed = false;
  private readonly formulaProviders: FormulaProviderPreferencesController;
  private readonly openGalleryButton: Element;
  private readonly syncAnnotations: Element & { checked: boolean };
  private installController?: AbortController;
  private readonly revealButton: Element;
  private refreshToken = 0;
  private readonly restoreButton: Element;
  private readonly status: Element;
  private readonly statusRow: Element;
  private readonly storage: StoragePreferencesController;
  private readonly verifyButton: Element;

  constructor(
    private readonly window: Window,
    private readonly options: PreferencesOptions,
  ) {
    const doc = window.document;
    this.aboutVersion = requireElement(doc, "#about-version");
    this.formulaProviders = new FormulaProviderPreferencesController(
      window,
      options,
    );
    this.openGalleryButton = requireElement(doc, "#open-figure-gallery");
    this.syncAnnotations = requireElement(doc, "#sync-annotations");
    this.revealButton = requireElement(doc, "#reveal-model");
    this.restoreButton = requireElement(doc, "#restore-model");
    this.status = requireElement(doc, "#model-status");
    this.statusRow = requireElement(doc, "#model-status-row");
    this.storage = new StoragePreferencesController(window, options);
    this.verifyButton = requireElement(doc, "#verify-model");
  }

  public start(): void {
    this.aboutVersion.textContent = getString("preferences-about-version", {
      args: { version },
    });
    this.formulaProviders.start();
    this.storage.start();
    this.openGalleryButton.addEventListener("command", () => {
      this.options.openGallery();
    });
    this.restoreButton.addEventListener("command", () => {
      void this.prepareModel(true);
    });
    this.verifyButton.addEventListener("command", () => {
      void this.refresh(true);
    });
    this.revealButton.addEventListener("command", () => {
      void this.revealModel();
    });
    this.syncAnnotations.addEventListener("command", () => {
      setPref("syncAnnotations", this.syncAnnotations.checked);
    });
    this.window.addEventListener(
      "unload",
      () => {
        this.closed = true;
        this.refreshToken++;
        this.formulaProviders.dispose();
        this.installController?.abort();
      },
      { once: true },
    );
    this.syncAnnotations.checked = getPref("syncAnnotations") === true;
    this.resetRestoreLabel();
    void this.prepareModel(false);
  }

  private async prepareModel(force: boolean): Promise<void> {
    if (this.installController) {
      this.installController.abort();
      return;
    }

    const controller = new this.window.AbortController();
    this.installController = controller;
    this.refreshToken++;
    this.setBusy(true);
    this.restoreButton.setAttribute(
      "label",
      getString("preferences-cancel-install"),
    );
    this.setStatus("checking", getString("preferences-status-preparing"));
    try {
      const install = force
        ? modelManager.restoreRecommendedModel.bind(modelManager)
        : modelManager.ensureRecommendedModel.bind(modelManager);
      await install({
        onProgress: ({ loaded, percent, total }) => {
          if (this.closed) return;
          this.setStatus(
            "checking",
            getString("preferences-status-install-progress", {
              args: {
                loaded: formatFileSize(loaded),
                percent: percent === undefined ? "-" : Math.round(percent),
                total: total ? formatFileSize(total) : "-",
              },
            }),
          );
        },
        signal: controller.signal,
      });
      if (this.closed) return;
      await this.refresh(true);
    } catch (error) {
      if (this.closed) return;
      if (isCancellationError(error)) {
        this.setStatus(
          "checking",
          getString("preferences-status-install-cancelled"),
        );
      } else {
        this.setStatus(
          "invalid",
          getString("preferences-status-install-failed", {
            args: { message: toError(error).message },
          }),
        );
      }
    } finally {
      this.installController = undefined;
      if (!this.closed) {
        this.setBusy(false);
        this.resetRestoreLabel();
      }
    }
  }

  private async refresh(force = false): Promise<void> {
    const token = ++this.refreshToken;
    this.setStatus("checking", getString("preferences-status-checking"));
    try {
      const validation = await modelManager.validateConfiguredModel(force);
      if (this.closed || token !== this.refreshToken) return;
      this.renderValidation(validation);
    } catch (error) {
      if (this.closed || token !== this.refreshToken) return;
      this.setStatus(
        "invalid",
        getString("preferences-status-check-failed", {
          args: { message: toError(error).message },
        }),
      );
    }
  }

  private renderValidation(validation: ModelValidation): void {
    if (validation.state === "missing") {
      this.setStatusDetail(
        getString("preferences-model-expected", {
          args: {
            hash: shortHash(RECOMMENDED_MODEL.sha256),
            size: formatFileSize(RECOMMENDED_MODEL.size),
          },
        }),
      );
      this.setStatus("missing", getString("preferences-status-missing"));
      return;
    }

    if (validation.state === "invalid") {
      this.setStatusDetail(
        getString("preferences-model-invalid-details", {
          args: {
            hash: validation.actualHash
              ? shortHash(validation.actualHash)
              : getString("preferences-hash-not-computed"),
            size: formatFileSize(validation.size),
          },
        }),
      );
      this.setStatus("invalid", getString("preferences-status-invalid"));
      return;
    }

    const variantName = getString(validation.variant.labelKey);
    this.setStatusDetail(
      getString("preferences-model-valid-details", {
        args: {
          hash: shortHash(validation.hash),
          name: variantName,
          size: formatFileSize(validation.size),
        },
      }),
    );
    this.setStatus(
      "valid",
      getString("preferences-status-valid", { args: { name: variantName } }),
    );
  }

  private async revealModel(): Promise<void> {
    const path = modelManager.getConfiguredPath();
    if (await IOUtils.exists(path)) {
      await Zotero.File.reveal(path);
      return;
    }
    const directory = modelManager.getManagedDirectory();
    await IOUtils.makeDirectory(directory, {
      createAncestors: true,
      ignoreExisting: true,
    });
    await Zotero.File.reveal(directory);
  }

  private setBusy(busy: boolean): void {
    for (const element of [this.revealButton, this.verifyButton]) {
      element.toggleAttribute("disabled", busy);
    }
  }

  private setStatus(
    state: "checking" | "invalid" | "missing" | "valid",
    text: string,
  ): void {
    this.statusRow.setAttribute("data-state", state);
    this.status.textContent = text;
  }

  private setStatusDetail(text: string): void {
    this.statusRow.setAttribute("title", text);
    this.statusRow.setAttribute("tooltiptext", text);
  }

  private resetRestoreLabel(): void {
    this.restoreButton.setAttribute(
      "label",
      getString("preferences-restore-model"),
    );
  }
}

function requireElement<ElementType extends Element>(
  document: Document,
  selector: string,
): ElementType {
  const element = document.querySelector<ElementType>(selector);
  if (!element) throw new Error(`Missing preference element: ${selector}`);
  return element;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
