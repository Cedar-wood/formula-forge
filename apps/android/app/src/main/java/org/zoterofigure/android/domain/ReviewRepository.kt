package org.formulaforge.android.domain

import java.util.UUID
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

data class ReviewRecord(
    val localId: String,
    val formulaCase: FormulaCase,
    val image: ByteArray,
    val source: ZfigSourceReference,
    val pageIndex: Int,
    val pageLabel: String,
    val rect: List<Float>,
    val tag: String = "formula",
)

@kotlinx.serialization.Serializable
data class ZfigSourceReference(
    val id: String,
    val documentFingerprint: String,
    val attachmentKey: String? = null,
    val libraryID: Int? = null,
    val title: String? = null,
)

interface ReviewRepository {
    val records: StateFlow<List<ReviewRecord>>
    suspend fun add(record: ReviewRecord)
    suspend fun update(localId: String, expectedRevision: Int, transform: (FormulaCase) -> FormulaCase): ReviewRecord
    suspend fun get(localId: String): ReviewRecord
}

/**
 * Multiple local records may reference the same result ID. This is deliberate:
 * conflicting imported approvals are preserved for human reconciliation.
 */
class InMemoryReviewRepository : ReviewRepository {
    private val mutex = Mutex()
    private val mutableRecords = MutableStateFlow<List<ReviewRecord>>(emptyList())
    override val records = mutableRecords.asStateFlow()

    override suspend fun add(record: ReviewRecord) = mutex.withLock {
        require(mutableRecords.value.none { it.localId == record.localId })
        mutableRecords.value = mutableRecords.value + record.copy(image = record.image.copyOf())
    }

    override suspend fun update(
        localId: String,
        expectedRevision: Int,
        transform: (FormulaCase) -> FormulaCase,
    ): ReviewRecord = mutex.withLock {
        val index = mutableRecords.value.indexOfFirst { it.localId == localId }
        require(index >= 0) { "Unknown review record" }
        val current = mutableRecords.value[index]
        if (current.formulaCase.revision != expectedRevision) {
            throw FormulaConflictException("Formula case revision changed")
        }
        val updated = current.copy(formulaCase = transform(current.formulaCase))
        mutableRecords.value = mutableRecords.value.toMutableList().also { it[index] = updated }
        updated
    }

    override suspend fun get(localId: String): ReviewRecord = mutex.withLock {
        mutableRecords.value.firstOrNull { it.localId == localId }
            ?: throw IllegalArgumentException("Unknown review record")
    }

    companion object {
        fun localId(): String = UUID.randomUUID().toString()
    }
}
