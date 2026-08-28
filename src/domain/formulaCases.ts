export type FormulaCaseStatus =
  | "unrecognized"
  | "provisional"
  | "approved"
  | "needs-human"
  | "rejected"
  | "stale";

export type FormulaCandidateSource =
  | "recognition"
  | "model-revision"
  | "human-edit"
  | "legacy";

export type FormulaRunRole = "recognition" | "review";

export interface FormulaTokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface FormulaRunError {
  code: string;
  message: string;
  retryable: boolean;
}

/**
 * Sanitized provenance for one provider call. Request bodies, images,
 * credentials, and unredacted provider responses must never be stored here.
 */
export interface FormulaRun {
  adapterId: string;
  completedAt: string;
  durationMs?: number;
  error?: FormulaRunError;
  id: string;
  model: string;
  profileId: string;
  promptVersion: string;
  providerRequestId?: string;
  role: FormulaRunRole;
  startedAt: string;
  usage?: FormulaTokenUsage;
}

export interface FormulaCandidate {
  createdAt: string;
  id: string;
  imageIdentity: string;
  latex: string;
  normalizedHash: string;
  runId?: string;
  source: FormulaCandidateSource;
  supersedesCandidateId?: string;
}

export type FormulaReviewKind = "deterministic" | "model" | "human";
export type FormulaReviewDecision = "accept" | "reject" | "abstain" | "revise";

export interface FormulaReview {
  candidateId: string;
  createdAt: string;
  decision: FormulaReviewDecision;
  id: string;
  kind: FormulaReviewKind;
  reason?: string;
  revisionCandidateId?: string;
  runId?: string;
}

/** Versioned, per-result formula history stored outside the figure manifest. */
export interface FormulaCase {
  candidates: FormulaCandidate[];
  createdAt: string;
  imageIdentity: string;
  resultId: string;
  revision: number;
  reviews: FormulaReview[];
  runs: FormulaRun[];
  schemaVersion: number;
  selectedCandidateId?: string;
  status: FormulaCaseStatus;
  updatedAt: string;
}

export interface AppendFormulaCandidateInput {
  candidateId?: string;
  createdAt?: string;
  expectedImageIdentity: string;
  expectedRevision?: number;
  latex: string;
  run?: FormulaRun;
  source: FormulaCandidateSource;
  supersedesCandidateId?: string;
}

export interface DecideFormulaCandidateInput {
  candidateId: string;
  expectedImageIdentity: string;
  expectedRevision: number;
  reason?: string;
  reviewId?: string;
}

export interface AppendFormulaReviewInput {
  expectedImageIdentity: string;
  expectedRevision: number;
  review: FormulaReview;
  run?: FormulaRun;
}

export interface RecordFormulaRunInput {
  expectedImageIdentity: string;
  expectedRevision: number;
  run: FormulaRun;
}

export function getSelectedFormulaCandidate(
  formulaCase: FormulaCase,
): FormulaCandidate | undefined {
  if (!formulaCase.selectedCandidateId) return undefined;
  return formulaCase.candidates.find(
    ({ id }) => id === formulaCase.selectedCandidateId,
  );
}

/**
 * Formal output is allowed only when a human accepted the currently selected
 * candidate for the case's current image. Model and deterministic reviews can
 * recommend a candidate, but can never satisfy this gate.
 */
export function isFormulaCaseHumanApproved(formulaCase: FormulaCase): boolean {
  if (formulaCase.status !== "approved") return false;
  const candidate = getSelectedFormulaCandidate(formulaCase);
  if (!candidate || candidate.imageIdentity !== formulaCase.imageIdentity) {
    return false;
  }
  return formulaCase.reviews.some(
    ({ candidateId, decision, kind }) =>
      kind === "human" && decision === "accept" && candidateId === candidate.id,
  );
}

export function normalizeFormulaLatexForIdentity(latex: string): string {
  return latex.trim().replace(/\s+/g, " ");
}

export function getFormulaLatexHash(latex: string): string {
  const normalized = normalizeFormulaLatexForIdentity(latex);
  let hash = 2166136261;
  for (let index = 0; index < normalized.length; index++) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  const encoded = (hash >>> 0).toString(16);
  return `fnv1a32-${"00000000".slice(encoded.length)}${encoded}`;
}
