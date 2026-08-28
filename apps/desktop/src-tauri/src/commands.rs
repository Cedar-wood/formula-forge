use crate::{
    credentials::validate_credential_ref,
    database::{DocumentRecord, ZfigPackageRecord, DATABASE_SCHEMA_VERSION},
    error::{AppError, AppResult},
    state::AppState,
    zotero::{ZoteroAttachmentPage, ZoteroAttachmentRequest, ZoteroProbe},
};
use serde::Serialize;
use tauri::State;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    database_schema_version: u32,
    name: &'static str,
    version: &'static str,
}

#[tauri::command]
pub fn get_app_info() -> AppInfo {
    AppInfo {
        database_schema_version: DATABASE_SCHEMA_VERSION,
        name: "Formula Forge",
        version: env!("CARGO_PKG_VERSION"),
    }
}

#[tauri::command]
pub fn import_local_pdf(state: State<'_, AppState>) -> AppResult<Option<DocumentRecord>> {
    let selected = rfd::FileDialog::new()
        .set_title("导入本地 PDF")
        .add_filter("PDF document", &["pdf"])
        .pick_file();
    selected
        .as_deref()
        .map(|path| state.files.import_pdf(&state.database, path))
        .transpose()
}

#[tauri::command]
pub fn list_local_documents(state: State<'_, AppState>) -> AppResult<Vec<DocumentRecord>> {
    state.database.list_documents()
}

#[tauri::command]
pub async fn probe_zotero_local_api(state: State<'_, AppState>) -> AppResult<ZoteroProbe> {
    state.zotero.probe().await
}

#[tauri::command]
pub async fn list_zotero_attachments(
    state: State<'_, AppState>,
    request: ZoteroAttachmentRequest,
) -> AppResult<ZoteroAttachmentPage> {
    state
        .zotero
        .list_attachments(&state.database, request)
        .await
}

#[tauri::command]
pub fn import_zfig_package(state: State<'_, AppState>) -> AppResult<Option<ZfigPackageRecord>> {
    let selected = rfd::FileDialog::new()
        .set_title("导入 .zfig 审阅任务包")
        .add_filter("Formula Forge task", &["zfig"])
        .pick_file();
    selected
        .as_deref()
        .map(|path| state.files.import_zfig(&state.database, path))
        .transpose()
}

#[tauri::command]
pub fn list_zfig_packages(state: State<'_, AppState>) -> AppResult<Vec<ZfigPackageRecord>> {
    state.database.list_zfig_packages()
}

#[tauri::command]
pub fn export_zfig_package(state: State<'_, AppState>, id: String) -> AppResult<bool> {
    let record = state.database.get_zfig(&id)?.ok_or(AppError::NotFound)?;
    let selected = rfd::FileDialog::new()
        .set_title("导出 .zfig 副本")
        .set_file_name(format!("{}.zfig", record.package_id))
        .add_filter("Formula Forge task", &["zfig"])
        .save_file();
    let Some(destination) = selected else {
        return Ok(false);
    };
    state
        .files
        .export_zfig(&state.database, &id, &destination)?;
    Ok(true)
}

#[tauri::command]
pub fn store_provider_credential(
    state: State<'_, AppState>,
    profile_id: String,
    secret: String,
) -> AppResult<()> {
    validate_credential_ref(&profile_id)?;
    state.credentials.set(&profile_id, &secret)?;
    let verified = state
        .credentials
        .get(&profile_id)?
        .is_some_and(|stored| stored == secret);
    if verified {
        Ok(())
    } else {
        Err(AppError::Credential)
    }
}

#[tauri::command]
pub fn has_provider_credential(
    state: State<'_, AppState>,
    profile_id: String,
) -> AppResult<bool> {
    validate_credential_ref(&profile_id)?;
    state.credentials.has(&profile_id)
}

#[tauri::command]
pub fn delete_provider_credential(
    state: State<'_, AppState>,
    profile_id: String,
) -> AppResult<()> {
    validate_credential_ref(&profile_id)?;
    state.credentials.delete(&profile_id)
}
