package org.formulaforge.android.zfig

import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID
import java.util.zip.CRC32
import java.util.zip.ZipEntry
import java.util.zip.ZipInputStream
import java.util.zip.ZipOutputStream
import kotlinx.serialization.Serializable
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.formulaforge.android.domain.FormulaCase
import org.formulaforge.android.domain.FormulaCaseStatus
import org.formulaforge.android.domain.FormulaCaseWorkflow
import org.formulaforge.android.domain.ReviewRecord
import org.formulaforge.android.domain.ZfigSourceReference

internal const val ZFIG_GENERATOR = "formula-forge-android/0.1"

@Serializable
enum class ZfigPurpose(val wireValue: String) {
    REVIEW_TASK("review-task"),
    FINAL_RESULTS("final-results"),
}

@Serializable
data class ZfigManifest(
    val createdAt: String,
    val entries: List<ZfigEntry>,
    val generator: String,
    val packageId: String,
    val purpose: String,
    val schemaVersion: Int = 1,
    val sources: List<ZfigSourceReference>,
)

@Serializable
data class ZfigEntry(
    val caseFile: String,
    val caseSha256: String,
    val imageFile: String,
    val imageIdentity: String,
    val imageSha256: String,
    val pageIndex: Int,
    val pageLabel: String,
    val rect: List<Float>,
    val resultId: String,
    val sourceId: String,
    val tag: String,
)

data class ImportedZfigPackage(
    val manifest: ZfigManifest,
    val records: List<ReviewRecord>,
)

interface ZfigPackageCodec {
    fun export(records: List<ReviewRecord>, purpose: ZfigPurpose, output: OutputStream)
    fun decode(input: InputStream): ImportedZfigPackage
}

class SecureZfigPackageCodec(
    private val workflow: FormulaCaseWorkflow = FormulaCaseWorkflow(),
) : ZfigPackageCodec {
    private val json = Json {
        encodeDefaults = true
        explicitNulls = false
        ignoreUnknownKeys = false
    }

    override fun export(records: List<ReviewRecord>, purpose: ZfigPurpose, output: OutputStream) {
        require(records.isNotEmpty()) { ".zfig package has no formula entries" }
        val sources = records.map(ReviewRecord::source).distinctBy(ZfigSourceReference::id).sortedBy(ZfigSourceReference::id)
        require(records.groupBy { it.source.id }.values.all { sameId -> sameId.map { it.source }.distinct().size == 1 }) {
            "Conflicting .zfig source metadata"
        }
        sources.forEach(::validateSource)
        val archive = linkedMapOf<String, ByteArray>()
        val identities = mutableSetOf<String>()
        val entries = records.sortedWith(compareBy({ it.source.id }, { it.formulaCase.resultId })).map { record ->
            validateRecord(record, purpose)
            val identity = "${record.source.id}:${record.formulaCase.resultId}"
            require(identities.add(identity)) { "Duplicate .zfig formula" }
            val casePath = "cases/${record.source.id}/${record.formulaCase.resultId}.json"
            val imagePath = "images/${record.source.id}/${record.formulaCase.resultId}.png"
            validatePath(casePath)
            validatePath(imagePath)
            val caseBytes = json.encodeToString(record.formulaCase).toByteArray(Charsets.UTF_8)
            val imageBytes = record.image.copyOf()
            archive[casePath] = caseBytes
            archive[imagePath] = imageBytes
            ZfigEntry(
                caseFile = casePath,
                caseSha256 = sha256(caseBytes),
                imageFile = imagePath,
                imageIdentity = record.formulaCase.imageIdentity,
                imageSha256 = sha256(imageBytes),
                pageIndex = record.pageIndex,
                pageLabel = record.pageLabel,
                rect = record.rect,
                resultId = record.formulaCase.resultId,
                sourceId = record.source.id,
                tag = record.tag,
            )
        }
        val manifest = ZfigManifest(
            createdAt = Instant.now().toString(),
            entries = entries,
            generator = ZFIG_GENERATOR,
            packageId = "android-${UUID.randomUUID()}",
            purpose = purpose.wireValue,
            sources = sources,
        )
        archive.entries.sortedBy { it.key }.forEach { (_, bytes) ->
            require(bytes.size <= MAX_ENTRY_BYTES) { ".zfig entry exceeds the size limit" }
        }
        val manifestBytes = json.encodeToString(manifest).toByteArray(Charsets.UTF_8)
        require(manifestBytes.size <= MAX_MANIFEST_BYTES)
        ZipOutputStream(output.buffered()).use { zip ->
            writeStored(zip, "manifest.json", manifestBytes)
            archive.forEach { (path, bytes) -> writeStored(zip, path, bytes) }
        }
    }

    override fun decode(input: InputStream): ImportedZfigPackage {
        val files = linkedMapOf<String, ByteArray>()
        var totalBytes = 0L
        ZipInputStream(input.buffered()).use { zip ->
            while (true) {
                val entry = zip.nextEntry ?: break
                if (entry.isDirectory) throw ZfigFormatException("Directory entries are not allowed")
                if (entry.method != ZipEntry.STORED) throw ZfigFormatException("Only stored ZIP entries are supported")
                validatePath(entry.name)
                if (files.size >= MAX_ENTRIES || files.containsKey(entry.name)) {
                    throw ZfigFormatException("Too many or duplicate .zfig entries")
                }
                val bytes = readLimited(zip, MAX_ENTRY_BYTES)
                totalBytes += bytes.size
                if (totalBytes > MAX_TOTAL_BYTES) throw ZfigFormatException(".zfig archive exceeds the size limit")
                files[entry.name] = bytes
                zip.closeEntry()
            }
        }
        val manifestBytes = files["manifest.json"] ?: throw ZfigFormatException("manifest.json is missing")
        if (manifestBytes.size > MAX_MANIFEST_BYTES) throw ZfigFormatException("Manifest exceeds the size limit")
        val manifest = try {
            json.decodeFromString<ZfigManifest>(manifestBytes.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw ZfigFormatException("Manifest is invalid")
        }
        validateManifest(manifest)
        val sourceById = manifest.sources.associateBy(ZfigSourceReference::id)
        val expectedPaths = mutableSetOf("manifest.json")
        val records = manifest.entries.map { entry ->
            validateEntry(entry)
            val source = sourceById[entry.sourceId] ?: throw ZfigFormatException("Unknown source reference")
            if (!expectedPaths.add(entry.caseFile) || !expectedPaths.add(entry.imageFile)) {
                throw ZfigFormatException("Duplicate .zfig file reference")
            }
            val caseBytes = files[entry.caseFile] ?: throw ZfigFormatException("Formula case file is missing")
            val image = files[entry.imageFile] ?: throw ZfigFormatException("Formula image is missing")
            if (sha256(caseBytes) != entry.caseSha256 || sha256(image) != entry.imageSha256) {
                throw ZfigFormatException("Formula entry hash check failed")
            }
            val formulaCase = try {
                json.decodeFromString<FormulaCase>(caseBytes.toString(Charsets.UTF_8))
            } catch (_: Exception) {
                throw ZfigFormatException("Formula case is invalid")
            }
            validateFormulaCase(formulaCase, entry, manifest.purpose)
            ReviewRecord(
                localId = UUID.randomUUID().toString(),
                formulaCase = formulaCase,
                image = image.copyOf(),
                source = source,
                pageIndex = entry.pageIndex,
                pageLabel = entry.pageLabel,
                rect = entry.rect,
                tag = entry.tag,
            )
        }
        if (files.keys != expectedPaths) throw ZfigFormatException("Archive contains unreferenced files")
        return ImportedZfigPackage(manifest, records)
    }

    private fun validateManifest(manifest: ZfigManifest) {
        if (manifest.schemaVersion != 1 || manifest.entries.isEmpty() || manifest.sources.isEmpty()) {
            throw ZfigFormatException("Unsupported or empty .zfig manifest")
        }
        if (manifest.purpose != ZfigPurpose.REVIEW_TASK.wireValue && manifest.purpose != ZfigPurpose.FINAL_RESULTS.wireValue) {
            throw ZfigFormatException("Unsupported .zfig purpose")
        }
        if (!IDENTIFIER.matches(manifest.packageId) || manifest.generator.isBlank() || manifest.generator.length > 200) {
            throw ZfigFormatException("Invalid .zfig package identity")
        }
        runCatching { Instant.parse(manifest.createdAt) }.getOrElse { throw ZfigFormatException("Invalid creation timestamp") }
        manifest.sources.forEach(::validateSource)
        if (manifest.sources.map { it.id }.distinct().size != manifest.sources.size) {
            throw ZfigFormatException("Duplicate source ID")
        }
        if (manifest.entries.map { "${it.sourceId}:${it.resultId}" }.distinct().size != manifest.entries.size) {
            throw ZfigFormatException("Duplicate formula entry")
        }
    }

    private fun validateRecord(record: ReviewRecord, purpose: ZfigPurpose) {
        require(record.image.isNotEmpty())
        require(record.formulaCase.imageIdentity.isNotBlank())
        require(record.formulaCase.status != FormulaCaseStatus.STALE)
        require(record.pageIndex >= 0 && record.pageLabel.isNotBlank() && record.tag.isNotBlank())
        validateRect(record.rect)
        validateFormulaReferences(record.formulaCase)
        if (purpose == ZfigPurpose.FINAL_RESULTS) require(workflow.isHumanApproved(record.formulaCase))
    }

    private fun validateFormulaCase(case: FormulaCase, entry: ZfigEntry, purpose: String) {
        if (case.schemaVersion != 1 || case.resultId != entry.resultId || case.imageIdentity != entry.imageIdentity || case.status == FormulaCaseStatus.STALE) {
            throw ZfigFormatException("Formula case state is inconsistent")
        }
        validateFormulaReferences(case)
        if (purpose == ZfigPurpose.FINAL_RESULTS.wireValue && !workflow.isHumanApproved(case)) {
            throw ZfigFormatException("Final results contain an unapproved formula")
        }
    }

    private fun validateFormulaReferences(case: FormulaCase) {
        if (!CASE_IDENTIFIER.matches(case.resultId) || case.imageIdentity.isBlank() || case.revision < 0) {
            throw ZfigFormatException("Formula case identity is invalid")
        }
        val candidateIds = case.candidates.map { it.id }
        val runIds = case.runs.map { it.id }
        val reviewIds = case.reviews.map { it.id }
        if ((candidateIds + runIds + reviewIds).any { !CASE_IDENTIFIER.matches(it) } ||
            candidateIds.distinct().size != candidateIds.size || runIds.distinct().size != runIds.size || reviewIds.distinct().size != reviewIds.size
        ) {
            throw ZfigFormatException("Formula case contains duplicate IDs")
        }
        case.candidates.forEach { candidate ->
            if (!IDENTIFIER.matches(candidate.id) || candidate.imageIdentity != case.imageIdentity || candidate.latex.trim() != candidate.latex || candidate.normalizedHash != FormulaCaseWorkflow.normalizedLatexHash(candidate.latex)) {
                throw ZfigFormatException("Formula candidate is invalid")
            }
            if (candidate.runId != null && candidate.runId !in runIds) throw ZfigFormatException("Unknown candidate run")
            if (candidate.supersedesCandidateId != null && candidate.supersedesCandidateId !in candidateIds) throw ZfigFormatException("Unknown superseded candidate")
        }
        case.reviews.forEach { review ->
            if (review.candidateId !in candidateIds || (review.runId != null && review.runId !in runIds) ||
                (review.revisionCandidateId != null && review.revisionCandidateId !in candidateIds)
            ) throw ZfigFormatException("Formula review reference is invalid")
        }
        val selected = case.selectedCandidateId
        if (selected != null && selected !in candidateIds) throw ZfigFormatException("Selected candidate is unknown")
        if (case.status in setOf(FormulaCaseStatus.PROVISIONAL, FormulaCaseStatus.APPROVED, FormulaCaseStatus.NEEDS_HUMAN) && selected == null) {
            throw ZfigFormatException("Formula state requires a selected candidate")
        }
    }

    private fun validateEntry(entry: ZfigEntry) {
        validatePath(entry.caseFile)
        validatePath(entry.imageFile)
        if (!SHA256.matches(entry.caseSha256) || !SHA256.matches(entry.imageSha256) ||
            !CASE_IDENTIFIER.matches(entry.resultId) || !IDENTIFIER.matches(entry.sourceId) ||
            entry.imageIdentity.isBlank() || entry.pageIndex < 0 || entry.pageLabel.isBlank() || entry.tag.isBlank()
        ) throw ZfigFormatException("Formula manifest entry is invalid")
        validateRect(entry.rect)
    }

    private fun validateSource(source: ZfigSourceReference) {
        if (!IDENTIFIER.matches(source.id) || source.documentFingerprint.isBlank() || source.documentFingerprint.length > 500 ||
            (source.attachmentKey != null && !IDENTIFIER.matches(source.attachmentKey)) ||
            (source.libraryID != null && source.libraryID < 0)
        ) throw ZfigFormatException("Source reference is invalid")
    }

    private fun validateRect(rect: List<Float>) {
        if (rect.size != 4 || rect.any { !it.isFinite() } || rect[0] >= rect[2] || rect[1] >= rect[3]) {
            throw ZfigFormatException("Formula rectangle is invalid")
        }
    }

    private fun validatePath(path: String) {
        if (path.isBlank() || path.length > 500 || path.startsWith('/') || path.startsWith('\\') || '\\' in path || ':' in path ||
            path.split('/').any { it.isBlank() || it == "." || it == ".." }
        ) throw ZfigFormatException("Unsafe .zfig entry path")
    }

    private fun readLimited(input: InputStream, maximum: Int): ByteArray {
        val output = ByteArrayOutputStream()
        val buffer = ByteArray(16 * 1024)
        while (true) {
            val read = input.read(buffer)
            if (read < 0) break
            if (output.size() + read > maximum) throw ZfigFormatException(".zfig entry exceeds the size limit")
            output.write(buffer, 0, read)
        }
        return output.toByteArray()
    }

    private fun writeStored(zip: ZipOutputStream, path: String, bytes: ByteArray) {
        validatePath(path)
        val crc = CRC32().apply { update(bytes) }
        val entry = ZipEntry(path).apply {
            method = ZipEntry.STORED
            size = bytes.size.toLong()
            compressedSize = bytes.size.toLong()
            this.crc = crc.value
        }
        zip.putNextEntry(entry)
        zip.write(bytes)
        zip.closeEntry()
    }

    private fun sha256(bytes: ByteArray): String = MessageDigest.getInstance("SHA-256")
        .digest(bytes)
        .joinToString("") { "%02x".format(it) }

    private companion object {
        val IDENTIFIER = Regex("^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$")
        val CASE_IDENTIFIER = Regex("^[a-z0-9][a-z0-9-]{0,127}$")
        val SHA256 = Regex("^[a-f0-9]{64}$")
        const val MAX_ENTRIES = 5_000
        const val MAX_ENTRY_BYTES = 32 * 1024 * 1024
        const val MAX_MANIFEST_BYTES = 4 * 1024 * 1024
        const val MAX_TOTAL_BYTES = 128L * 1024L * 1024L
    }
}

class ZfigFormatException(message: String) : IllegalArgumentException(message)
