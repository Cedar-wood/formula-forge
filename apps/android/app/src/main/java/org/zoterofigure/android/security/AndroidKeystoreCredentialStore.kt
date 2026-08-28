package org.formulaforge.android.security

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.nio.ByteBuffer
import java.nio.CharBuffer
import java.nio.charset.StandardCharsets
import java.security.KeyStore
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal const val PROVIDER_CREDENTIAL_PREFS_NAME =
    "formula-forge-provider-credential-ciphertexts-v1"
internal const val PROVIDER_MASTER_KEY_ALIAS = "formula-forge-provider-master-v1"

/**
 * The AES key never leaves Android Keystore. SharedPreferences contains only
 * authenticated ciphertext and a random IV, never the provider secret itself.
 */
class AndroidKeystoreCredentialStore(context: Context) : CredentialStore {
    private val preferences =
        context.getSharedPreferences(PROVIDER_CREDENTIAL_PREFS_NAME, Context.MODE_PRIVATE)

    override suspend fun put(credentialRef: String, secret: CharArray) = withContext(Dispatchers.IO) {
        validateRef(credentialRef)
        require(secret.isNotEmpty())
        val encodedSecret = StandardCharsets.UTF_8.newEncoder().encode(CharBuffer.wrap(secret))
        val plaintext = ByteArray(encodedSecret.remaining()).also { encodedSecret.get(it) }
        try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
            val ciphertext = cipher.doFinal(plaintext)
            val payload = ByteBuffer.allocate(1 + cipher.iv.size + ciphertext.size)
                .put(cipher.iv.size.toByte())
                .put(cipher.iv)
                .put(ciphertext)
                .array()
            check(preferences.edit().putString(storageKey(credentialRef), Base64.encodeToString(payload, Base64.NO_WRAP)).commit())
        } finally {
            plaintext.fill(0)
        }
    }

    override suspend fun get(credentialRef: String): CharArray? = withContext(Dispatchers.IO) {
        validateRef(credentialRef)
        val encoded = preferences.getString(storageKey(credentialRef), null) ?: return@withContext null
        val payload = try {
            Base64.decode(encoded, Base64.NO_WRAP)
        } catch (_: IllegalArgumentException) {
            throw CredentialUnavailableException("Stored credential is corrupt")
        }
        try {
            val buffer = ByteBuffer.wrap(payload)
            val ivLength = buffer.get().toInt() and 0xff
            if (ivLength !in 12..32 || buffer.remaining() <= ivLength) {
                throw CredentialUnavailableException("Stored credential is corrupt")
            }
            val iv = ByteArray(ivLength).also(buffer::get)
            val ciphertext = ByteArray(buffer.remaining()).also(buffer::get)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
            val plaintext = cipher.doFinal(ciphertext)
            try {
                val decoded = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(plaintext))
                CharArray(decoded.remaining()).also { decoded.get(it) }
            } finally {
                plaintext.fill(0)
            }
        } catch (error: CredentialUnavailableException) {
            throw error
        } catch (_: Exception) {
            throw CredentialUnavailableException("Stored credential cannot be decrypted")
        } finally {
            payload.fill(0)
        }
    }

    override suspend fun delete(credentialRef: String) = withContext(Dispatchers.IO) {
        validateRef(credentialRef)
        check(preferences.edit().remove(storageKey(credentialRef)).commit())
    }

    @Synchronized
    private fun getOrCreateKey(): SecretKey {
        val keyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (keyStore.getKey(PROVIDER_MASTER_KEY_ALIAS, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(
                PROVIDER_MASTER_KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true)
                .build(),
        )
        return generator.generateKey()
    }

    private fun storageKey(credentialRef: String): String {
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(credentialRef.toByteArray(StandardCharsets.UTF_8))
        return "secret-" + digest.joinToString("") { "%02x".format(it) }
    }

    private fun validateRef(value: String) {
        require(REF.matches(value)) { "Invalid credential reference" }
    }

    companion object {
        private const val KEYSTORE = "AndroidKeyStore"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private val REF = Regex("^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
    }
}

class CredentialUnavailableException(message: String) : IllegalStateException(message)
