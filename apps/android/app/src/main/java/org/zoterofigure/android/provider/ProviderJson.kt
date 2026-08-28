package org.formulaforge.android.provider

import android.util.Base64
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.formulaforge.android.domain.FormulaImage
import org.formulaforge.android.domain.FormulaReviewDecision
import org.formulaforge.android.domain.FormulaTokenUsage

internal val PROVIDER_JSON = Json { ignoreUnknownKeys = true }

internal fun imageDataUrl(image: FormulaImage): String {
    require(image.mimeType == "image/png" || image.mimeType == "image/jpeg")
    return "data:${image.mimeType};base64,${Base64.encodeToString(image.bytes, Base64.NO_WRAP)}"
}

internal fun cleanLatex(value: String): String {
    val trimmed = value.trim()
        .removePrefix("```latex")
        .removePrefix("```tex")
        .removePrefix("```")
        .removeSuffix("```")
        .trim()
        .removePrefix("$$")
        .removeSuffix("$$")
        .trim()
    if (trimmed.isEmpty() || trimmed.length > 100_000) {
        throw ProviderCallException("invalid_response", "Provider returned invalid LaTeX", false)
    }
    return trimmed
}

internal fun parseReviewJson(value: String): Triple<FormulaReviewDecision, String?, String?> {
    val objectValue = try {
        PROVIDER_JSON.parseToJsonElement(value.trim().removePrefix("```json").removePrefix("```").removeSuffix("```").trim()).jsonObject
    } catch (_: Exception) {
        throw ProviderCallException("invalid_response", "Provider returned an invalid review", false)
    }
    val decision = when (objectValue["decision"]?.jsonPrimitive?.contentOrNull?.lowercase()) {
        "accept" -> FormulaReviewDecision.ACCEPT
        "reject" -> FormulaReviewDecision.REJECT
        "abstain" -> FormulaReviewDecision.ABSTAIN
        "revise" -> FormulaReviewDecision.REVISE
        else -> throw ProviderCallException("invalid_response", "Provider returned an invalid review decision", false)
    }
    val reason = objectValue["reason"]?.jsonPrimitive?.contentOrNull?.trim()?.take(10_000)?.takeIf(String::isNotEmpty)
    val revised = objectValue["revisedLatex"]?.jsonPrimitive?.contentOrNull?.let(::cleanLatex)
    if (decision == FormulaReviewDecision.REVISE && revised == null) {
        throw ProviderCallException("invalid_response", "Provider revision omitted LaTeX", false)
    }
    return Triple(decision, reason, revised)
}

internal fun usageFrom(objectValue: JsonObject, input: String, output: String, total: String): FormulaTokenUsage? {
    val inputTokens = objectValue[input]?.jsonPrimitive?.intOrNull
    val outputTokens = objectValue[output]?.jsonPrimitive?.intOrNull
    val totalTokens = objectValue[total]?.jsonPrimitive?.intOrNull
    if (inputTokens == null && outputTokens == null && totalTokens == null) return null
    return FormulaTokenUsage(inputTokens, outputTokens, totalTokens)
}

internal const val RECOGNITION_PROMPT =
    "Transcribe only the mathematical formula in this image as LaTeX. Return LaTeX only, without delimiters or explanation."

internal fun reviewPrompt(candidate: String) =
    "Review the candidate LaTeX against the image. Return compact JSON only: " +
        "{\"decision\":\"accept|reject|abstain|revise\",\"reason\":\"short reason\",\"revisedLatex\":\"required only for revise\"}. " +
        "Candidate LaTeX: $candidate"
