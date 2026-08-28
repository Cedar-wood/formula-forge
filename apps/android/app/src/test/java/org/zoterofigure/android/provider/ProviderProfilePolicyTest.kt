package org.formulaforge.android.provider

import org.junit.Test
import org.formulaforge.android.domain.ProviderAdapterId
import org.formulaforge.android.domain.ProviderProfile
import org.formulaforge.android.domain.ProviderRole

class ProviderProfilePolicyTest {
    @Test
    fun `accepts https and loopback http`() {
        ProviderProfilePolicy.validate(profile("https://api.example.test/v1/chat/completions"))
        ProviderProfilePolicy.validate(profile("http://127.0.0.1:11434/v1/chat/completions"))
    }

    @Test(expected = IllegalArgumentException::class)
    fun `rejects remote plain http`() {
        ProviderProfilePolicy.validate(profile("http://api.example.test/v1/chat/completions"))
    }

    @Test(expected = IllegalArgumentException::class)
    fun `rejects url credentials`() {
        ProviderProfilePolicy.validate(profile("https://secret@example.test/v1/chat/completions"))
    }

    @Test(expected = IllegalArgumentException::class)
    fun `rejects query credentials and configuration`() {
        ProviderProfilePolicy.validate(profile("https://api.example.test/v1/chat/completions?api_key=secret"))
    }

    private fun profile(endpoint: String) = ProviderProfile(
        id = "profile-1",
        displayName = "Test",
        adapterId = ProviderAdapterId.OPENAI_COMPATIBLE,
        endpoint = endpoint,
        model = "model-1",
        credentialRef = "credential-1",
        roles = setOf(ProviderRole.RECOGNITION),
    )
}
