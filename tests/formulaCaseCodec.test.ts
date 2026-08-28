import * as assert from "node:assert/strict";
import test from "node:test";
import {
  getFormulaLatexHash,
  isFormulaCaseHumanApproved,
  type FormulaCase,
} from "../src/domain/formulaCases";
import {
  createLegacyFormulaCase,
  decodeFormulaCase,
  FORMULA_CASE_SCHEMA_VERSION,
  FormulaCaseParseError,
  getProjectedFormulaLatex,
  serializeFormulaCase,
} from "../src/services/formula/cases/formulaCaseCodec";

const resultId = "1-formula";
const imageIdentity = "image-v1";
const now = "2026-08-27T00:00:00.000Z";

test("round-trips a legacy provisional case and projects its selection", () => {
  const formulaCase = createLegacyFormulaCase(
    resultId,
    imageIdentity,
    "  x^2   + y^2  ",
    now,
  );
  const decoded = decodeFormulaCase(
    serializeFormulaCase(formulaCase),
    resultId,
  );

  assert.equal(decoded.schemaVersion, FORMULA_CASE_SCHEMA_VERSION);
  assert.equal(decoded.status, "provisional");
  assert.equal(decoded.revision, 1);
  assert.equal(decoded.candidates[0].latex, "x^2   + y^2");
  assert.equal(
    decoded.candidates[0].normalizedHash,
    getFormulaLatexHash("x^2 + y^2"),
  );
  assert.equal(getProjectedFormulaLatex(decoded, imageIdentity), "x^2   + y^2");
  assert.equal(getProjectedFormulaLatex(decoded, "changed-image"), undefined);
});

test("serialization strips unrecognized request and credential fields", () => {
  const formulaCase = createLegacyFormulaCase(
    resultId,
    imageIdentity,
    "x",
    now,
  ) as FormulaCase & Record<string, unknown>;
  formulaCase.authorization = "Bearer secret";
  (
    formulaCase.candidates[0] as unknown as Record<string, unknown>
  ).imageBase64 = "secret-image";

  const source = serializeFormulaCase(formulaCase);

  assert.equal(source.includes("Bearer secret"), false);
  assert.equal(source.includes("secret-image"), false);
});

test("formal output requires a human-approved candidate for the current image", () => {
  const formulaCase = createLegacyFormulaCase(
    resultId,
    imageIdentity,
    "x",
    now,
  );
  const candidateId = formulaCase.selectedCandidateId!;
  formulaCase.status = "approved";
  formulaCase.reviews.push({
    candidateId,
    createdAt: now,
    decision: "accept",
    id: "human-review",
    kind: "human",
  });

  assert.equal(isFormulaCaseHumanApproved(formulaCase), true);

  formulaCase.candidates[0].imageIdentity = "old-image";
  assert.equal(isFormulaCaseHumanApproved(formulaCase), false);

  formulaCase.candidates[0].imageIdentity = imageIdentity;
  formulaCase.reviews[0].kind = "model";
  assert.equal(isFormulaCaseHumanApproved(formulaCase), false);
});

test("rejects broken references, duplicate IDs, and future schemas", () => {
  const formulaCase = createLegacyFormulaCase(
    resultId,
    imageIdentity,
    "x",
    now,
  );
  assert.throws(
    () =>
      decodeFormulaCase(
        JSON.stringify({
          ...formulaCase,
          selectedCandidateId: "candidate-missing",
        }),
        resultId,
      ),
    (error: unknown) =>
      error instanceof FormulaCaseParseError &&
      error.reason === "contains invalid references",
  );
  assert.throws(
    () =>
      decodeFormulaCase(
        JSON.stringify({
          ...formulaCase,
          candidates: [formulaCase.candidates[0], formulaCase.candidates[0]],
        }),
        resultId,
      ),
    /duplicate candidate IDs/,
  );
  assert.throws(
    () =>
      decodeFormulaCase(
        JSON.stringify({ ...formulaCase, schemaVersion: 2 }),
        resultId,
      ),
    /schema 2 is newer than supported schema 1/,
  );
});
