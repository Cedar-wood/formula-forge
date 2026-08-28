package org.formulaforge.android.provider

import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

data class ProviderHttpResponse(
    val body: String,
    val requestId: String?,
)

class SafeHttpTransport(private val baseClient: OkHttpClient = OkHttpClient()) {
    suspend fun postJson(
        endpoint: String,
        body: String,
        timeoutMs: Long,
        fixedHeaders: Map<String, String>,
    ): ProviderHttpResponse {
        val client = baseClient.newBuilder()
            .followRedirects(false)
            .followSslRedirects(false)
            .callTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .build()
        var request = Request.Builder()
            .url(endpoint)
            .post(body.toRequestBody(JSON))
            .header("Accept", "application/json")
            .also { builder -> fixedHeaders.forEach { (name, value) -> builder.header(name, value) } }
            .build()
        var redirects = 0
        var retried = false
        while (true) {
            val response = try {
                client.await(request)
            } catch (_: IOException) {
                throw ProviderCallException("network_error", "Provider request failed", false)
            }
            val status = response.code
            if (status in 300..399) {
                val location = response.header("Location")
                val destination = location?.let(response.request.url::resolve)
                response.close()
                if (destination == null || redirects++ >= MAX_REDIRECTS) {
                    throw ProviderCallException("redirect_rejected", "Provider redirect was rejected", false)
                }
                val origin = request.url
                if (origin.scheme != destination.scheme || origin.host != destination.host || origin.port != destination.port) {
                    throw ProviderCallException("redirect_rejected", "Cross-origin provider redirect was rejected", false)
                }
                request = request.newBuilder().url(destination).build()
                continue
            }
            val retryAfterMs = retryAfterMillis(response.header("Retry-After"))
            if ((status == 429 || status == 503) && !retried && retryAfterMs != null) {
                response.close()
                retried = true
                delay(retryAfterMs)
                continue
            }
            response.use { safeResponse ->
                if (!safeResponse.isSuccessful) {
                    throw ProviderCallException(
                        code = "http_$status",
                        message = "Provider returned HTTP $status",
                        retryable = status == 429 || status == 503,
                    )
                }
                val responseBody = safeResponse.body
                    ?: throw ProviderCallException("invalid_response", "Provider returned an empty response", false)
                if (responseBody.contentLength() > MAX_RESPONSE_BYTES) {
                    throw ProviderCallException("response_too_large", "Provider response exceeded the size limit", false)
                }
                val source = responseBody.source()
                if (source.request(MAX_RESPONSE_BYTES + 1)) {
                    throw ProviderCallException("response_too_large", "Provider response exceeded the size limit", false)
                }
                val bytes = source.readByteArray()
                return ProviderHttpResponse(
                    body = bytes.toString(Charsets.UTF_8),
                    requestId = safeResponse.header("x-request-id") ?: safeResponse.header("request-id"),
                )
            }
        }
    }

    private suspend fun OkHttpClient.await(request: Request): Response = suspendCancellableCoroutine { continuation ->
        val call = newCall(request)
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, error: IOException) {
                if (continuation.isActive) continuation.resumeWithException(error)
            }

            override fun onResponse(call: Call, response: Response) {
                if (continuation.isActive) continuation.resume(response) else response.close()
            }
        })
    }

    private fun retryAfterMillis(header: String?): Long? {
        val seconds = header?.trim()?.toLongOrNull() ?: return null
        if (seconds < 0L || seconds > 30L) return null
        return seconds * 1_000L
    }

    private companion object {
        val JSON = "application/json; charset=utf-8".toMediaType()
        const val MAX_RESPONSE_BYTES = 2L * 1024L * 1024L
        const val MAX_REDIRECTS = 3
    }
}
