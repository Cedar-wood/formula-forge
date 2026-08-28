import * as assert from "node:assert/strict";
import test from "node:test";
import {
  groupFormulaReviewQueue,
  type FormulaReviewQueueEntry,
  type FormulaReviewUpdateEvent,
} from "../src/domain/formulaReview";
import {
  FormulaReviewView,
  type FormulaReviewApi,
} from "../src/features/review/formulaReviewView";

for (const action of ["Save Draft", "Approve"] as const) {
  test(`${action} merges its own commit without conflicting with a dirty editor`, async () => {
    const current = reviewEntry(1, "provisional");
    const updated = reviewEntry(
      action === "Save Draft" ? 2 : 3,
      action === "Save Draft" ? "provisional" : "approved",
    );
    const view = new FormulaReviewView(
      { document: {} } as Window,
      {} as FormulaReviewApi,
      {} as never,
    );
    const internals = view as unknown as {
      allEntries: FormulaReviewQueueEntry[];
      clearError(): void;
      decisionBusy: boolean;
      externalConflict: boolean;
      currentEntryID?: string;
      invalidatePendingAction(): void;
      perform(action: () => Promise<void>): Promise<void>;
      receiveExternalUpdate(event: FormulaReviewUpdateEvent): void;
      rebuildDocumentOrdinals(): void;
      renderQueue(
        preferredEntryID?: string,
        options?: { preserveWorkspace?: boolean },
      ): void;
      setDecisionBusy(value: boolean): void;
      showError(error: unknown): void;
      updateActionState(): void;
    };
    let invalidations = 0;
    let dirty = true;
    let renders = 0;
    internals.allEntries = [current];
    internals.currentEntryID = current.id;
    Object.defineProperty(internals, "hasUnsavedDraft", {
      configurable: true,
      get: () => dirty,
    });
    internals.clearError = () => undefined;
    internals.invalidatePendingAction = () => invalidations++;
    internals.rebuildDocumentOrdinals = () => undefined;
    internals.renderQueue = () => renders++;
    internals.setDecisionBusy = (value) => {
      internals.decisionBusy = value;
    };
    internals.showError = (error) => assert.fail(String(error));
    internals.updateActionState = () => undefined;

    await internals.perform(async () => {
      internals.receiveExternalUpdate({
        entry: updated,
        entryID: updated.id,
        generation: updated.sourceGeneration,
        kind: "upsert",
      });
      assert.equal(internals.allEntries[0], current);
      assert.equal(internals.externalConflict, false);
      assert.equal(invalidations, 0);
      assert.equal(renders, 0, "the dirty editor was not rerendered mid-save");
      dirty = false;
    });

    assert.equal(internals.allEntries[0], updated);
    assert.equal(internals.externalConflict, false);
    assert.equal(renders, 1);
  });
}

test("constructs Review descendants only as each collapsed DOM level expands", () => {
  const previousDocument = (globalThis as { document?: unknown }).document;
  const document = new CountingDocument();
  (globalThis as { document?: unknown }).document = document;
  try {
    const entries = [reviewEntry(1, "provisional"), reviewEntry(2, "approved")];
    entries[1] = { ...entries[1], pageIndex: 1, pageLabel: "2" };
    const [group] = groupFormulaReviewQueue(entries);
    const view = new FormulaReviewView(
      { document } as unknown as Window,
      {} as FormulaReviewApi,
      {} as never,
    );
    const internals = view as unknown as {
      createDocumentGroup(
        value: typeof group,
        showLibraryName: boolean,
      ): CountingElement;
      updateActionState(): void;
    };
    internals.updateActionState = () => undefined;
    const root = internals.createDocumentGroup(group, false);

    assert.equal(root.findAll("review-queue-attachment").length, 0);
    assert.equal(root.findAll("review-queue-page").length, 0);
    assert.equal(root.findAll("review-queue-row").length, 0);

    root.findOne("review-queue-document-heading").dispatch("click");
    assert.equal(root.findAll("review-queue-attachment").length, 1);
    assert.equal(root.findAll("review-queue-page").length, 0);

    root.findOne("review-queue-attachment-heading").dispatch("click");
    assert.equal(root.findAll("review-queue-page").length, 2);
    assert.equal(root.findAll("review-queue-row").length, 0);

    root.findAll("review-queue-page-heading")[0].dispatch("click");
    assert.equal(root.findAll("review-queue-row").length, 1);
    assert.ok(document.createdElements < 60);
  } finally {
    if (previousDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = previousDocument;
    }
  }
});

class CountingDocument {
  public createdElements = 0;
  public readonly l10n = {
    formatValue: async (messageID: string) => messageID,
    setAttributes: () => undefined,
  };

  public createElement(): CountingElement {
    this.createdElements++;
    return new CountingElement();
  }
}

class CountingElement {
  public checked = false;
  public className = "";
  public readonly classList = {
    add: (...values: string[]) => this.extraClasses.push(...values),
    remove: (...values: string[]) => {
      this.extraClasses = this.extraClasses.filter(
        (value) => !values.includes(value),
      );
    },
    toggle: (value: string, enabled?: boolean) => {
      const has = this.extraClasses.includes(value);
      const next = enabled ?? !has;
      if (next && !has) this.extraClasses.push(value);
      if (!next && has) {
        this.extraClasses = this.extraClasses.filter(
          (candidate) => candidate !== value,
        );
      }
      return next;
    },
  };
  public readonly dataset: Record<string, string> = {};
  public dir = "";
  public disabled = false;
  public hidden = false;
  public tabIndex = 0;
  public textContent: string | null = null;
  public title = "";
  public type = "";
  private readonly attributes = new Map<string, string>();
  private readonly children: CountingElement[] = [];
  private extraClasses: string[] = [];
  private readonly listeners = new Map<string, Array<() => void>>();

  public get childElementCount(): number {
    return this.children.length;
  }

  public addEventListener(type: string, listener: () => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  public append(...children: unknown[]): void {
    for (const child of children) {
      if (child instanceof CountingElement) this.children.push(child);
    }
  }

  public dispatch(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }

  public findAll(className: string): CountingElement[] {
    const matches: CountingElement[] = this.hasClass(className) ? [this] : [];
    for (const child of this.children) {
      matches.push(...child.findAll(className));
    }
    return matches;
  }

  public findOne(className: string): CountingElement {
    const match = this.findAll(className)[0];
    if (!match) throw new Error(`Missing .${className}`);
    return match;
  }

  public getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  public setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  private hasClass(value: string): boolean {
    return (
      this.className.split(/\s+/).includes(value) ||
      this.extraClasses.includes(value)
    );
  }
}

function reviewEntry(
  revision: number,
  status: FormulaReviewQueueEntry["status"],
): FormulaReviewQueueEntry {
  return {
    attachmentKey: "ATTACHMENT",
    attachmentTitle: "Paper.pdf",
    candidates: [
      {
        createdAt: "2026-08-28T00:00:00.000Z",
        id: `candidate-${revision}`,
        latex: `x^${revision}`,
        source: "recognition",
      },
    ],
    comment: `(1) revision ${revision}`,
    documentItemKey: "DOCUMENT",
    documentTitle: "Paper",
    id: "1:ATTACHMENT:result-1",
    imageIdentity: "sha256:image",
    libraryID: 1,
    libraryName: "My Library",
    pageIndex: 0,
    pageLabel: "1",
    rect: [0, 0, 10, 10],
    resultID: "result-1",
    revision,
    reviews: [],
    selectedCandidateID: `candidate-${revision}`,
    sourceGeneration: revision,
    status,
    updatedAt: `2026-08-28T00:00:0${revision}.000Z`,
  };
}
