use crate::{
    credentials::{CredentialStore, SystemCredentialStore},
    database::Database,
    error::AppResult,
    files::AppFileStore,
    zotero::ZoteroLocalClient,
};
use std::{fs, path::Path};

pub struct AppState {
    pub credentials: Box<dyn CredentialStore>,
    pub database: Database,
    pub files: AppFileStore,
    pub zotero: ZoteroLocalClient,
}

impl AppState {
    pub fn initialize(data_root: &Path) -> AppResult<Self> {
        fs::create_dir_all(data_root)?;
        let data_root = data_root.canonicalize()?;
        let database = Database::open(&data_root.join("state.sqlite3"))?;
        let files = AppFileStore::new(&data_root)?;
        let zotero = ZoteroLocalClient::new()?;
        Ok(Self {
            credentials: Box::new(SystemCredentialStore::new()),
            database,
            files,
            zotero,
        })
    }
}
