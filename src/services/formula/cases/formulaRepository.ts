import {
  getFormulaLatexHash,
  type AppendFormulaCandidateInput,
  type AppendFormulaReviewInput,
  type DecideFormulaCandidateInput,
  type FormulaCandidate,
  type FormulaCase,
  type FormulaReview,
  type FormulaRun,
  type RecordFormulaRunInput,
} from "../../../domain/formulaCases";
import {
  createEmptyFormulaCase,
  decodeFormulaCase,
  FormulaCaseParseError,
  serializeFormulaCase,
} from "./formulaCaseCodec";

const CASES_DIRECTORY = "formula-cases";

export interface FormulaCandidateAppendResult {
  candidate: FormulaCandidate;
  formulaCase: FormulaCase;
}

/**
 * Owns atomic per-result formula JSON I/O. Callers serialize mutations with
 * their attachment lock so the revision checks and final move are one unit.
 */
export class FormulaRepository {
  public async read(
    attachmentDirectory: string,
    resultId: string,
  ): Promise<FormulaCase | undefined> {
    const path = this.getCasePath(attachmentDirectory, resultId);
    if (!(await IOUtils.exists(path))) return undefined;
    let source: string;
    try {
      source = await IOUtils.readUTF8(path);
    } catch (error) {
      throw formulaCaseReadError(resultId, "could not be read", error);
    }
    try {
      return decodeFormulaCase(source, resultId);
    } catch (error) {
      if (error instanceof FormulaCaseParseError) {
        throw formulaCaseReadError(resultId, error.reason, error.sourceError);
      }
      throw error;
    }
  }

  public async write(
    attachmentDirectory: string,
    formulaCase: FormulaCase,
  ): Promise<void> {
    const directory = this.getCasesDirectory(attachmentDirectory);
    const path = this.getCasePath(attachmentDirectory, formulaCase.resultId);
    const temporaryPath = `${path}.part-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2)}`;
    try {
      await IOUtils.makeDirectory(directory, {
        createAncestors: true,
        ignoreExisting: true,
      });
      await IOUtils.writeUTF8(temporaryPath, serializeFormulaCase(formulaCase));
      await IOUtils.move(temporaryPath, path, { noOverwrite: false });
    } finally {
      await removeTemporaryFile(temporaryPath);
    }
  }

  public async appendCandidate(
    attachmentDirectory: string,
    resultId: string,
    input: AppendFormulaCandidateInput,
  ): Promise<FormulaCandidateAppendResult> {
    const latex = normalizeLatex(input.latex);
    const existing =
      (await this.read(attachmentDirectory, resultId)) ??
      createEmptyFormulaCase(
        resultId,
        input.expectedImageIdentity,
        input.createdAt ?? new Date().toISOString(),
      );
    assertExpectedCase(
      existing,
      input.expectedImageIdentity,
      input.expectedRevision,
    );

    const now = input.createdAt ?? new Date().toISOString();
    const candidate: FormulaCandidate = {
      createdAt: now,
      id: input.candidateId ?? createRecordId("candidate"),
      imageIdentity: input.expectedImageIdentity,
      latex,
      normalizedHash: getFormulaLatexHash(latex),
      source: input.source,
      ...(input.run === undefined ? {} : { runId: input.run.id }),
      ...(input.supersedesCandidateId === undefined
        ? {}
        : { supersedesCandidateId: input.supersedesCandidateId }),
    };
    const duplicate = existing.candidates.find(({ id }) => id === candidate.id);
    if (duplicate) {
      if (!recordsMatch(duplicate, candidate)) {
        throw new Error(`Formula candidate ID collision: ${candidate.id}`);
      }
      return { candidate: duplicate, formulaCase: existing };
    }
    assertCandidateReferences(existing, candidate, input.run);
    const runs = appendRun(existing.runs, input.run);
    const preserveApproved =
      existing.status === "approved" &&
      (input.source === "recognition" || input.source === "model-revision");
    const updated: FormulaCase = {
      ...existing,
      candidates: [...existing.candidates, candidate],
      revision: existing.revision + 1,
      runs,
      selectedCandidateId: preserveApproved
        ? existing.selectedCandidateId
        : candidate.id,
      status: preserveApproved ? "approved" : "provisional",
      updatedAt: now,
    };
    await this.write(attachmentDirectory, updated);
    return { candidate, formulaCase: updated };
  }

  public async approveCandidate(
    attachmentDirectory: string,
    resultId: string,
    input: DecideFormulaCandidateInput,
  ): Promise<FormulaCase> {
    const formulaCase = await this.requireCase(attachmentDirectory, resultId);
    assertExpectedCase(
      formulaCase,
      input.expectedImageIdentity,
      input.expectedRevision,
    );
    const candidate = formulaCase.candidates.find(
      ({ id }) => id === input.candidateId,
    );
    if (!candidate || candidate.imageIdentity !== formulaCase.imageIdentity) {
      throw new Error("Formula approval candidate is unavailable or stale");
    }
    const now = new Date().toISOString();
    const review: FormulaReview = {
      candidateId: candidate.id,
      createdAt: now,
      decision: "accept",
      id: input.reviewId ?? createRecordId("review"),
      kind: "human",
      ...(normalizeReason(input.reason) === undefined
        ? {}
        : { reason: normalizeReason(input.reason) }),
    };
    const duplicate = formulaCase.reviews.find(({ id }) => id === review.id);
    if (duplicate) {
      if (!recordsMatch(duplicate, review)) {
        throw new Error(`Formula review ID collision: ${review.id}`);
      }
      return formulaCase;
    }
    const updated: FormulaCase = {
      ...formulaCase,
      revision: formulaCase.revision + 1,
      reviews: [...formulaCase.reviews, review],
      selectedCandidateId: candidate.id,
      status: "approved",
      updatedAt: now,
    };
    await this.write(attachmentDirectory, updated);
    return updated;
  }

  public async rejectCandidate(
    attachmentDirectory: string,
    resultId: string,
    input: DecideFormulaCandidateInput,
  ): Promise<FormulaCase> {
    const formulaCase = await this.requireCase(attachmentDirectory, resultId);
    assertExpectedCase(
      formulaCase,
      input.expectedImageIdentity,
      input.expectedRevision,
    );
    const candidate = formulaCase.candidates.find(
      ({ id }) => id === input.candidateId,
    );
    if (!candidate || candidate.imageIdentity !== formulaCase.imageIdentity) {
      throw new Error("Formula rejection candidate is unavailable or stale");
    }
    const now = new Date().toISOString();
    const review: FormulaReview = {
      candidateId: candidate.id,
      createdAt: now,
      decision: "reject",
      id: input.reviewId ?? createRecordId("review"),
      kind: "human",
      ...(normalizeReason(input.reason) === undefined
        ? {}
        : { reason: normalizeReason(input.reason) }),
    };
    const duplicate = formulaCase.reviews.find(({ id }) => id === review.id);
    if (duplicate) {
      if (!recordsMatch(duplicate, review)) {
        throw new Error(`Formula review ID collision: ${review.id}`);
      }
      return formulaCase;
    }
    const updated: FormulaCase = {
      ...formulaCase,
      revision: formulaCase.revision + 1,
      reviews: [...formulaCase.reviews, review],
      selectedCandidateId: candidate.id,
      status: "rejected",
      updatedAt: now,
    };
    await this.write(attachmentDirectory, updated);
    return updated;
  }

  /**
   * Appends a deterministic or model review without granting human approval.
   * A model verdict can only keep the case provisional or send it to the
   * human queue; an existing human approval is never downgraded.
   */
  public async appendReview(
    attachmentDirectory: string,
    resultId: string,
    input: AppendFormulaReviewInput,
  ): Promise<FormulaCase> {
    const formulaCase = await this.requireCase(attachmentDirectory, resultId);
    assertExpectedCase(
      formulaCase,
      input.expectedImageIdentity,
      input.expectedRevision,
    );
    if (input.review.kind === "human") {
      throw new Error("Human decisions must use the approval or rejection API");
    }
    const candidate = formulaCase.candidates.find(
      ({ id }) => id === input.review.candidateId,
    );
    if (!candidate || candidate.imageIdentity !== formulaCase.imageIdentity) {
      throw new Error("Formula review candidate is unavailable or stale");
    }
    if (
      input.review.revisionCandidateId &&
      !formulaCase.candidates.some(
        ({ id }) => id === input.review.revisionCandidateId,
      )
    ) {
      throw new Error("Formula review revision candidate is unavailable");
    }
    if (input.review.runId && input.review.runId !== input.run?.id) {
      const referenced = formulaCase.runs.some(
        ({ id }) => id === input.review.runId,
      );
      if (!referenced)
        throw new Error("Formula review references an unknown run");
    }
    if (input.run && input.run.role !== "review") {
      throw new Error("Formula review has an invalid run role");
    }
    const duplicate = formulaCase.reviews.find(
      ({ id }) => id === input.review.id,
    );
    if (duplicate) {
      if (!recordsMatch(duplicate, input.review)) {
        throw new Error(`Formula review ID collision: ${input.review.id}`);
      }
      return formulaCase;
    }
    const preserveApproval = formulaCase.status === "approved";
    const needsHuman =
      input.review.decision === "reject" ||
      input.review.decision === "revise" ||
      input.review.decision === "abstain";
    const updated: FormulaCase = {
      ...formulaCase,
      revision: formulaCase.revision + 1,
      reviews: [...formulaCase.reviews, input.review],
      runs: appendRun(formulaCase.runs, input.run),
      status: preserveApproval
        ? "approved"
        : needsHuman
          ? "needs-human"
          : "provisional",
      updatedAt: input.review.createdAt,
    };
    await this.write(attachmentDirectory, updated);
    return updated;
  }

  /** Records a sanitized failed or non-candidate provider run. */
  public async recordRun(
    attachmentDirectory: string,
    resultId: string,
    input: RecordFormulaRunInput,
  ): Promise<FormulaCase> {
    const formulaCase =
      (await this.read(attachmentDirectory, resultId)) ??
      createEmptyFormulaCase(
        resultId,
        input.expectedImageIdentity,
        input.run.startedAt,
      );
    assertExpectedCase(
      formulaCase,
      input.expectedImageIdentity,
      input.expectedRevision,
    );
    const existing = formulaCase.runs.find(({ id }) => id === input.run.id);
    if (existing) {
      if (!recordsMatch(existing, input.run)) {
        throw new Error(`Formula run ID collision: ${input.run.id}`);
      }
      return formulaCase;
    }
    const now = input.run.completedAt;
    const updated: FormulaCase = {
      ...formulaCase,
      revision: formulaCase.revision + 1,
      runs: [...formulaCase.runs, input.run],
      status:
        input.run.error && formulaCase.status !== "approved"
          ? "needs-human"
          : formulaCase.status,
      updatedAt: now,
    };
    await this.write(attachmentDirectory, updated);
    return updated;
  }

  public async updateImageIdentity(
    attachmentDirectory: string,
    resultId: string,
    imageIdentity: string,
  ): Promise<FormulaCase | undefined> {
    const formulaCase = await this.read(attachmentDirectory, resultId);
    if (!formulaCase || formulaCase.imageIdentity === imageIdentity) {
      return formulaCase;
    }
    const updated: FormulaCase = {
      ...formulaCase,
      imageIdentity,
      revision: formulaCase.revision + 1,
      status: "stale",
      updatedAt: new Date().toISOString(),
    };
    await this.write(attachmentDirectory, updated);
    return updated;
  }

  public async remove(
    attachmentDirectory: string,
    resultId: string,
  ): Promise<void> {
    await IOUtils.remove(this.getCasePath(attachmentDirectory, resultId), {
      ignoreAbsent: true,
    });
  }

  public async removeMany(
    attachmentDirectory: string,
    resultIds: readonly string[],
  ): Promise<void> {
    for (const resultId of new Set(resultIds)) {
      await this.remove(attachmentDirectory, resultId);
    }
  }

  public async prune(
    attachmentDirectory: string,
    retainedResultIds: ReadonlySet<string>,
  ): Promise<void> {
    const directory = this.getCasesDirectory(attachmentDirectory);
    if (!(await IOUtils.exists(directory))) return;
    for (const child of await IOUtils.getChildren(directory)) {
      const filename = PathUtils.filename(child);
      const match = /^([a-z0-9][a-z0-9-]{0,127})\.json$/.exec(filename);
      if (match && !retainedResultIds.has(match[1])) {
        await IOUtils.remove(child, { ignoreAbsent: true });
      }
    }
  }

  private async requireCase(
    attachmentDirectory: string,
    resultId: string,
  ): Promise<FormulaCase> {
    const formulaCase = await this.read(attachmentDirectory, resultId);
    if (!formulaCase) throw new Error("Formula case no longer exists");
    return formulaCase;
  }

  private getCasesDirectory(attachmentDirectory: string): string {
    return PathUtils.join(attachmentDirectory, CASES_DIRECTORY);
  }

  private getCasePath(attachmentDirectory: string, resultId: string): string {
    assertResultId(resultId);
    return PathUtils.join(
      this.getCasesDirectory(attachmentDirectory),
      `${resultId}.json`,
    );
  }
}

function assertExpectedCase(
  formulaCase: FormulaCase,
  expectedImageIdentity: string,
  expectedRevision?: number,
): void {
  if (formulaCase.imageIdentity !== expectedImageIdentity) {
    throw new Error("Formula image changed during recognition or review");
  }
  if (
    expectedRevision !== undefined &&
    formulaCase.revision !== expectedRevision
  ) {
    throw new Error("Formula case changed during recognition or review");
  }
}

function assertCandidateReferences(
  formulaCase: FormulaCase,
  candidate: FormulaCandidate,
  run: FormulaRun | undefined,
): void {
  if (
    candidate.supersedesCandidateId !== undefined &&
    !formulaCase.candidates.some(
      ({ id }) => id === candidate.supersedesCandidateId,
    )
  ) {
    throw new Error("Formula candidate supersedes an unknown candidate");
  }
  if (run && run.role !== "recognition" && candidate.source === "recognition") {
    throw new Error("Formula recognition candidate has an invalid run role");
  }
  if (run && run.role !== "review" && candidate.source === "model-revision") {
    throw new Error("Formula review candidate has an invalid run role");
  }
}

function appendRun(
  runs: readonly FormulaRun[],
  run: FormulaRun | undefined,
): FormulaRun[] {
  if (!run) return [...runs];
  const existing = runs.find(({ id }) => id === run.id);
  if (!existing) return [...runs, run];
  if (!recordsMatch(existing, run)) {
    throw new Error(`Formula run ID collision: ${run.id}`);
  }
  return [...runs];
}

function normalizeLatex(value: string): string {
  if (typeof value !== "string") {
    throw new TypeError("Formula LaTeX must be a string");
  }
  const latex = value.trim();
  if (!latex) throw new Error("Formula LaTeX is empty");
  if (latex.length > 100_000) {
    throw new RangeError("Formula LaTeX exceeds 100,000 characters");
  }
  return latex;
}

function normalizeReason(value: string | undefined): string | undefined {
  const reason = value?.trim();
  if (!reason) return undefined;
  if (reason.length > 10_000) {
    throw new RangeError("Formula review reason exceeds 10,000 characters");
  }
  return reason;
}

function createRecordId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 12)}`;
}

function recordsMatch(first: unknown, second: unknown): boolean {
  return JSON.stringify(first) === JSON.stringify(second);
}

function assertResultId(resultId: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(resultId)) {
    throw new Error("Formula case has an invalid result ID");
  }
}

async function removeTemporaryFile(path: string): Promise<void> {
  try {
    if (await IOUtils.exists(path)) {
      await IOUtils.remove(path, { ignoreAbsent: true });
    }
  } catch (error) {
    Zotero.logError(toError(error));
  }
}

function formulaCaseReadError(
  resultId: string,
  reason: string,
  cause?: unknown,
): Error {
  const detail = cause === undefined ? "" : `: ${toError(cause).message}`;
  return new Error(`Formula case ${resultId} ${reason}${detail}`);
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
