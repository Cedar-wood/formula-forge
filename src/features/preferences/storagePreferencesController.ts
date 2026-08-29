import type {
  CleanupReport,
  FigureResultMaintenanceTarget,
  StorageDiagnostic,
  StorageInventory,
  StorageMaintenanceCandidate,
} from "../../domain/figureResultMaintenance";
import {
  FIGURE_RESULT_RECYCLE_RETENTION_MS,
  type FigureResultMaintenanceService,
} from "../../services/results/figureResultMaintenanceService";
import { formatFileSize } from "../../services/model/modelCatalog";
import { isCancellationError } from "../../utils/cancellation";
import { getString } from "../../utils/locale";

const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";

export interface StoragePreferencesOptions {
  storageMaintenance: Pick<
    FigureResultMaintenanceService,
    | "emptyRecycleBin"
    | "inspect"
    | "previewQuarantineAttachments"
    | "purgeRecycleOperation"
    | "quarantine"
    | "quarantineAttachments"
    | "restoreRecycleOperation"
    | "revealStorage"
  >;
}

export class StoragePreferencesController {
  private busy = false;
  private readonly cancelButton: HTMLButtonElement;
  private closed = false;
  private readonly diagnostics: HTMLElement;
  private readonly documents: HTMLElement;
  private readonly emptyRecycleBinButton: HTMLButtonElement;
  private inspectionController?: AbortController;
  private inventory?: StorageInventory;
  private readonly inventoryContainer: HTMLElement;
  private readonly inspectButton: HTMLButtonElement;
  private readonly maintenanceCandidates: HTMLElement;
  private readonly quarantineCandidatesButton: HTMLButtonElement;
  private readonly recycleBin: HTMLElement;
  private readonly revealButton: HTMLButtonElement;
  private readonly status: HTMLElement;
  private readonly summary: HTMLElement;

  constructor(
    private readonly window: Window,
    private readonly options: StoragePreferencesOptions,
  ) {
    const document = window.document;
    this.cancelButton = requireElement(document, "#cancel-storage-inspection");
    this.diagnostics = requireElement(document, "#storage-diagnostics");
    this.documents = requireElement(document, "#storage-documents");
    this.emptyRecycleBinButton = requireElement(
      document,
      "#empty-storage-recycle-bin",
    );
    this.inventoryContainer = requireElement(document, "#storage-inventory");
    this.inspectButton = requireElement(document, "#inspect-storage");
    this.maintenanceCandidates = requireElement(
      document,
      "#storage-candidates",
    );
    this.quarantineCandidatesButton = requireElement(
      document,
      "#quarantine-storage-candidates",
    );
    this.recycleBin = requireElement(document, "#storage-recycle-bin");
    this.revealButton = requireElement(document, "#reveal-storage");
    this.status = requireElement(document, "#storage-status");
    this.summary = requireElement(document, "#storage-summary");
  }

  public start(): void {
    this.summary.textContent = getString("preferences-storage-not-scanned");
    this.inspectButton.addEventListener("click", () => void this.inspect());
    this.cancelButton.addEventListener("click", () =>
      this.inspectionController?.abort(),
    );
    this.revealButton.addEventListener(
      "click",
      () =>
        void this.runAction(() =>
          this.options.storageMaintenance.revealStorage(),
        ),
    );
    this.quarantineCandidatesButton.addEventListener(
      "click",
      () => void this.quarantineSelectedCandidates(),
    );
    this.emptyRecycleBinButton.addEventListener(
      "click",
      () => void this.emptyRecycleBin(),
    );
    this.window.addEventListener(
      "unload",
      () => {
        this.closed = true;
        this.inspectionController?.abort();
      },
      { once: true },
    );
  }

  private async inspect(): Promise<void> {
    if (this.inspectionController || this.busy) return;
    const controller = new this.window.AbortController();
    this.inspectionController = controller;
    this.setBusy(true);
    this.setStatus("idle", getString("preferences-storage-scanning"));
    try {
      const inventory = await this.options.storageMaintenance.inspect(
        controller.signal,
      );
      if (this.closed || controller.signal.aborted) return;
      this.inventory = inventory;
      this.renderInventory(inventory);
      this.setStatus(
        "success",
        getString("preferences-storage-scan-complete", {
          args: { time: new Date(inventory.scannedAt).toLocaleString() },
        }),
      );
    } catch (error) {
      if (this.closed) return;
      if (controller.signal.aborted || isCancellationError(error)) {
        this.setStatus("idle", getString("preferences-storage-cancelled"));
      } else {
        this.setStatus(
          "error",
          getString("preferences-storage-failed", {
            args: { error: toError(error).message },
          }),
        );
      }
    } finally {
      if (this.inspectionController === controller) {
        this.inspectionController = undefined;
        if (!this.closed) this.setBusy(false);
      }
    }
  }

  private renderInventory(inventory: StorageInventory): void {
    this.inventoryContainer.hidden = false;
    this.summary.textContent = getString("preferences-storage-summary", {
      args: {
        attachments: inventory.attachmentCount,
        cases: inventory.formulaCaseCount,
        documents: inventory.documentCount,
        png: inventory.pngCount,
        recycle: formatFileSize(inventory.recycleBytes),
        results: inventory.resultCount,
        total: formatFileSize(inventory.totalBytes),
      },
    });
    this.renderDocuments(inventory);
    this.renderCandidates(inventory);
    this.renderDiagnostics(inventory.diagnostics);
    this.renderRecycleBin(inventory);
  }

  private renderDocuments(inventory: StorageInventory): void {
    this.documents.replaceChildren();
    for (const library of inventory.libraries) {
      const libraryRow = this.createRow(
        getString("preferences-storage-library", {
          args: { library: library.libraryID },
        }),
        this.formatUsage(library),
        "storage-library-row",
      );
      this.documents.append(libraryRow);
      for (const documentInventory of library.documents) {
        const documentTarget: FigureResultMaintenanceTarget = {
          documentItemKey: documentInventory.documentItemKey,
          libraryID: library.libraryID,
        };
        this.documents.append(
          this.createRemovableRow(
            documentInventory.documentTitle,
            this.formatUsage(documentInventory),
            documentTarget,
            "storage-document-row",
          ),
        );
        for (const attachment of documentInventory.attachments) {
          const attachmentTarget: FigureResultMaintenanceTarget = {
            attachmentKey: attachment.attachmentKey,
            libraryID: library.libraryID,
          };
          this.documents.append(
            this.createRemovableRow(
              attachment.attachmentTitle,
              this.formatUsage(attachment),
              attachmentTarget,
              "storage-attachment-row",
            ),
          );
        }
      }
    }
    if (!this.documents.childElementCount) this.appendEmpty(this.documents);
  }

  private createRemovableRow(
    title: string,
    meta: string,
    target: FigureResultMaintenanceTarget,
    className: string,
  ): HTMLElement {
    const button = this.html("button");
    button.type = "button";
    button.className = "storage-dynamic-action";
    button.disabled = this.busy;
    button.textContent = getString("preferences-storage-move-to-recycle");
    button.addEventListener(
      "click",
      () => void this.quarantineTarget(target, title),
    );
    return this.createRow(title, meta, className, button);
  }

  private renderCandidates(inventory: StorageInventory): void {
    this.maintenanceCandidates.replaceChildren();
    for (const candidate of inventory.candidates) {
      this.maintenanceCandidates.append(this.createCandidateRow(candidate));
    }
    if (!inventory.candidates.length) {
      this.appendEmpty(this.maintenanceCandidates);
    }
    this.quarantineCandidatesButton.disabled =
      this.busy || !inventory.candidates.length;
  }

  private createCandidateRow(
    candidate: StorageMaintenanceCandidate,
  ): HTMLElement {
    const checkbox = this.html("input");
    checkbox.type = "checkbox";
    checkbox.value = candidate.id;
    checkbox.className = "storage-candidate-checkbox";
    checkbox.disabled = this.busy;
    const label = this.html("label");
    label.className = "storage-candidate-label";
    const text = this.html("span");
    text.className = "storage-row-main";
    text.append(
      this.text(candidate.relativePath),
      this.meta(
        `${candidate.kind} · ${formatFileSize(candidate.bytes)} · ${new Date(candidate.lastModified).toLocaleString()}`,
      ),
    );
    label.append(checkbox, text);
    const row = this.html("div");
    row.className = "storage-row";
    row.append(label);
    return row;
  }

  private renderRecycleBin(inventory: StorageInventory): void {
    this.recycleBin.replaceChildren();
    for (const operation of inventory.recycleBin.operations) {
      const actions = this.html("span");
      const restore = this.html("button");
      restore.type = "button";
      restore.className = "storage-dynamic-action";
      restore.disabled = this.busy;
      restore.textContent = getString("preferences-storage-restore");
      restore.addEventListener(
        "click",
        () =>
          void this.runAction(async () => {
            const report =
              await this.options.storageMaintenance.restoreRecycleOperation(
                operation.operationID,
              );
            this.setStatus(
              report.complete ? "success" : "error",
              getString("preferences-storage-restore-result", {
                args: {
                  conflicts: report.conflicts.length,
                  restored: report.restored,
                },
              }),
            );
          }, true),
      );
      const purge = this.html("button");
      purge.type = "button";
      purge.className = "storage-dynamic-action";
      purge.disabled = this.busy;
      purge.textContent = getString("preferences-storage-delete-permanently");
      purge.addEventListener(
        "click",
        () => void this.purgeOperations([operation.operationID]),
      );
      actions.append(restore, purge);
      this.recycleBin.append(
        this.createRow(
          operation.operationID,
          getString("preferences-storage-recycle-operation", {
            args: {
              approved: operation.approvedFormulaCount,
              attachments: operation.attachmentCount,
              bytes: formatFileSize(operation.bytes),
              expires: new Date(operation.expiresAt).toLocaleString(),
              items: operation.recoverableEntryCount,
              kind: getString(
                operation.kind === "result-batch"
                  ? "preferences-storage-recycle-kind-results"
                  : "preferences-storage-recycle-kind-maintenance",
              ),
              results: operation.resultCount,
            },
          }),
          "storage-recycle-row",
          actions,
        ),
      );
    }
    if (!inventory.recycleBin.operations.length) {
      this.appendEmpty(this.recycleBin);
    }
    this.emptyRecycleBinButton.disabled =
      this.busy || inventory.recycleBin.operations.length === 0;
  }

  private renderDiagnostics(diagnostics: readonly StorageDiagnostic[]): void {
    this.diagnostics.replaceChildren();
    for (const diagnostic of diagnostics) {
      this.diagnostics.append(
        this.createRow(
          diagnostic.relativePath,
          `${diagnostic.kind} · ${diagnostic.detail}`,
          "storage-diagnostic-row",
        ),
      );
    }
    if (!diagnostics.length) this.appendEmpty(this.diagnostics);
  }

  private async quarantineSelectedCandidates(): Promise<void> {
    const inventory = this.inventory;
    if (!inventory) return;
    const candidateIDs = Array.from(
      this.maintenanceCandidates.querySelectorAll(
        ".storage-candidate-checkbox:checked",
      ),
      (element) => (element as HTMLInputElement).value,
    );
    if (!candidateIDs.length) {
      this.setStatus(
        "idle",
        getString("preferences-storage-select-candidates"),
      );
      return;
    }
    const selected = inventory.candidates.filter(({ id }) =>
      candidateIDs.includes(id),
    );
    const bytes = selected.reduce(
      (total, candidate) => total + candidate.bytes,
      0,
    );
    const approvedFormulaCount = selected.reduce(
      (total, candidate) => total + candidate.approvedFormulaCount,
      0,
    );
    if (
      !this.window.confirm(
        getString("preferences-storage-confirm-candidates", {
          args: { bytes: formatFileSize(bytes), count: candidateIDs.length },
        }),
      )
    ) {
      return;
    }
    if (
      approvedFormulaCount > 0 &&
      !this.confirmApprovedCleanup(approvedFormulaCount, bytes)
    ) {
      return;
    }
    await this.runCleanup(() =>
      this.options.storageMaintenance.quarantine(
        inventory.scanToken,
        candidateIDs,
      ),
    );
  }

  private async quarantineTarget(
    target: FigureResultMaintenanceTarget,
    title: string,
  ): Promise<void> {
    await this.runCleanup(async () => {
      const plan =
        await this.options.storageMaintenance.previewQuarantineAttachments([
          target,
        ]);
      if (
        !this.window.confirm(
          getString("preferences-storage-confirm-target", {
            args: {
              approved: plan.approvedFormulaCount,
              bytes: formatFileSize(plan.bytes),
              title,
            },
          }),
        )
      ) {
        return undefined;
      }
      if (
        plan.approvedFormulaCount > 0 &&
        !this.confirmApprovedCleanup(plan.approvedFormulaCount, plan.bytes)
      ) {
        return undefined;
      }
      return this.options.storageMaintenance.quarantineAttachments(
        plan.targets,
      );
    });
  }

  private async emptyRecycleBin(): Promise<void> {
    const operationIDs =
      this.inventory?.recycleBin.operations.map(
        ({ operationID }) => operationID,
      ) ?? [];
    if (!operationIDs.length) return;
    await this.purgeOperations(operationIDs);
  }

  private confirmApprovedCleanup(
    approvedFormulaCount: number,
    bytes: number,
  ): boolean {
    return this.window.confirm(
      getString("preferences-storage-confirm-approved-target", {
        args: {
          approved: approvedFormulaCount,
          bytes: formatFileSize(bytes),
          expires: new Date(
            Date.now() + FIGURE_RESULT_RECYCLE_RETENTION_MS,
          ).toLocaleString(),
        },
      }),
    );
  }

  private async purgeOperations(
    operationIDs: readonly string[],
  ): Promise<void> {
    if (
      !this.window.confirm(
        getString("preferences-storage-confirm-permanent-delete", {
          args: { count: operationIDs.length },
        }),
      )
    ) {
      return;
    }
    await this.runCleanup(() =>
      operationIDs.length === 1
        ? this.options.storageMaintenance.purgeRecycleOperation(
            operationIDs[0]!,
          )
        : this.options.storageMaintenance.emptyRecycleBin(operationIDs),
    );
  }

  private async runCleanup(
    action: () => Promise<CleanupReport | undefined>,
  ): Promise<void> {
    await this.runAction(async () => {
      const report = await action();
      if (!report) return;
      this.setStatus(
        report.failed.length ? "error" : "success",
        getString("preferences-storage-cleanup-result", {
          args: {
            bytes: formatFileSize(report.bytes),
            failed: report.failed.length,
            moved: report.quarantined,
            purged: report.purged,
            skipped: report.skipped,
          },
        }),
      );
    }, true);
  }

  private async runAction(
    action: () => Promise<unknown>,
    refresh = false,
  ): Promise<void> {
    if (this.busy) return;
    this.setBusy(true);
    try {
      await action();
      if (refresh && !this.closed) await this.inspectAfterAction();
    } catch (error) {
      if (!this.closed) {
        this.setStatus(
          "error",
          getString("preferences-storage-failed", {
            args: { error: toError(error).message },
          }),
        );
      }
    } finally {
      if (!this.closed) this.setBusy(false);
    }
  }

  private async inspectAfterAction(): Promise<void> {
    const inventory = await this.options.storageMaintenance.inspect();
    if (this.closed) return;
    this.inventory = inventory;
    this.renderInventory(inventory);
  }

  private createRow(
    title: string,
    meta: string,
    className: string,
    action?: HTMLElement,
  ): HTMLElement {
    const row = this.html("div");
    row.className = `storage-row ${className}`;
    const main = this.html("div");
    main.className = "storage-row-main";
    main.append(this.text(title), this.meta(meta));
    row.append(main);
    if (action) row.append(action);
    return row;
  }

  private formatUsage(usage: {
    bytes: number;
    formulaCaseCount: number;
    resultCount: number;
  }): string {
    return getString("preferences-storage-usage", {
      args: {
        bytes: formatFileSize(usage.bytes),
        cases: usage.formulaCaseCount,
        results: usage.resultCount,
      },
    });
  }

  private appendEmpty(container: HTMLElement): void {
    const empty = this.html("div");
    empty.className = "storage-empty";
    empty.textContent = getString("preferences-storage-empty");
    container.append(empty);
  }

  private meta(value: string): HTMLElement {
    const meta = this.html("div");
    meta.className = "storage-row-meta";
    meta.textContent = value;
    return meta;
  }

  private text(value: string): Text {
    return this.window.document.createTextNode(value);
  }

  private html<TagName extends keyof HTMLElementTagNameMap>(
    tagName: TagName,
  ): HTMLElementTagNameMap[TagName] {
    return this.window.document.createElementNS(
      HTML_NAMESPACE,
      tagName,
    ) as HTMLElementTagNameMap[TagName];
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    this.inspectButton.disabled = busy;
    this.revealButton.disabled = busy;
    this.quarantineCandidatesButton.disabled =
      busy || !(this.inventory?.candidates.length ?? 0);
    this.emptyRecycleBinButton.disabled =
      busy || !(this.inventory?.recycleBin.operations.length ?? 0);
    for (const button of this.inventoryContainer.querySelectorAll(
      ".storage-dynamic-action",
    )) {
      (button as HTMLButtonElement).disabled = busy;
    }
    for (const checkbox of this.inventoryContainer.querySelectorAll(
      ".storage-candidate-checkbox",
    )) {
      (checkbox as HTMLInputElement).disabled = busy;
    }
    this.cancelButton.hidden = !this.inspectionController;
  }

  private setStatus(
    state: "error" | "idle" | "success",
    message: string,
  ): void {
    this.status.dataset.state = state;
    this.status.textContent = message;
  }
}

function requireElement<ElementType extends Element>(
  document: Document,
  selector: string,
): ElementType {
  const element = document.querySelector<ElementType>(selector);
  if (!element)
    throw new Error(`Missing storage preference element: ${selector}`);
  return element;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
