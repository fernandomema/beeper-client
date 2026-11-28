//! Marketplace de plugins, temas y estilos de mensaje.
//!
//! Los temas y estilos son datos. Un plugin ejecuta un programa, así que se
//! instala desde aquí y solo tras confirmar en un diálogo nativo con el comando a
//! la vista: la interfaz no puede saltarse esa confirmación.

use std::time::Duration;

use core_client::{plugin_dir, Plugin};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::AppHandle;

const BUNDLED: &str = include_str!("../../marketplace/catalog.json");
const MAX_BYTES: usize = 512 * 1024;

#[derive(Serialize, Deserialize, Default)]
pub struct Catalog {
    #[serde(default)]
    pub plugins: Vec<Value>,
    #[serde(default)]
    pub themes: Vec<Value>,
    #[serde(default)]
    pub styles: Vec<Value>,
}

async fn load(url: Option<&str>) -> Result<Catalog, String> {
    let Some(url) = url.filter(|u| !u.trim().is_empty()) else {
        return serde_json::from_str(BUNDLED).map_err(|e| e.to_string());
    };
    if !url.starts_with("https://") {
        return Err("el catálogo debe ser una dirección https".into());
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent("beeper-client")
        .build()
        .map_err(|e| e.to_string())?;
    let response = client.get(url).send().await.map_err(|e| e.to_string())?;
    let response = response.error_for_status().map_err(|e| e.to_string())?;
    let bytes = response.bytes().await.map_err(|e| e.to_string())?;
    if bytes.len() > MAX_BYTES {
        return Err("el catálogo es demasiado grande".into());
    }
    serde_json::from_slice(&bytes).map_err(|e| format!("catálogo no válido: {e}"))
}

#[tauri::command]
pub async fn market_catalog(url: Option<String>) -> Result<Catalog, String> {
    load(url.as_deref()).await
}

fn safe_id(id: &str) -> bool {
    (1..=48).contains(&id.len())
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// Texto del comando sin caracteres que puedan disimular lo que hace.
fn visible(command: &[String]) -> String {
    command
        .iter()
        .map(|a| {
            a.chars()
                .map(|c| if c.is_control() { '␤' } else { c })
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join("  ")
}

#[tauri::command]
pub async fn market_install(
    app: AppHandle,
    url: Option<String>,
    id: String,
) -> Result<bool, String> {
    if !safe_id(&id) {
        return Err("identificador de plugin no válido".into());
    }
    // El comando sale del catálogo que lee este proceso, no de lo que diga la interfaz.
    let catalog = load(url.as_deref()).await?;
    let entry = catalog
        .plugins
        .into_iter()
        .find(|p| p["id"] == id.as_str())
        .ok_or("el plugin no está en el catálogo")?;
    let plugin: Plugin = serde_json::from_value(entry).map_err(|e| e.to_string())?;
    if plugin.command.is_empty() || visible(&plugin.command).len() > 2000 {
        return Err("comando vacío o demasiado largo".into());
    }
    let message = format!(
        "«{}» ejecutará este programa en tu equipo, con tus permisos:\n\n{}\n\nInstálalo solo si entiendes lo que hace.",
        plugin.name,
        visible(&plugin.command)
    );
    let accepted = confirm_native(&app, message).await?;
    if !accepted {
        return Ok(false);
    }
    let dir = plugin_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let json = serde_json::to_vec_pretty(&plugin).map_err(|e| e.to_string())?;
    std::fs::write(dir.join(format!("{id}.json")), json).map_err(|e| e.to_string())?;
    Ok(true)
}

/// Diálogo de GTK, fuera del alcance de la página.
#[cfg(target_os = "linux")]
async fn confirm_native(app: &AppHandle, message: String) -> Result<bool, String> {
    let (answer, result) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        use gtk::prelude::*;
        let dialog = gtk::MessageDialog::new(
            None::<&gtk::Window>,
            gtk::DialogFlags::MODAL,
            gtk::MessageType::Warning,
            gtk::ButtonsType::None,
            // El texto lleva el comando: no debe interpretarse como formato.
            "",
        );
        dialog.set_title("Instalar plugin");
        dialog.set_text(Some(&message));
        dialog.add_button("Cancelar", gtk::ResponseType::Cancel);
        dialog.add_button("Instalar", gtk::ResponseType::Accept);
        dialog.set_default_response(gtk::ResponseType::Cancel);
        let answer = std::cell::Cell::new(Some(answer));
        dialog.connect_response(move |dialog, response| {
            if let Some(answer) = answer.take() {
                let _ = answer.send(response == gtk::ResponseType::Accept);
            }
            dialog.close();
        });
        dialog.show_all();
    })
    .map_err(|e| e.to_string())?;
    result.await.map_err(|e| e.to_string())
}

#[cfg(not(target_os = "linux"))]
async fn confirm_native(_app: &AppHandle, _message: String) -> Result<bool, String> {
    Err("instalar plugins aún no está disponible en este sistema".into())
}

#[tauri::command]
pub fn market_remove(id: String) -> Result<(), String> {
    if !safe_id(&id) {
        return Err("identificador de plugin no válido".into());
    }
    let path = plugin_dir()
        .map_err(|e| e.to_string())?
        .join(format!("{id}.json"));
    std::fs::remove_file(path).map_err(|e| e.to_string())
}
