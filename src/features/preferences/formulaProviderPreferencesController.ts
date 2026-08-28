import type { CredentialPersistence } from "../../domain/credentials";
import { FORMULA_FORGE_CREDENTIAL_REF_PREFIX } from "../../utils/persistenceNamespace";
import {
  createFormulaProviderConfiguration,
  type FormulaProviderConfiguration,
} from "../../services/formula/formulaProviderConfiguration";
import {
  FormulaLatexServiceError,
  FORMULA_REQUEST_TIMEOUT_MS,
} from "../../services/formula/formulaLatexService";
import { withFormulaCredentialMutation } from "../../services/formula/credentialMutation";
import type {
  FormulaLatexBatchDisclosure,
  FormulaLatexBatchProgress,
  FormulaLatexBatchSummary,
} from "../../services/formula/formulaLatexCoordinator";
import {
  ANTHROPIC_ADAPTER_ID,
  FORMULA_PROMPT_VERSION,
  FormulaProviderError,
  OPENAI_COMPATIBLE_ADAPTER_ID,
  type ProviderProfile,
} from "../../services/formula/providers";
import { isCancellationError } from "../../utils/cancellation";
import { getString } from "../../utils/locale";
import { getPref, setPref } from "../../utils/prefs";

const DEFAULT_ENDPOINTS: Record<string, string> = {
  [ANTHROPIC_ADAPTER_ID]: "https://api.anthropic.com/v1/messages",
  [OPENAI_COMPATIBLE_ADAPTER_ID]: "https://api.openai.com/v1/chat/completions",
};

let generatedProfileSequence = 0;

export interface FormulaProviderPreferencesOptions {
  formulaProviderConfiguration?: FormulaProviderConfiguration;
  recognizeExistingFormulae(
    onProgress: (progress: FormulaLatexBatchProgress) => void,
    signal?: AbortSignal,
    confirmRequests?: (
      disclosure: FormulaLatexBatchDisclosure,
    ) => boolean | Promise<boolean>,
  ): Promise<FormulaLatexBatchSummary>;
}

export class FormulaProviderPreferencesController {
  private readonly adapterSelect: HTMLSelectElement;
  private readonly apiKeyInput: HTMLInputElement;
  private readonly autoRecognizeFormula: Element & { checked: boolean };
  private readonly autoRecognizeFormulaRow: Element;
  private closed = false;
  private readonly configuration: FormulaProviderConfiguration;
  private draftProfileID = createProfileID();
  private readonly deleteProfileButton: Element;
  private deletingProfile = false;
  private readonly endpointInput: HTMLInputElement;
  private readonly existingFormulaButton: Element;
  private existingFormulaController?: AbortController;
  private readonly existingFormulaStatus: Element;
  private readonly modelInput: HTMLInputElement;
  private readonly nameInput: HTMLInputElement;
  private readonly newProfileButton: Element;
  private readonly profileSelect: HTMLSelectElement;
  private readonly status: Element;
  private validationController?: AbortController;
  private validationToken = 0;
  private readonly verifyButton: Element;

  constructor(
    private readonly window: Window,
    private readonly options: FormulaProviderPreferencesOptions,
  ) {
    const doc = window.document;
    this.configuration =
      options.formulaProviderConfiguration ??
      createFormulaProviderConfiguration();
    this.adapterSelect = requireElement(doc, "#formula-provider-adapter");
    this.apiKeyInput = requireElement(doc, "#formula-provider-api-key");
    this.autoRecognizeFormula = requireElement(doc, "#auto-recognize-formula");
    this.autoRecognizeFormulaRow = requireElement(
      doc,
      "#auto-recognize-formula-row",
    );
    this.deleteProfileButton = requireElement(
      doc,
      "#delete-formula-provider-profile",
    );
    this.endpointInput = requireElement(doc, "#formula-provider-endpoint");
    this.existingFormulaButton = requireElement(
      doc,
      "#recognize-existing-formulae",
    );
    this.existingFormulaStatus = requireElement(
      doc,
      "#existing-formula-status",
    );
    this.modelInput = requireElement(doc, "#formula-provider-model");
    this.nameInput = requireElement(doc, "#formula-provider-name");
    this.newProfileButton = requireElement(
      doc,
      "#new-formula-provider-profile",
    );
    this.profileSelect = requireElement(doc, "#formula-provider-profile");
    this.status = requireElement(doc, "#formula-provider-status");
    this.verifyButton = requireElement(doc, "#verify-formula-provider");
  }

  public start(): void {
    this.profileSelect.addEventListener("change", () => {
      void this.loadSelectedProfile();
    });
    this.newProfileButton.addEventListener("command", () => {
      this.startNewProfile();
    });
    this.deleteProfileButton.addEventListener("command", () => {
      void this.deleteSelectedProfile();
    });
    this.adapterSelect.addEventListener("change", () => {
      this.applyAdapterDefaults();
      this.markDirty();
    });
    for (const input of [
      this.apiKeyInput,
      this.endpointInput,
      this.modelInput,
      this.nameInput,
    ]) {
      input.addEventListener("input", () => this.markDirty());
    }
    this.verifyButton.addEventListener("command", () => {
      void this.verifyAndSave();
    });
    this.autoRecognizeFormula.addEventListener("command", () => {
      this.updateAutomaticRecognitionPreference();
    });
    this.existingFormulaButton.addEventListener("command", () => {
      void this.recognizeExistingFormulae();
    });
    this.autoRecognizeFormula.checked =
      getPref("autoRecognizeFormula") === true;
    void this.initialize();
  }

  public dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.validationToken++;
    this.validationController?.abort();
    this.existingFormulaController?.abort();
  }

  private async initialize(): Promise<void> {
    try {
      if (this.closed) return;
      await this.refreshProfileSelect();
    } catch (error) {
      if (this.closed) return;
      this.renderValidation(false, localizeFormulaProviderError(error));
    }
  }

  private async refreshProfileSelect(preferredID?: string): Promise<void> {
    const profiles = this.configuration.profiles.list();
    const activeID = this.configuration.profiles.getActive()?.id;
    const selectedID =
      preferredID && profiles.some(({ id }) => id === preferredID)
        ? preferredID
        : activeID && profiles.some(({ id }) => id === activeID)
          ? activeID
          : profiles[0]?.id;
    this.profileSelect.replaceChildren();
    for (const profile of profiles) {
      const option = this.window.document.createElement("option");
      option.value = profile.id;
      option.textContent = profile.displayName;
      this.profileSelect.append(option);
    }
    if (!selectedID) {
      this.startNewProfile();
      return;
    }
    this.profileSelect.value = selectedID;
    await this.renderProfile(
      this.configuration.profiles.get(selectedID) as ProviderProfile,
    );
  }

  private async loadSelectedProfile(): Promise<void> {
    this.cancelValidation();
    const profile = this.configuration.profiles.get(this.profileSelect.value);
    if (!profile) return;
    await this.renderProfile(profile);
  }

  private async renderProfile(profile: ProviderProfile): Promise<void> {
    this.adapterSelect.value = profile.adapterId;
    this.endpointInput.value = profile.endpoint;
    this.modelInput.value = profile.model;
    this.nameInput.value = profile.displayName;
    this.apiKeyInput.value = "";
    this.draftProfileID = profile.id;
    this.deleteProfileButton.removeAttribute("disabled");
    const persistence = await this.configuration.credentials.getPersistence(
      profile.credentialRef,
    );
    const hasCredential = persistence !== undefined;
    if (this.closed || this.draftProfileID !== profile.id) return;
    const valid =
      this.configuration.profiles.getActive()?.id === profile.id &&
      this.configuration.profiles.getValidatedProfileID() === profile.id &&
      hasCredential;
    this.renderValidation(valid, undefined, persistence);
  }

  private startNewProfile(): void {
    this.cancelValidation();
    this.profileSelect.value = "";
    this.draftProfileID = createProfileID();
    this.adapterSelect.value = OPENAI_COMPATIBLE_ADAPTER_ID;
    this.nameInput.value = "OpenAI-compatible";
    this.endpointInput.value = DEFAULT_ENDPOINTS[OPENAI_COMPATIBLE_ADAPTER_ID];
    this.modelInput.value = "";
    this.apiKeyInput.value = "";
    this.deleteProfileButton.setAttribute("disabled", "true");
    this.disableAutomaticRecognition();
    this.renderValidation(false);
  }

  private async deleteSelectedProfile(): Promise<void> {
    if (this.deletingProfile || this.validationController) return;
    const profile = this.configuration.profiles.get(this.profileSelect.value);
    if (!profile) return;
    this.cancelValidation();
    this.deletingProfile = true;
    this.setProfileMutationBusy(true);
    try {
      await withFormulaCredentialMutation(profile.credentialRef, async () => {
        await this.configuration.credentials.remove(profile.credentialRef);
        this.configuration.profiles.remove(profile.id);
      });
      this.disableAutomaticRecognition();
      await this.refreshProfileSelect();
    } catch (error) {
      this.renderValidation(false, localizeFormulaProviderError(error));
    } finally {
      this.deletingProfile = false;
      this.restoreProfileMutationControls();
    }
  }

  private applyAdapterDefaults(): void {
    const adapterID = this.adapterSelect.value;
    this.endpointInput.value = DEFAULT_ENDPOINTS[adapterID] ?? "";
    if (!this.nameInput.value.trim()) {
      this.nameInput.value =
        adapterID === ANTHROPIC_ADAPTER_ID ? "Anthropic" : "OpenAI-compatible";
    }
  }

  private markDirty(): void {
    this.cancelValidation();
    try {
      const active = this.configuration.profiles.getActive();
      if (active?.id === this.draftProfileID) {
        this.configuration.profiles.setValidated(undefined);
      }
    } catch {
      // The verification action will expose malformed profile storage.
    }
    this.disableAutomaticRecognition();
    this.renderValidation(false);
  }

  private async verifyAndSave(): Promise<void> {
    if (this.closed || this.deletingProfile) return;
    this.cancelValidation();
    const controller = new this.window.AbortController();
    this.validationController = controller;
    const token = ++this.validationToken;
    this.setProfileMutationBusy(true);
    this.status.setAttribute("data-state", "checking");
    this.status.textContent = getString("preferences-provider-status-checking");
    try {
      const profile = this.collectProfile();
      await withFormulaCredentialMutation(
        profile.credentialRef,
        async () => {
          const credential =
            this.apiKeyInput.value.trim() ||
            (await this.configuration.credentials.get(profile.credentialRef)) ||
            "";
          const adapter = this.configuration.providers.require(profile);
          await adapter.validateProfile({
            credential,
            profile,
            signal: controller.signal,
          });
          if (this.closed || token !== this.validationToken) return;

          // Persist non-secret metadata first. A crash or superseded window
          // may leave an invalid profile, but never an unowned credential.
          const previousProfile = this.configuration.profiles.get(profile.id);
          this.configuration.profiles.upsert(profile);
          let persistence: CredentialPersistence;
          try {
            persistence = await this.configuration.credentials.set(
              profile.credentialRef,
              credential,
            );
          } catch (error) {
            if (previousProfile) {
              this.configuration.profiles.upsert(previousProfile);
            } else {
              this.configuration.profiles.remove(profile.id);
            }
            throw error;
          }
          if (this.closed || token !== this.validationToken) return;
          this.configuration.profiles.setActive(profile.id);
          this.configuration.profiles.setValidated(profile.id);
          this.apiKeyInput.value = "";
          await this.refreshProfileSelect(profile.id);
          if (this.closed || token !== this.validationToken) return;
          this.renderValidation(true, undefined, persistence);
        },
        controller.signal,
      );
    } catch (error) {
      if (
        this.closed ||
        token !== this.validationToken ||
        isCancellationError(error)
      ) {
        return;
      }
      this.disableAutomaticRecognition();
      this.renderValidation(false, localizeFormulaProviderError(error));
    } finally {
      if (this.validationController === controller) {
        this.validationController = undefined;
      }
      if (!this.closed && !this.validationController) {
        this.restoreProfileMutationControls();
      }
    }
  }

  private collectProfile(): ProviderProfile {
    const existing = this.configuration.profiles.get(this.draftProfileID);
    return {
      adapterId: this.adapterSelect.value,
      concurrency: existing?.concurrency ?? 1,
      credentialRef:
        existing?.credentialRef ??
        `${FORMULA_FORGE_CREDENTIAL_REF_PREFIX}${this.draftProfileID}`,
      displayName: this.nameInput.value.trim(),
      endpoint: this.endpointInput.value.trim(),
      id: this.draftProfileID,
      model: this.modelInput.value.trim(),
      promptVersion: FORMULA_PROMPT_VERSION,
      roles: ["recognition", "review"],
      schemaVersion: 1,
      timeoutMs: existing?.timeoutMs ?? FORMULA_REQUEST_TIMEOUT_MS,
    };
  }

  private cancelValidation(): void {
    this.validationToken++;
    this.validationController?.abort();
    this.validationController = undefined;
  }

  private disableAutomaticRecognition(): void {
    setPref("autoRecognizeFormula", false);
    this.autoRecognizeFormula.checked = false;
    this.autoRecognizeFormulaRow.setAttribute("hidden", "true");
  }

  private restoreProfileMutationControls(): void {
    if (this.closed || this.deletingProfile || this.validationController) {
      return;
    }
    this.setProfileMutationBusy(false);
    if (this.configuration.profiles.get(this.profileSelect.value)) {
      this.deleteProfileButton.removeAttribute("disabled");
    } else {
      this.deleteProfileButton.setAttribute("disabled", "true");
    }
  }

  private setProfileMutationBusy(busy: boolean): void {
    for (const control of [
      this.adapterSelect,
      this.apiKeyInput,
      this.deleteProfileButton,
      this.endpointInput,
      this.modelInput,
      this.nameInput,
      this.newProfileButton,
      this.profileSelect,
      this.verifyButton,
    ]) {
      control.toggleAttribute("disabled", busy);
    }
  }

  private updateAutomaticRecognitionPreference(): void {
    if (!this.autoRecognizeFormula.checked) {
      setPref("autoRecognizeFormula", false);
      return;
    }
    const profile = this.configuration.profiles.getActive();
    const confirmed = this.window.confirm(
      getString("preferences-auto-recognize-confirm", {
        args: {
          model: profile?.model ?? "-",
          profile: profile?.displayName ?? "-",
        },
      }),
    );
    if (!confirmed) {
      this.autoRecognizeFormula.checked = false;
      setPref("autoRecognizeFormula", false);
      return;
    }
    setPref("autoRecognizeFormula", true);
  }

  private renderValidation(
    valid: boolean,
    error?: string,
    persistence?: CredentialPersistence,
  ): void {
    this.autoRecognizeFormulaRow.toggleAttribute("hidden", !valid);
    if (!valid) this.existingFormulaStatus.setAttribute("hidden", "true");
    this.status.setAttribute(
      "data-state",
      error ? "invalid" : valid ? "valid" : "idle",
    );
    this.status.textContent = error
      ? getString("preferences-provider-status-failed", {
          args: { message: error },
        })
      : valid
        ? getString(
            persistence === "session"
              ? "preferences-provider-status-valid-session"
              : "preferences-provider-status-valid-secure",
          )
        : "";
  }

  private async recognizeExistingFormulae(): Promise<void> {
    this.existingFormulaController?.abort();
    const controller = new this.window.AbortController();
    this.existingFormulaController = controller;
    this.existingFormulaButton.setAttribute("disabled", "true");
    this.setExistingFormulaStatus(
      "running",
      getString("preferences-existing-formulae-scanning"),
    );
    try {
      const summary = await this.options.recognizeExistingFormulae(
        (progress) => this.renderExistingFormulaProgress(progress),
        controller.signal,
        ({ total }) => {
          const profile = this.configuration.profiles.getActive();
          return this.window.confirm(
            getString("preferences-existing-formulae-confirm", {
              args: {
                count: total,
                model: profile?.model ?? "-",
                profile: profile?.displayName ?? "-",
              },
            }),
          );
        },
      );
      if (this.closed) return;
      this.setExistingFormulaStatus(
        summary.failed > 0 ? "failed" : "success",
        summary.total === 0
          ? getString("preferences-existing-formulae-empty")
          : getString("preferences-existing-formulae-complete", {
              args: {
                failed: summary.failed,
                succeeded: summary.succeeded,
                total: summary.total,
              },
            }),
      );
    } catch (error) {
      if (this.closed) return;
      if (isCancellationError(error)) {
        this.setExistingFormulaStatus(
          "idle",
          getString("preferences-existing-formulae-cancelled"),
        );
        return;
      }
      this.setExistingFormulaStatus(
        "failed",
        getString("preferences-existing-formulae-failed", {
          args: { message: localizeFormulaProviderError(error) },
        }),
      );
    } finally {
      if (this.existingFormulaController === controller) {
        this.existingFormulaController = undefined;
        if (!this.closed)
          this.existingFormulaButton.removeAttribute("disabled");
      }
    }
  }

  private renderExistingFormulaProgress(
    progress: FormulaLatexBatchProgress,
  ): void {
    if (this.closed) return;
    if (progress.phase === "scanning") {
      this.setExistingFormulaStatus(
        "running",
        getString("preferences-existing-formulae-scanning"),
      );
      return;
    }
    if (progress.total === 0) return;
    this.setExistingFormulaStatus(
      "running",
      getString("preferences-existing-formulae-progress", {
        args: {
          completed: progress.completed,
          failed: progress.failed,
          succeeded: progress.succeeded,
          total: progress.total,
        },
      }),
    );
  }

  private setExistingFormulaStatus(state: string, text: string): void {
    this.existingFormulaStatus.setAttribute("data-state", state);
    this.existingFormulaStatus.removeAttribute("hidden");
    this.existingFormulaStatus.textContent = text;
  }
}

function localizeFormulaProviderError(value: unknown): string {
  if (value instanceof FormulaProviderError) {
    switch (value.code) {
      case "missing-credential":
        return getString("error-formula-provider-key-missing");
      case "authentication":
        return getString("error-formula-provider-authentication");
      case "rate-limit":
        return getString("error-formula-provider-rate-limit");
      case "unavailable":
        return getString("error-formula-provider-unavailable");
      case "invalid-profile":
      case "unsupported-capability":
        return getString("error-formula-provider-profile");
      case "redirect-blocked":
        return getString("error-formula-provider-redirect");
      case "http":
        return getString("error-formula-provider-http", {
          args: { status: value.status ?? "-" },
        });
      case "network":
        return getString("error-formula-provider-network");
      case "timeout":
        return getString("error-formula-provider-timeout");
      case "content-filtered":
      case "invalid-response":
        return getString("error-formula-provider-response");
    }
  }
  if (value instanceof FormulaLatexServiceError) {
    switch (value.code) {
      case "missing-key":
        return getString("error-formula-provider-key-missing");
      case "http":
        return getString("error-formula-provider-http", {
          args: { status: value.status ?? "-" },
        });
      case "network":
        return getString("error-formula-provider-network");
      case "timeout":
        return getString("error-formula-provider-timeout");
      case "invalid-response":
        return getString("error-formula-provider-response");
    }
  }
  return getString("error-formula-api-failed");
}

function createProfileID(): string {
  generatedProfileSequence++;
  return `profile-${Date.now().toString(36)}-${generatedProfileSequence.toString(36)}`;
}

function requireElement<ElementType extends Element>(
  document: Document,
  selector: string,
): ElementType {
  const element = document.querySelector<ElementType>(selector);
  if (!element) throw new Error(`Missing preference element: ${selector}`);
  return element;
}
