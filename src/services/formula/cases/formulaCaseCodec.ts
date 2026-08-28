import {
  getFormulaLatexHash,
  getSelectedFormulaCandidate,
  type FormulaCandidate,
  type FormulaCase,
  type FormulaCaseStatus,
  type FormulaReview,
  type FormulaRun,
  type FormulaRunError,
  type FormulaTokenUsage,
} from "../../../domain/formulaCases";

export const FORMULA_CASE_SCHEMA_VERSION = 1;

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/;
const PROVIDER_VALUE_PATTERN = /^[A-Za-z0-9._:/-]+$/;

export class FormulaCaseParseError extends Error {
  constructor(
    public readonly reason: string,
    public readonly sourceError?: unknown,
  ) {
    super(reason);
    this.name = "FormulaCaseParseError";
  }
}

export function createEmptyFormulaCase(
  resultId: string,
  imageIdentity: string,
  now: string,
): FormulaCase {
  assertFormulaResultId(resultId);
  assertNonEmptyString(imageIdentity, "image identity", 10_000);
  assertTimestamp(now, "creation timestamp");
  return {
    candidates: [],
    createdAt: now,
    imageIdentity,
    resultId,
    revision: 0,
    reviews: [],
    runs: [],
    schemaVersion: FORMULA_CASE_SCHEMA_VERSION,
    status: "unrecognized",
    updatedAt: now,
  };
}

export function createLegacyFormulaCase(
  resultId: string,
  imageIdentity: string,
  latex: string,
  now: string,
): FormulaCase {
  const normalizedLatex = assertLatex(latex);
  const normalizedHash = getFormulaLatexHash(normalizedLatex);
  const candidate: FormulaCandidate = {
    createdAt: now,
    id: `legacy-${normalizedHash.slice("fnv1a32-".length)}`,
    imageIdentity,
    latex: normalizedLatex,
    normalizedHash,
    source: "legacy",
  };
  return {
    ...createEmptyFormulaCase(resultId, imageIdentity, now),
    candidates: [candidate],
    revision: 1,
    selectedCandidateId: candidate.id,
    status: "provisional",
  };
}

export function decodeFormulaCase(
  source: string,
  expectedResultId: string,
): FormulaCase {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source) as unknown;
  } catch (error) {
    throw new FormulaCaseParseError("contains invalid JSON", error);
  }
  if (!isObjectRecord(parsed)) {
    throw new FormulaCaseParseError("has an invalid structure");
  }
  if (
    typeof parsed.schemaVersion === "number" &&
    parsed.schemaVersion > FORMULA_CASE_SCHEMA_VERSION
  ) {
    throw new Error(
      `Formula case schema ${parsed.schemaVersion} is newer than supported schema ${FORMULA_CASE_SCHEMA_VERSION}`,
    );
  }
  if (
    parsed.schemaVersion !== FORMULA_CASE_SCHEMA_VERSION ||
    parsed.resultId !== expectedResultId ||
    !ID_PATTERN.test(expectedResultId) ||
    !isNonEmptyString(parsed.imageIdentity, 10_000) ||
    !Number.isInteger(parsed.revision) ||
    (parsed.revision as number) < 0 ||
    !isFormulaCaseStatus(parsed.status) ||
    !isTimestamp(parsed.createdAt) ||
    !isTimestamp(parsed.updatedAt) ||
    !Array.isArray(parsed.candidates) ||
    !Array.isArray(parsed.runs) ||
    !Array.isArray(parsed.reviews)
  ) {
    throw new FormulaCaseParseError("has an invalid structure");
  }

  const candidates = parseUniqueEntries(
    parsed.candidates,
    parseFormulaCandidate,
    "candidate",
  );
  const runs = parseUniqueEntries(parsed.runs, parseFormulaRun, "run");
  const reviews = parseUniqueEntries(
    parsed.reviews,
    parseFormulaReview,
    "review",
  );
  const candidateIds = new Set(candidates.map(({ id }) => id));
  const runIds = new Set(runs.map(({ id }) => id));
  const selectedCandidateId =
    parsed.selectedCandidateId === undefined
      ? undefined
      : parseId(parsed.selectedCandidateId);
  if (
    (selectedCandidateId !== undefined &&
      !candidateIds.has(selectedCandidateId)) ||
    ((
      ["provisional", "approved", "needs-human"] as FormulaCaseStatus[]
    ).includes(parsed.status) &&
      selectedCandidateId === undefined) ||
    (parsed.status === "unrecognized" && selectedCandidateId !== undefined) ||
    candidates.some(
      ({ runId, supersedesCandidateId }) =>
        (runId !== undefined && !runIds.has(runId)) ||
        (supersedesCandidateId !== undefined &&
          !candidateIds.has(supersedesCandidateId)),
    ) ||
    reviews.some(
      ({ candidateId, revisionCandidateId, runId }) =>
        !candidateIds.has(candidateId) ||
        (revisionCandidateId !== undefined &&
          !candidateIds.has(revisionCandidateId)) ||
        (runId !== undefined && !runIds.has(runId)),
    )
  ) {
    throw new FormulaCaseParseError("contains invalid references");
  }

  return {
    candidates,
    createdAt: parsed.createdAt,
    imageIdentity: parsed.imageIdentity,
    resultId: expectedResultId,
    revision: parsed.revision as number,
    reviews,
    runs,
    schemaVersion: FORMULA_CASE_SCHEMA_VERSION,
    ...(selectedCandidateId === undefined ? {} : { selectedCandidateId }),
    status: parsed.status,
    updatedAt: parsed.updatedAt,
  };
}

export function serializeFormulaCase(formulaCase: FormulaCase): string {
  const validated = decodeFormulaCase(
    JSON.stringify(formulaCase),
    formulaCase.resultId,
  );
  return JSON.stringify(validated, null, 2);
}

export function getProjectedFormulaLatex(
  formulaCase: FormulaCase | undefined,
  currentImageIdentity: string | undefined,
): string | undefined {
  if (
    !formulaCase ||
    !currentImageIdentity ||
    formulaCase.imageIdentity !== currentImageIdentity ||
    formulaCase.status === "unrecognized" ||
    formulaCase.status === "rejected" ||
    formulaCase.status === "stale"
  ) {
    return undefined;
  }
  return getSelectedFormulaCandidate(formulaCase)?.latex;
}

function parseFormulaCandidate(value: unknown): FormulaCandidate {
  if (
    !isObjectRecord(value) ||
    !isTimestamp(value.createdAt) ||
    !isId(value.id) ||
    !isNonEmptyString(value.imageIdentity, 10_000) ||
    !isNonEmptyString(value.latex, 100_000) ||
    value.latex !== value.latex.trim() ||
    value.normalizedHash !== getFormulaLatexHash(value.latex) ||
    (value.source !== "recognition" &&
      value.source !== "model-revision" &&
      value.source !== "human-edit" &&
      value.source !== "legacy") ||
    (value.runId !== undefined && !isId(value.runId)) ||
    (value.supersedesCandidateId !== undefined &&
      !isId(value.supersedesCandidateId))
  ) {
    throw new FormulaCaseParseError("contains an invalid candidate");
  }
  return {
    createdAt: value.createdAt,
    id: value.id,
    imageIdentity: value.imageIdentity,
    latex: value.latex,
    normalizedHash: value.normalizedHash,
    source: value.source,
    ...(value.runId === undefined ? {} : { runId: value.runId }),
    ...(value.supersedesCandidateId === undefined
      ? {}
      : { supersedesCandidateId: value.supersedesCandidateId }),
  };
}

function parseFormulaRun(value: unknown): FormulaRun {
  if (
    !isObjectRecord(value) ||
    !isProviderValue(value.adapterId, 120) ||
    !isTimestamp(value.completedAt) ||
    !isId(value.id) ||
    !isNonEmptyString(value.model, 300) ||
    !isProviderValue(value.profileId, 120) ||
    !isProviderValue(value.promptVersion, 120) ||
    (value.providerRequestId !== undefined &&
      !isNonEmptyString(value.providerRequestId, 500)) ||
    (value.role !== "recognition" && value.role !== "review") ||
    !isTimestamp(value.startedAt) ||
    (value.durationMs !== undefined && !isNonNegativeInteger(value.durationMs))
  ) {
    throw new FormulaCaseParseError("contains an invalid run");
  }
  const usage = parseUsage(value.usage);
  const error = parseRunError(value.error);
  return {
    adapterId: value.adapterId,
    completedAt: value.completedAt,
    id: value.id,
    model: value.model,
    profileId: value.profileId,
    promptVersion: value.promptVersion,
    role: value.role,
    startedAt: value.startedAt,
    ...(value.durationMs === undefined
      ? {}
      : { durationMs: value.durationMs as number }),
    ...(error === undefined ? {} : { error }),
    ...(value.providerRequestId === undefined
      ? {}
      : { providerRequestId: value.providerRequestId }),
    ...(usage === undefined ? {} : { usage }),
  };
}

function parseFormulaReview(value: unknown): FormulaReview {
  if (
    !isObjectRecord(value) ||
    !isId(value.candidateId) ||
    !isTimestamp(value.createdAt) ||
    (value.decision !== "accept" &&
      value.decision !== "reject" &&
      value.decision !== "abstain" &&
      value.decision !== "revise") ||
    !isId(value.id) ||
    (value.kind !== "deterministic" &&
      value.kind !== "model" &&
      value.kind !== "human") ||
    (value.reason !== undefined && !isNonEmptyString(value.reason, 10_000)) ||
    (value.revisionCandidateId !== undefined &&
      !isId(value.revisionCandidateId)) ||
    (value.runId !== undefined && !isId(value.runId))
  ) {
    throw new FormulaCaseParseError("contains an invalid review");
  }
  return {
    candidateId: value.candidateId,
    createdAt: value.createdAt,
    decision: value.decision,
    id: value.id,
    kind: value.kind,
    ...(value.reason === undefined ? {} : { reason: value.reason }),
    ...(value.revisionCandidateId === undefined
      ? {}
      : { revisionCandidateId: value.revisionCandidateId }),
    ...(value.runId === undefined ? {} : { runId: value.runId }),
  };
}

function parseUsage(value: unknown): FormulaTokenUsage | undefined {
  if (value === undefined) return undefined;
  if (!isObjectRecord(value)) {
    throw new FormulaCaseParseError("contains invalid token usage");
  }
  const entries = [value.inputTokens, value.outputTokens, value.totalTokens];
  if (
    entries.some((entry) => entry !== undefined && !isNonNegativeInteger(entry))
  ) {
    throw new FormulaCaseParseError("contains invalid token usage");
  }
  if (entries.every((entry) => entry === undefined)) return undefined;
  return {
    ...(value.inputTokens === undefined
      ? {}
      : { inputTokens: value.inputTokens as number }),
    ...(value.outputTokens === undefined
      ? {}
      : { outputTokens: value.outputTokens as number }),
    ...(value.totalTokens === undefined
      ? {}
      : { totalTokens: value.totalTokens as number }),
  };
}

function parseRunError(value: unknown): FormulaRunError | undefined {
  if (value === undefined) return undefined;
  if (
    !isObjectRecord(value) ||
    !isProviderValue(value.code, 120) ||
    !isNonEmptyString(value.message, 2_000) ||
    typeof value.retryable !== "boolean"
  ) {
    throw new FormulaCaseParseError("contains an invalid run error");
  }
  return {
    code: value.code,
    message: value.message,
    retryable: value.retryable,
  };
}

function parseUniqueEntries<T extends { id: string }>(
  values: unknown[],
  parse: (value: unknown) => T,
  label: string,
): T[] {
  const parsed = values.map(parse);
  if (new Set(parsed.map(({ id }) => id)).size !== parsed.length) {
    throw new FormulaCaseParseError(`contains duplicate ${label} IDs`);
  }
  return parsed;
}

function parseId(value: unknown): string {
  if (!isId(value)) {
    throw new FormulaCaseParseError("contains an invalid ID");
  }
  return value;
}

function assertFormulaResultId(value: string): void {
  if (!ID_PATTERN.test(value)) {
    throw new Error("Formula case has an invalid result ID");
  }
}

function assertLatex(value: string): string {
  const latex = value.trim();
  assertNonEmptyString(latex, "LaTeX", 100_000);
  return latex;
}

function assertTimestamp(value: string, label: string): void {
  if (!isTimestamp(value))
    throw new Error(`Formula case has an invalid ${label}`);
}

function assertNonEmptyString(
  value: string,
  label: string,
  maximumLength: number,
): void {
  if (!isNonEmptyString(value, maximumLength)) {
    throw new Error(`Formula case has an invalid ${label}`);
  }
}

function isFormulaCaseStatus(value: unknown): value is FormulaCaseStatus {
  return (
    value === "unrecognized" ||
    value === "provisional" ||
    value === "approved" ||
    value === "needs-human" ||
    value === "rejected" ||
    value === "stale"
  );
}

function isProviderValue(
  value: unknown,
  maximumLength: number,
): value is string {
  return (
    isNonEmptyString(value, maximumLength) && PROVIDER_VALUE_PATTERN.test(value)
  );
}

function isTimestamp(value: unknown): value is string {
  return isNonEmptyString(value, 100) && Number.isFinite(Date.parse(value));
}

function isId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

function isNonEmptyString(
  value: unknown,
  maximumLength: number,
): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maximumLength
  );
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
