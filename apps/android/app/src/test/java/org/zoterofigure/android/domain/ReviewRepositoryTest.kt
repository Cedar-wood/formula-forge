package org.formulaforge.android.domain

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Test

class ReviewRepositoryTest {
    private val workflow = FormulaCaseWorkflow(now = { "2026-08-27T00:00:00Z" })

    @Test
    fun `conflicting imported result IDs are retained as separate local records`() = runTest {
        val repository = InMemoryReviewRepository()
        repository.add(record("branch-a", "image-a"))
        repository.add(record("branch-b", "image-b"))

        assertEquals(2, repository.records.value.size)
        assertEquals(setOf("image-a", "image-b"), repository.records.value.map { it.formulaCase.imageIdentity }.toSet())
    }

    @Test(expected = FormulaConflictException::class)
    fun `repository rejects stale optimistic revision`() = runTest {
        val repository = InMemoryReviewRepository()
        repository.add(record("local-a", "image-a"))
        repository.update("local-a", 7) { it }
    }

    private fun record(localId: String, imageIdentity: String) = ReviewRecord(
        localId = localId,
        formulaCase = workflow.newCase("result-1", imageIdentity),
        image = byteArrayOf(1),
        source = ZfigSourceReference("source-1", "fingerprint"),
        pageIndex = 0,
        pageLabel = "1",
        rect = listOf(0f, 0f, 1f, 1f),
    )
}
