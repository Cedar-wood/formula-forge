package org.formulaforge.android.provider

import android.content.Context
import java.net.URI
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.formulaforge.android.domain.ProviderProfile

internal const val PROVIDER_PROFILE_PREFS_NAME =
    "formula-forge-provider-profiles-v1"

interface ProviderProfileStore {
    fun list(): List<ProviderProfile>
    fun save(profile: ProviderProfile)
    fun delete(profileId: String)
}

class AndroidProviderProfileStore(context: Context) : ProviderProfileStore {
    private val preferences =
        context.getSharedPreferences(PROVIDER_PROFILE_PREFS_NAME, Context.MODE_PRIVATE)
    private val json = Json { ignoreUnknownKeys = false; encodeDefaults = true }

    override fun list(): List<ProviderProfile> = preferences.getString(KEY, null)
        ?.let { encoded -> runCatching { json.decodeFromString<List<ProviderProfile>>(encoded) }.getOrNull() }
        .orEmpty()
        .filter { runCatching { ProviderProfilePolicy.validate(it) }.isSuccess }

    override fun save(profile: ProviderProfile) {
        ProviderProfilePolicy.validate(profile)
        val profiles = list().filterNot { it.id == profile.id } + profile
        check(preferences.edit().putString(KEY, json.encodeToString(profiles.sortedBy { it.id })).commit())
    }

    override fun delete(profileId: String) {
        val profiles = list().filterNot { it.id == profileId }
        check(preferences.edit().putString(KEY, json.encodeToString(profiles)).commit())
    }

    private companion object {
        const val KEY = "profiles"
    }
}

object ProviderProfilePolicy {
    private val ID = Regex("^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")

    fun validate(profile: ProviderProfile) {
        require(ID.matches(profile.id)) { "Invalid profile ID" }
        require(profile.displayName.isNotBlank() && profile.displayName.length <= 120)
        require(profile.model.isNotBlank() && profile.model.length <= 300)
        require(ID.matches(profile.credentialRef)) { "Invalid credential reference" }
        require(profile.roles.isNotEmpty())
        require(profile.timeoutMs in 1_000..600_000)
        require(profile.concurrencyLimit in 1..4)
        require(profile.promptVersion.isNotBlank() && profile.promptVersion.length <= 120)
        require(profile.endpoint.length <= 2_000)
        val endpoint = runCatching { URI(profile.endpoint) }
            .getOrElse { throw IllegalArgumentException("Endpoint is not a valid URL") }
        validateEndpoint(endpoint)
    }

    fun validateEndpoint(uri: URI) {
        require(uri.isAbsolute && uri.host != null && uri.userInfo == null && uri.fragment == null && uri.rawQuery == null) {
            "Endpoint must be an absolute URL without credentials, queries, or fragments"
        }
        val scheme = uri.scheme.lowercase()
        val loopback = uri.host.equals("localhost", true) ||
            uri.host == "127.0.0.1" || uri.host == "::1" || uri.host == "[::1]"
        require(scheme == "https" || (scheme == "http" && loopback)) {
            "Only HTTPS endpoints and loopback HTTP are allowed"
        }
    }
}
