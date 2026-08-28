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

class AnthropicAdapter(
    private val transport: SafeHttpTransport = SafeHttpTransport(),
) : FormulaProviderAdapter {
    override val adapterId = ProviderAdapterId.ANTHROPIC

    override fun validateProfile(profile: ProviderProfile) {
        require(profile.adapterId == adapterId)
        ProviderProfilePolicy.validate(profile)
    }

    override suspend fun recognize(input: RecognitionRequest): RecognitionOutput {
        require(ProviderRole.RECOGNITION in input.profile.roles)
        validateProfile(input.profile)
        val response = invoke(input.profile, input.credential, RECOGNITION_PROMPT, input.image)
        val root = parse(response.body)
        return RecognitionOutput(
            latex = cleanLatex(content(root)),
            requestId = response.requestId,
            usage = root["usage"]?.jsonObject?.let { usage ->
                usageFrom(usage, "input_tokens", "output_tokens", "unused_total")?.let {
                    it.copy(totalTokens = (it.inputTokens ?: 0) + (it.outputTokens ?: 0))
                }
            },
        )
    }

    override suspend fun review(input: ReviewRequest): ReviewOutput {
        require(ProviderRole.REVIEW in input.profile.roles)
        validateProfile(input.profile)
        val response = invoke(input.profile, input.credential, reviewPrompt(input.candidateLatex), input.image)
        val root = parse(response.body)
        val (decision, reason, revised) = parseReviewJson(content(root))
        return ReviewOutput(
            decision = decision,
            reason = reason,
            revisedLatex = revised,
            requestId = response.requestId,
            usage = root["usage"]?.jsonObject?.let { usage ->
                usageFrom(usage, "input_tokens", "output_tokens", "unused_total")?.let {
                    it.copy(totalTokens = (it.inputTokens ?: 0) + (it.outputTokens ?: 0))
                }
            },
        )
    }

    private suspend fun invoke(
        profile: ProviderProfile,
        credential: CharArray,
        prompt: String,
        image: org.formulaforge.android.domain.FormulaImage,
    ): ProviderHttpResponse {
        val data = imageDataUrl(image).substringAfter("base64,")
        val body = buildJsonObject {
            put("model", profile.model)
            put("max_tokens", 2_048)
            put("temperature", 0)
            put("messages", buildJsonArray {
                add(buildJsonObject {
                    put("role", "user")
                    put("content", buildJsonArray {
                        add(buildJsonObject {
                            put("type", "image")
                            put("source", buildJsonObject {
                                put("type", "base64")
                                put("media_type", image.mimeType)
                                put("data", data)
                            })
                        })
                        add(buildJsonObject { put("type", "text"); put("text", prompt) })
                    })
                })
            })
        }.toString()
        return transport.postJson(
            endpoint = profile.endpoint,
            body = body,
            timeoutMs = profile.timeoutMs,
            fixedHeaders = mapOf(
                "x-api-key" to String(credential),
                "anthropic-version" to "2023-06-01",
            ),
        )
    }

    private fun parse(body: String) = try {
        PROVIDER_JSON.parseToJsonElement(body).jsonObject
    } catch (_: Exception) {
        throw ProviderCallException("invalid_response", "Provider returned invalid JSON", false)
    }

    private fun content(root: kotlinx.serialization.json.JsonObject): String = try {
        root["content"]!!.jsonArray
            .first { it.jsonObject["type"]?.jsonPrimitive?.content == "text" }
            .jsonObject["text"]!!.jsonPrimitive.content
    } catch (_: Exception) {
        throw ProviderCallException("invalid_response", "Provider response omitted text", false)
    }
}
