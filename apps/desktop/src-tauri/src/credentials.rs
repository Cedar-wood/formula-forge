use crate::error::{AppError, AppResult};

const KEYRING_SERVICE: &str = "org.formulaforge.desktop/provider-api";
const MAX_SECRET_BYTES: usize = 16 * 1024;

pub trait CredentialStore: Send + Sync {
    fn delete(&self, credential_ref: &str) -> AppResult<()>;
    fn get(&self, credential_ref: &str) -> AppResult<Option<String>>;
    fn has(&self, credential_ref: &str) -> AppResult<bool>;
    fn set(&self, credential_ref: &str, secret: &str) -> AppResult<()>;
}

pub struct SystemCredentialStore {
    service: &'static str,
}

impl SystemCredentialStore {
    pub fn new() -> Self {
        Self {
            service: KEYRING_SERVICE,
        }
    }

    fn entry(&self, credential_ref: &str) -> AppResult<keyring::Entry> {
        validate_credential_ref(credential_ref)?;
        keyring::Entry::new(self.service, credential_ref).map_err(|_| AppError::Credential)
    }
}

impl CredentialStore for SystemCredentialStore {
    fn delete(&self, credential_ref: &str) -> AppResult<()> {
        let entry = self.entry(credential_ref)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(AppError::Credential),
        }
    }

    fn get(&self, credential_ref: &str) -> AppResult<Option<String>> {
        let entry = self.entry(credential_ref)?;
        match entry.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(AppError::Credential),
        }
    }

    fn has(&self, credential_ref: &str) -> AppResult<bool> {
        self.get(credential_ref).map(|value| value.is_some())
    }

    fn set(&self, credential_ref: &str, secret: &str) -> AppResult<()> {
        if secret.is_empty() || secret.len() > MAX_SECRET_BYTES || secret.contains('\0') {
            return Err(AppError::InvalidInput("API 密钥长度无效"));
        }
        self.entry(credential_ref)?
            .set_password(secret)
            .map_err(|_| AppError::Credential)
    }
}

pub fn validate_credential_ref(value: &str) -> AppResult<()> {
    let valid = !value.is_empty()
        && value.len() <= 128
        && value.bytes().enumerate().all(|(index, byte)| {
            byte.is_ascii_alphanumeric() || (index > 0 && matches!(byte, b'-' | b'_'))
        });
    if valid {
        Ok(())
    } else {
        Err(AppError::InvalidInput("Profile ID 无效"))
    }
}
