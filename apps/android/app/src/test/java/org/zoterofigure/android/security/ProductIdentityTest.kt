package org.formulaforge.android.security

import org.formulaforge.android.provider.PROVIDER_PROFILE_PREFS_NAME
import org.junit.Assert.assertEquals
import org.junit.Test

class ProductIdentityTest {
    @Test
    fun `credential and profile storage use Formula Forge namespaces`() {
        assertEquals(
            "formula-forge-provider-credential-ciphertexts-v1",
            PROVIDER_CREDENTIAL_PREFS_NAME,
        )
        assertEquals("formula-forge-provider-master-v1", PROVIDER_MASTER_KEY_ALIAS)
        assertEquals("formula-forge-provider-profiles-v1", PROVIDER_PROFILE_PREFS_NAME)
    }
}
