package org.formulaforge.android.domain

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
enum class ProviderAdapterId {
    @SerialName("openai-compatible")
    OPENAI_COMPATIBLE,

    @SerialName("anthropic")
    ANTHROPIC,
}

@Serializable
enum class ProviderRole {
    @SerialName("recognition")
    RECOGNITION,

    @SerialName("review")
    REVIEW,
}

@Serializable
data class ProviderProfile(
    val id: String,
    val displayName: String,
    val adapterId: ProviderAdapterId,
    val endpoint: String,
    val model: String,
    val credentialRef: String,
    val roles: Set<ProviderRole>,
    val timeoutMs: Long = 60_000,
    val concurrencyLimit: Int = 1,
    val promptVersion: String = "formula-v1",
)

@Serializable
data class NormalizedRect(
    val left: Float,
    val top: Float,
    val right: Float,
    val bottom: Float,
) {
    init {
        require(left in 0f..1f && top in 0f..1f && right in 0f..1f && bottom in 0f..1f)
        require(left < right && top < bottom)
    }
}

sealed interface RecognitionSource {
    val persistedUri: String

    data class Image(override val persistedUri: String) : RecognitionSource

    data class PdfRegion(
        override val persistedUri: String,
        val pageIndex: Int,
        val region: NormalizedRect,
    ) : RecognitionSource {
        init {
            require(pageIndex >= 0)
        }
    }
}

@Serializable
enum class FormulaCaseStatus {
    @SerialName("unrecognized") UNRECOGNIZED,
    @SerialName("provisional") PROVISIONAL,
    @SerialName("approved") APPROVED,
    @SerialName("needs-human") NEEDS_HUMAN,
    @SerialName("rejected") REJECTED,
    @SerialName("stale") STALE,
}

@Serializable
enum class FormulaCandidateSource {
    @SerialName("recognition") RECOGNITION,
    @SerialName("model-revision") MODEL_REVISION,
    @SerialName("human-edit") HUMAN_EDIT,
    @SerialName("legacy") LEGACY,
}

@Serializable
data class FormulaTokenUsage(
    val inputTokens: Int? = null,
    val outputTokens: Int? = null,
    val totalTokens: Int? = null,
)

@Serializable
data class FormulaRunError(
    val code: String,
    val message: String,
    val retryable: Boolean,
)

@Serializable
data class FormulaRun(
    val adapterId: String,
    val completedAt: String,
    val id: String,
    val model: String,
    val profileId: String,
    val promptVersion: String,
    val role: ProviderRole,
    val startedAt: String,
    val durationMs: Long? = null,
    val error: FormulaRunError? = null,
    val providerRequestId: String? = null,
    val usage: FormulaTokenUsage? = null,
)

@Serializable
data class FormulaCandidate(
    val createdAt: String,
    val id: String,
    val imageIdentity: String,
    val latex: String,
    val normalizedHash: String,
    val source: FormulaCandidateSource,
    val runId: String? = null,
    val supersedesCandidateId: String? = null,
)

@Serializable
enum class FormulaReviewKind {
    @SerialName("deterministic") DETERMINISTIC,
    @SerialName("model") MODEL,
    @SerialName("human") HUMAN,
}

@Serializable
enum class FormulaReviewDecision {
    @SerialName("accept") ACCEPT,
    @SerialName("reject") REJECT,
    @SerialName("abstain") ABSTAIN,
    @SerialName("revise") REVISE,
}

@Serializable
data class FormulaReview(
    val candidateId: String,
    val createdAt: String,
    val decision: FormulaReviewDecision,
    val id: String,
    val kind: FormulaReviewKind,
    val reason: String? = null,
    val revisionCandidateId: String? = null,
    val runId: String? = null,
)

@Serializable
data class FormulaCase(
    val candidates: List<FormulaCandidate>,
    val createdAt: String,
    val imageIdentity: String,
    val resultId: String,
    val revision: Int,
    val reviews: List<FormulaReview>,
    val runs: List<FormulaRun>,
    val schemaVersion: Int = 1,
    val status: FormulaCaseStatus,
    val updatedAt: String,
    val selectedCandidateId: String? = null,
)

data class FormulaImage(
    val bytes: ByteArray,
    val mimeType: String,
    val imageIdentity: String,
)
