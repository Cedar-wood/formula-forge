package org.formulaforge.android.security

interface CredentialStore {
    suspend fun put(credentialRef: String, secret: CharArray)
    suspend fun get(credentialRef: String): CharArray?
    suspend fun delete(credentialRef: String)
}

inline fun <T> CharArray.useSecret(block: (CharArray) -> T): T = try {
    block(this)
} finally {
    fill('\u0000')
}
