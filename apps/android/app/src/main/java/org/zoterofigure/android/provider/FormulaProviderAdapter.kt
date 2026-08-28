package org.formulaforge.android.provider

import org.formulaforge.android.domain.FormulaImage
import org.formulaforge.android.domain.FormulaReviewDecision
import org.formulaforge.android.domain.FormulaTokenUsage
import org.formulaforge.android.domain.ProviderAdapterId
import org.formulaforge.android.domain.ProviderProfile

interface FormulaProviderAdapter {
    val adapterId: ProviderAdapterId
    fun validateProfile(profile: ProviderProfile)
    suspend fun recognize(input: RecognitionRequest): RecognitionOutput
    suspend fun review(input: ReviewRequest): ReviewOutput
}

data class RecognitionRequest(
    val profile: ProviderProfile,
    val credential: CharArray,
    val image: FormulaImage,
)

data class ReviewRequest(
    val profile: ProviderProfile,
    val credential: CharArray,
    val image: FormulaImage,
    val candidateLatex: String,
)

data class RecognitionOutput(
    val latex: String,
    val requestId: String? = null,
    val usage: FormulaTokenUsage? = null,
)

data class ReviewOutput(
    val decision: FormulaReviewDecision,
    val reason: String? = null,
    val revisedLatex: String? = null,
    val requestId: String? = null,
    val usage: FormulaTokenUsage? = null,
)

class ProviderCallException(
    val code: String,
    override val message: String,
    val retryable: Boolean,
) : Exception(message)

class FormulaProviderRegistry(adapters: List<FormulaProviderAdapter>) {
    private val byId = adapters.associateBy { it.adapterId }

    init {
        require(byId.size == adapters.size)
    }

    fun get(profile: ProviderProfile): FormulaProviderAdapter =
        requireNotNull(byId[profile.adapterId]) { "Unsupported provider adapter" }
}
