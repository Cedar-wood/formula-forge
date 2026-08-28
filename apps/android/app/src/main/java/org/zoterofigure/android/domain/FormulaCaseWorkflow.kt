package org.formulaforge.android.domain

import java.time.Instant
import java.util.Locale
import java.util.UUID

class FormulaConflictException(message: String) : IllegalStateException(message)

/**
 * Pure case transitions. Provider output can add candidates or model reviews,
 * but only the human methods below can create an approved state.
 */
class FormulaCaseWorkflow(
    private val now: () -> String = { Instant.now().toString() },
    private val id: (String) -> String = { prefix -> "$prefix-${UUID.randomUUID()}" },
) {
    fun newCase(resultId: String, imageIdentity: String): FormulaCase {
        require(IDENTIFIER.matches(resultId))
        require(imageIdentity.isNotBlank())
        val timestamp = now()
        return FormulaCase(
            candidates = emptyList(),
            createdAt = timestamp,
            imageIdentity = imageIdentity,
            resultId = resultId,
            revision = 0,
            reviews = emptyList(),
            runs = emptyList(),
            status = FormulaCaseStatus.UNRECOGNIZED,
            updatedAt = timestamp,
        )
    }

    fun appendModelCandidate(
        case: FormulaCase,
        expectedRevision: Int,
        expectedImageIdentity: String,
        latex: String,
        source: FormulaCandidateSource,
        run: FormulaRun,
        supersedesCandidateId: String? = null,
    ): FormulaCase {
        require(source == FormulaCandidateSource.RECOGNITION || source == FormulaCandidateSource.MODEL_REVISION)
        checkLock(case, expectedRevision, expectedImageIdentity)
        require(run.role == ProviderRole.RECOGNITION || source == FormulaCandidateSource.MODEL_REVISION)
        return appendCandidate(case, latex, source, run, supersedesCandidateId)
    }

    fun recordModelReview(
        case: FormulaCase,
        expectedRevision: Int,
        expectedImageIdentity: String,
        candidateId: String,
        decision: FormulaReviewDecision,
        reason: String?,
        run: FormulaRun,
        revisionCandidateId: String? = null,
    ): FormulaCase {
        checkLock(case, expectedRevision, expectedImageIdentity)
        require(case.candidates.any { it.id == candidateId })
        require(revisionCandidateId == null || case.candidates.any { it.id == revisionCandidateId })
        require(run.role == ProviderRole.REVIEW)
        val review = FormulaReview(
            candidateId = candidateId,
            createdAt = now(),
            decision = decision,
            id = id("review"),
            kind = FormulaReviewKind.MODEL,
            reason = reason?.trim()?.takeIf(String::isNotEmpty),
            revisionCandidateId = revisionCandidateId,
            runId = run.id,
        )
        val status = when {
            case.status == FormulaCaseStatus.APPROVED -> FormulaCaseStatus.APPROVED
            decision == FormulaReviewDecision.ACCEPT -> case.status
            else -> FormulaCaseStatus.NEEDS_HUMAN
        }
        return case.copy(
            revision = case.revision + 1,
            reviews = case.reviews + review,
            runs = appendRun(case.runs, run),
            status = status,
            updatedAt = review.createdAt,
        )
    }

    fun saveHumanEditAndApprove(
        case: FormulaCase,
        expectedRevision: Int,
        expectedImageIdentity: String,
        latex: String,
        reason: String? = null,
    ): FormulaCase {
        checkLock(case, expectedRevision, expectedImageIdentity)
        val edited = appendCandidate(
            case = case,
            latex = latex,
            source = FormulaCandidateSource.HUMAN_EDIT,
            run = null,
            supersedesCandidateId = case.selectedCandidateId,
        )
        return approve(edited, edited.revision, expectedImageIdentity, edited.selectedCandidateId!!, reason)
    }

    fun approve(
        case: FormulaCase,
        expectedRevision: Int,
        expectedImageIdentity: String,
        candidateId: String,
        reason: String? = null,
    ): FormulaCase {
        checkLock(case, expectedRevision, expectedImageIdentity)
        require(case.candidates.any { it.id == candidateId })
        val review = humanReview(candidateId, FormulaReviewDecision.ACCEPT, reason)
        return case.copy(
            revision = case.revision + 1,
            reviews = case.reviews + review,
            selectedCandidateId = candidateId,
            status = FormulaCaseStatus.APPROVED,
            updatedAt = review.createdAt,
        )
    }

    fun reject(
        case: FormulaCase,
        expectedRevision: Int,
        expectedImageIdentity: String,
        candidateId: String,
        reason: String? = null,
    ): FormulaCase {
        checkLock(case, expectedRevision, expectedImageIdentity)
        require(case.candidates.any { it.id == candidateId })
        val review = humanReview(candidateId, FormulaReviewDecision.REJECT, reason)
        return case.copy(
            revision = case.revision + 1,
            reviews = case.reviews + review,
            status = FormulaCaseStatus.REJECTED,
            updatedAt = review.createdAt,
        )
    }

    fun markStale(case: FormulaCase, newImageIdentity: String): FormulaCase {
        require(newImageIdentity.isNotBlank())
        if (newImageIdentity == case.imageIdentity) return case
        return case.copy(
            imageIdentity = newImageIdentity,
            revision = case.revision + 1,
            status = FormulaCaseStatus.STALE,
            updatedAt = now(),
        )
    }

    fun isHumanApproved(case: FormulaCase): Boolean {
        val selected = case.selectedCandidateId ?: return false
        val candidate = case.candidates.firstOrNull { it.id == selected } ?: return false
        return case.status == FormulaCaseStatus.APPROVED &&
            candidate.imageIdentity == case.imageIdentity &&
            case.reviews.any {
            it.kind == FormulaReviewKind.HUMAN &&
                it.decision == FormulaReviewDecision.ACCEPT &&
                it.candidateId == selected
            }
    }

    private fun appendCandidate(
        case: FormulaCase,
        latex: String,
        source: FormulaCandidateSource,
        run: FormulaRun?,
        supersedesCandidateId: String?,
    ): FormulaCase {
        val normalizedLatex = latex.trim()
        require(normalizedLatex.isNotEmpty() && normalizedLatex.length <= 100_000)
        val timestamp = now()
        val candidate = FormulaCandidate(
            createdAt = timestamp,
            id = id("candidate"),
            imageIdentity = case.imageIdentity,
            latex = normalizedLatex,
            normalizedHash = normalizedLatexHash(normalizedLatex),
            source = source,
            runId = run?.id,
            supersedesCandidateId = supersedesCandidateId,
        )
        val protectApproval = case.status == FormulaCaseStatus.APPROVED && source != FormulaCandidateSource.HUMAN_EDIT
        return case.copy(
            candidates = case.candidates + candidate,
            revision = case.revision + 1,
            runs = if (run == null) case.runs else appendRun(case.runs, run),
            selectedCandidateId = if (protectApproval) case.selectedCandidateId else candidate.id,
            status = if (protectApproval) FormulaCaseStatus.APPROVED else FormulaCaseStatus.PROVISIONAL,
            updatedAt = timestamp,
        )
    }

    private fun appendRun(runs: List<FormulaRun>, run: FormulaRun): List<FormulaRun> {
        val existing = runs.firstOrNull { it.id == run.id }
        if (existing != null) {
            require(existing == run)
            return runs
        }
        return runs + run
    }

    private fun humanReview(
        candidateId: String,
        decision: FormulaReviewDecision,
        reason: String?,
    ) = FormulaReview(
        candidateId = candidateId,
        createdAt = now(),
        decision = decision,
        id = id("review"),
        kind = FormulaReviewKind.HUMAN,
        reason = reason?.trim()?.takeIf(String::isNotEmpty),
    )

    private fun checkLock(case: FormulaCase, revision: Int, imageIdentity: String) {
        if (case.revision != revision || case.imageIdentity != imageIdentity) {
            throw FormulaConflictException("Formula case changed while the operation was running")
        }
        if (case.status == FormulaCaseStatus.STALE) {
            throw FormulaConflictException("Formula image is stale")
        }
    }

    companion object {
        private val IDENTIFIER = Regex("^[a-z0-9][a-z0-9-]{0,127}$")

        fun normalizedLatexHash(latex: String): String {
            val normalized = latex.trim().replace(Regex("\\s+"), " ")
            var hash = 0x811c9dc5.toInt()
            normalized.forEach { character ->
                hash = (hash xor character.code) * 16_777_619
            }
            return "fnv1a32-${String.format(Locale.ROOT, "%08x", hash.toUInt().toLong())}"
        }
    }
}
