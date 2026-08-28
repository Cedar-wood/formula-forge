package org.formulaforge.android.domain

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class FormulaCaseWorkflowTest {
    private var sequence = 0
    private val workflow = FormulaCaseWorkflow(
        now = { "2026-08-27T00:00:0${sequence++}Z" },
        id = { prefix -> "$prefix-id${sequence++}" },
    )

    @Test
    fun `model output cannot approve a formula`() {
        val empty = workflow.newCase("result-1", "image-a")
        val recognized = workflow.appendModelCandidate(
            empty,
            empty.revision,
            empty.imageIdentity,
            "x^2",
            FormulaCandidateSource.RECOGNITION,
            run(ProviderRole.RECOGNITION, "run-recognition"),
        )
        val reviewed = workflow.recordModelReview(
            recognized,
            recognized.revision,
            recognized.imageIdentity,
            recognized.selectedCandidateId!!,
            FormulaReviewDecision.ACCEPT,
            null,
            run(ProviderRole.REVIEW, "run-review"),
        )

        assertEquals(FormulaCaseStatus.PROVISIONAL, reviewed.status)
        assertTrue(!workflow.isHumanApproved(reviewed))
    }

    @Test
    fun `late model candidate preserves human approval`() {
        val empty = workflow.newCase("result-1", "image-a")
        val first = workflow.appendModelCandidate(
            empty,
            0,
            "image-a",
            "x",
            FormulaCandidateSource.RECOGNITION,
            run(ProviderRole.RECOGNITION, "run-first"),
        )
        val approved = workflow.approve(first, first.revision, "image-a", first.selectedCandidateId!!)
        val late = workflow.appendModelCandidate(
            approved,
            approved.revision,
            "image-a",
            "y",
            FormulaCandidateSource.RECOGNITION,
            run(ProviderRole.RECOGNITION, "run-late"),
        )

        assertEquals(approved.selectedCandidateId, late.selectedCandidateId)
        assertEquals(FormulaCaseStatus.APPROVED, late.status)
        assertTrue(workflow.isHumanApproved(late))
    }

    @Test
    fun `approval is invalid when the selected candidate belongs to an old image`() {
        val empty = workflow.newCase("result-1", "image-a")
        val recognized = workflow.appendModelCandidate(
            empty,
            empty.revision,
            empty.imageIdentity,
            "x",
            FormulaCandidateSource.RECOGNITION,
            run(ProviderRole.RECOGNITION, "run-first"),
        )
        val approved = workflow.approve(
            recognized,
            recognized.revision,
            recognized.imageIdentity,
            recognized.selectedCandidateId!!,
        )
        val inconsistent = approved.copy(
            candidates = approved.candidates.map { it.copy(imageIdentity = "image-old") },
        )

        assertTrue(!workflow.isHumanApproved(inconsistent))
    }

    @Test(expected = FormulaConflictException::class)
    fun `stale revision is rejected`() {
        val empty = workflow.newCase("result-1", "image-a")
        workflow.appendModelCandidate(
            empty,
            99,
            "image-a",
            "x",
            FormulaCandidateSource.RECOGNITION,
            run(ProviderRole.RECOGNITION, "run-first"),
        )
    }

    @Test
    fun `hash matches desktop fnv normalization`() {
        assertEquals("fnv1a32-c4f34ee5", FormulaCaseWorkflow.normalizedLatexHash(" x  +   y "))
    }

    private fun run(role: ProviderRole, id: String) = FormulaRun(
        adapterId = "openai-compatible",
        completedAt = "2026-08-27T00:00:00Z",
        id = id,
        model = "test-model",
        profileId = "profile-1",
        promptVersion = "formula-v1",
        role = role,
        startedAt = "2026-08-27T00:00:00Z",
    )
}
