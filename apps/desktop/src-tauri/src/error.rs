use serde::ser::{Serialize, SerializeStruct, Serializer};
use thiserror::Error;

pub type AppResult<T> = Result<T, AppError>;

#[derive(Debug, Error)]
pub enum AppError {
    #[error("database operation failed")]
    Database(#[source] rusqlite::Error),
    #[error("system credential operation failed")]
    Credential,
    #[error("file operation failed")]
    File(#[source] std::io::Error),
    #[error("invalid input: {0}")]
    InvalidInput(&'static str),
    #[error("local service request failed")]
    Network(#[source] reqwest::Error),
    #[error("requested record was not found")]
    NotFound,
    #[error("the selected destination already exists")]
    DestinationExists,
    #[error("local Zotero returned HTTP {0}")]
    ZoteroStatus(u16),
    #[error("local Zotero response is invalid")]
    ZoteroResponse,
    #[error("portable package is invalid: {0}")]
    Zfig(&'static str),
}

impl AppError {
    fn code(&self) -> &'static str {
        match self {
            Self::Database(_) => "database-error",
            Self::Credential => "credential-error",
            Self::File(_) => "file-error",
            Self::InvalidInput(_) => "invalid-input",
            Self::Network(_) => "network-error",
            Self::NotFound => "not-found",
            Self::DestinationExists => "destination-exists",
            Self::ZoteroStatus(_) => "zotero-http-error",
            Self::ZoteroResponse => "zotero-response-error",
            Self::Zfig(_) => "zfig-error",
        }
    }

    fn safe_message(&self) -> String {
        match self {
            Self::InvalidInput(reason) => format!("输入无效：{reason}"),
            Self::NotFound => "没有找到指定记录".to_owned(),
            Self::DestinationExists => "目标文件已存在；为避免覆盖，请选择新文件名".to_owned(),
            Self::ZoteroStatus(status) => format!("Zotero Local API 返回 HTTP {status}"),
            Self::ZoteroResponse => "Zotero Local API 返回了不受支持的数据".to_owned(),
            Self::Zfig(reason) => format!(".zfig 校验失败：{reason}"),
            Self::Credential => "系统安全凭证存储不可用".to_owned(),
            Self::Database(_) => "本地数据库操作失败".to_owned(),
            Self::File(_) => "本地文件操作失败".to_owned(),
            Self::Network(_) => "无法连接 Zotero Local API".to_owned(),
        }
    }
}

impl Serialize for AppError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut state = serializer.serialize_struct("CommandError", 2)?;
        state.serialize_field("code", self.code())?;
        state.serialize_field("message", &self.safe_message())?;
        state.end()
    }
}

impl From<rusqlite::Error> for AppError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Database(value)
    }
}

impl From<std::io::Error> for AppError {
    fn from(value: std::io::Error) -> Self {
        Self::File(value)
    }
}

impl From<reqwest::Error> for AppError {
    fn from(value: reqwest::Error) -> Self {
        Self::Network(value)
    }
}
