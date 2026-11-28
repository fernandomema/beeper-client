//! Actualizaciones desde GitHub Releases. Cada paquete va firmado y la app solo
//! instala lo que verifica con la clave pública de `tauri.conf.json`.

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::UpdaterExt;

const CHANGELOG: &str = include_str!("../../CHANGELOG.md");

#[derive(Serialize)]
pub struct Update {
    version: String,
    notes: String,
}

#[derive(Serialize)]
pub struct About {
    version: String,
    changelog: &'static str,
}

#[tauri::command]
pub fn about(app: AppHandle) -> About {
    About {
        version: app.package_info().version.to_string(),
        changelog: CHANGELOG,
    }
}

#[tauri::command]
pub async fn check_update(app: AppHandle) -> Result<Option<Update>, String> {
    let updater = app.updater().map_err(|e| e.to_string())?;
    let found = updater.check().await.map_err(|e| e.to_string())?;
    Ok(found.map(|u| Update {
        version: u.version,
        notes: u.body.unwrap_or_default(),
    }))
}

/// Descarga, verifica la firma, instala y reinicia.
#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<(), String> {
    let updater = app.updater().map_err(|e| e.to_string())?;
    let update = updater
        .check()
        .await
        .map_err(|e| e.to_string())?
        .ok_or("no hay ninguna actualización")?;
    let mut downloaded = 0u64;
    let progress = app.clone();
    update
        .download_and_install(
            move |chunk, total| {
                downloaded += chunk as u64;
                let percent = total.map(|t| (downloaded * 100 / t.max(1)).min(100));
                let _ = progress.emit("update-progress", percent);
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;
    app.restart()
}
