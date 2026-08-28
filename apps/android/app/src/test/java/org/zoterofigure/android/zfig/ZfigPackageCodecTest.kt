package org.formulaforge.android.zfig

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.util.zip.CRC32
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.formulaforge.android.domain.FormulaCandidateSource
import org.formulaforge.android.domain.FormulaCaseWorkflow
import org.formulaforge.android.domain.FormulaRun
import org.formulaforge.android.domain.ProviderRole
import org.formulaforge.android.domain.ReviewRecord
import org.formulaforge.android.domain.ZfigSourceReference

class ZfigPackageCodecTest {
    private val workflow = FormulaCaseWorkflow(
        now = { "2026-08-27T00:00:00Z" },
        id = { prefix -> "$prefix-test" },
    )
    private val codec = SecureZfigPackageCodec(workflow)

    @Test
    fun `review task round trips a provisional candidate`() {
        val output = ByteArrayOutputStream()
        codec.export(listOf(record(approved = false)), ZfigPurpose.REVIEW_TASK, output)
        val imported = codec.decode(ByteArrayInputStream(output.toByteArray()))

        assertEquals("review-task", imported.manifest.purpose)
        assertEquals("formula-forge-android/0.1", imported.manifest.generator)
        assertEquals("x^2", imported.records.single().formulaCase.candidates.single().latex)
    }

    @Test(expected = IllegalArgumentException::class)
    fun `final package rejects provisional candidate`() {
        codec.export(listOf(record(approved = false)), ZfigPurpose.FINAL_RESULTS, ByteArrayOutputStream())
    }

    @Test
    fun `final package accepts human approval`() {
        val output = ByteArrayOutputStream()
        codec.export(listOf(record(approved = true)), ZfigPurpose.FINAL_RESULTS, output)
        assertTrue(codec.decode(ByteArrayInputStream(output.toByteArray())).records.isNotEmpty())
    }

    @Test(expected = ZfigFormatException::class)
    fun `import rejects path traversal`() {
        val bytes = ByteArrayOutputStream().also { output ->
            ZipOutputStream(output).use { zip -> writeStored(zip, "../secret", byteArrayOf(1)) }
        }.toByteArray()
        codec.decode(ByteArrayInputStream(bytes))
    }

    private fun record(approved: Boolean): ReviewRecord {
        val empty = workflow.newCase("result-1", "image-hash")
        val candidate = workflow.appendModelCandidate(
            empty,
            0,
            "image-hash",
            "x^2",
            FormulaCandidateSource.RECOGNITION,
            FormulaRun(
                adapterId = "openai-compatible",
                completedAt = "2026-08-27T00:00:00Z",
                id = "run-test",
                model = "model",
                profileId = "profile-1",
                promptVersion = "formula-v1",
                role = ProviderRole.RECOGNITION,
                startedAt = "2026-08-27T00:00:00Z",
            ),
        )
        val formulaCase = if (approved) {
            workflow.approve(candidate, candidate.revision, "image-hash", candidate.selectedCandidateId!!)
        } else candidate
        return ReviewRecord(
            localId = "local-1",
            formulaCase = formulaCase,
            image = byteArrayOf(1, 2, 3),
            source = ZfigSourceReference("source-1", "fingerprint"),
            pageIndex = 0,
            pageLabel = "1",
            rect = listOf(0f, 0f, 1f, 1f),
        )
    }

    private fun writeStored(zip: ZipOutputStream, path: String, bytes: ByteArray) {
        val crc = CRC32().apply { update(bytes) }
        zip.putNextEntry(ZipEntry(path).apply {
            method = ZipEntry.STORED
            size = bytes.size.toLong()
            compressedSize = bytes.size.toLong()
            this.crc = crc.value
        })
        zip.write(bytes)
        zip.closeEntry()
    }
}
