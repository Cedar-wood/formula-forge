package org.formulaforge.android.provider

import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.formulaforge.android.domain.ProviderAdapterId
import org.formulaforge.android.domain.ProviderProfile
import org.formulaforge.android.domain.ProviderRole

class OpenAiCompatibleAdapter(
    private val transport: SafeHttpTransport = SafeHttpTransport(),
) : FormulaProviderAdapter {
    override val adapterId = ProviderAdapterId.OPENAI_COMPATIBLE

    override fun validateProfile(profile: ProviderProfile) {
        require(profile.adapterId == adapterId)
        ProviderProfilePolicy.validate(profile)
    }

    override suspend fun recognize(input: RecognitionRequest): RecognitionOutput {
        require(ProviderRole.RECOGNITION in input.profile.roles)
        validateProfile(input.profile)
        val response = invoke(input.profile, input.credential, RECOGNITION_PROMPT, imageDataUrl(input.image))
        val root = parse(response.body)
        return RecognitionOutput(
            latex = cleanLatex(content(root)),
            requestId = response.requestId,
            usage = root["usage"]?.jsonObject?.let { usageFrom(it, "prompt_tokens", "completion_tokens", "total_tokens") },
        )
    }

    override suspend fun review(input: ReviewRequest): ReviewOutput {
        require(ProviderRole.REVIEW in input.profile.roles)
        validateProfile(input.profile)
        val response = invoke(input.profile, input.credential, reviewPrompt(input.candidateLatex), imageDataUrl(input.image))
        val root = parse(response.body)
        val (decision, reason, revised) = parseReviewJson(content(root))
        return ReviewOutput(
            decision = decision,
            reason = reason,
            revisedLatex = revised,
            requestId = response.requestId,
            usage = root["usage"]?.jsonObject?.let { usageFrom(it, "prompt_tokens", "completion_tokens", "total_tokens") },
        )
    }

    private suspend fun invoke(profile: ProviderProfile, credential: CharArray, prompt: String, imageUrl: String): ProviderHttpResponse {
        val body = buildJsonObject {
            put("model", profile.model)
            put("temperature", 0)
            put("messages", buildJsonArray {
                add(buildJsonObject {
                    put("role", "user")
                    put("content", buildJsonArray {
                        add(buildJsonObject { put("type", "text"); put("text", prompt) })
                        add(buildJsonObject {
                            put("type", "image_url")
                            put("image_url", buildJsonObject { put("url", imageUrl) })
                        })
                    })
                })
            })
        }.toString()
        return transport.postJson(
            endpoint = profile.endpoint,
            body = body,
            timeoutMs = profile.timeoutMs,
            fixedHeaders = mapOf("Authorization" to "Bearer ${String(credential)}"),
        )
    }

    private fun parse(body: String) = try {
        PROVIDER_JSON.parseToJsonElement(body).jsonObject
    } catch (_: Exception) {
        throw ProviderCallException("invalid_response", "Provider returned invalid JSON", false)
    }

    private fun content(root: kotlinx.serialization.json.JsonObject): String = try {
        root["choices"]!!.jsonArray.first().jsonObject["message"]!!.jsonObject["content"]!!.jsonPrimitive.content
    } catch (_: Exception) {
        throw ProviderCallException("invalid_response", "Provider response omitted content", false)
    }
}
