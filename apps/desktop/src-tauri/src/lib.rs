mod commands;
mod credentials;
mod database;
mod error;
mod files;
mod state;
mod time;
mod zfig;
mod zotero;

use state::AppState;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let data_root = app.path().app_data_dir()?;
            let state = AppState::initialize(&data_root)
                .map_err(|error| Box::new(error) as Box<dyn std::error::Error>)?;
            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::delete_provider_credential,
            commands::export_zfig_package,
            commands::get_app_info,
            commands::has_provider_credential,
            commands::import_local_pdf,
            commands::import_zfig_package,
            commands::list_local_documents,
            commands::list_zfig_packages,
            commands::list_zotero_attachments,
            commands::probe_zotero_local_api,
            commands::store_provider_credential,
        ])
        .run(tauri::generate_context!())
        .expect("failed to run Formula Forge");
}
