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
const OFFICIAL: &str =
    "https://raw.githubusercontent.com/fernandomema/beeper-client/main/marketplace/catalog.json";
const MAX_BYTES: usize = 512 * 1024;
const MAX_LINKED: usize = 20;

#[derive(Serialize, Deserialize, Clone)]
pub struct Link {
    pub name: String,
    pub url: String,
}

#[derive(Serialize, Deserialize, Default)]
pub struct Catalog {
    #[serde(default)]
    pub plugins: Vec<Value>,
    #[serde(default)]
    pub themes: Vec<Value>,
    #[serde(default)]
    pub styles: Vec<Value>,
    /// Otros catálogos. Solo se siguen los del principal, no en cadena.
    #[serde(default)]
    pub catalogs: Vec<Link>,
    /// Catálogos enlazados que no se pudieron cargar.
    #[serde(default)]
    pub failed: Vec<String>,
    /// github, bundled (sin conexión) o custom.
    #[serde(default)]
    pub origin: String,
    /// Se sube al cambiar el catálogo incluido: manda el más reciente.
    #[serde(default)]
    pub revision: u32,
}

async fn fetch(client: &reqwest::Client, url: &str) -> Result<Catalog, String> {
    if !url.starts_with("https://") {
        return Err("el catálogo debe ser una dirección https".into());
    }
    let response = client.get(url).send().await.map_err(|e| e.to_string())?;
    let response = response.error_for_status().map_err(|e| e.to_string())?;
    let bytes = response.bytes().await.map_err(|e| e.to_string())?;
    if bytes.len() > MAX_BYTES {
        return Err("el catálogo es demasiado grande".into());
    }
    serde_json::from_slice(&bytes).map_err(|e| format!("catálogo no válido: {e}"))
}

/// Anota de qué catálogo viene cada entrada; no se fía de lo que traiga puesto.
fn tag(entries: &mut [Value], source: &str, name: &str) {
    for entry in entries {
        if let Some(object) = entry.as_object_mut() {
            object.insert("source".into(), source.into());
            object.insert("source_name".into(), name.into());
        }
    }
}

fn merge(into: &mut Catalog, mut from: Catalog, source: &str, name: &str) {
    for entries in [&mut from.plugins, &mut from.themes, &mut from.styles] {
        tag(entries, source, name);
    }
    into.plugins.append(&mut from.plugins);
    into.themes.append(&mut from.themes);
    into.styles.append(&mut from.styles);
}

/// El principal es el oficial (o el que ponga el usuario) más sus enlazados.
async fn load(url: Option<&str>) -> Result<Catalog, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent("beeper-client")
        .build()
        .map_err(|e| e.to_string())?;
    let custom = url.filter(|u| !u.trim().is_empty());
    let mut origin = if custom.is_some() { "custom" } else { "github" };
    let mut main = match fetch(&client, custom.unwrap_or(OFFICIAL)).await {
        Ok(catalog) if custom.is_none() => {
            // Una app más nueva que lo publicado en GitHub usa su copia.
            let bundled: Catalog = serde_json::from_str(BUNDLED).map_err(|e| e.to_string())?;
            if catalog.revision < bundled.revision {
                origin = "newer";
                bundled
            } else {
                catalog
            }
        }
        Ok(catalog) => catalog,
        // Sin red, o antes de publicarlo, vale la copia incluida.
        Err(_) if custom.is_none() => {
            origin = "bundled";
            serde_json::from_str(BUNDLED).map_err(|e| e.to_string())?
        }
        Err(e) => return Err(e),
    };
    let mut out = Catalog {
        origin: origin.into(),
        ..Catalog::default()
    };
    let linked: Vec<Link> = std::mem::take(&mut main.catalogs)
        .into_iter()
        .take(MAX_LINKED)
        .collect();
    let name = if custom.is_some() {
        "Personalizado"
    } else {
        "Oficial"
    };
    merge(&mut out, main, "", name);
    for link in &linked {
        let label: String = link
            .name
            .chars()
            .filter(|c| !c.is_control())
            .take(40)
            .collect();
        match fetch(&client, &link.url).await {
            Ok(catalog) => merge(&mut out, catalog, &link.url, &label),
            Err(_) => out.failed.push(label),
        }
    }
    out.catalogs = linked;
    Ok(out)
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
    source: String,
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
        .find(|p| p["id"] == id.as_str() && p["source"] == source.as_str())
        .ok_or("el plugin no está en el catálogo")?;
    let plugin: Plugin = serde_json::from_value(entry).map_err(|e| e.to_string())?;
    if plugin.command.is_empty() || visible(&plugin.command).len() > 2000 {
        return Err("comando vacío o demasiado largo".into());
    }
    let uses: Vec<&str> = plugin.requires.iter().map(|r| r.bin.as_str()).collect();
    let privacy = match plugin.privacy.as_str() {
        "local" => "Según su autor, todo se queda en tu equipo.",
        "internet" => "Envía datos a internet.",
        _ => "No indica si envía datos fuera.",
    };
    let message = format!(
        "¿Instalar «{}»?

{}
{}

Un plugin ejecuta programas en tu equipo con tus permisos. Instala solo los de fuentes en las que confíes.

Programas que usa: {}
Origen: {}

Detalles técnicos:
{}",
        plugin.name,
        plugin.description,
        privacy,
        if uses.is_empty() { "no los indica".to_owned() } else { uses.join(", ") },
        if source.is_empty() { url.as_deref().unwrap_or("catálogo oficial") } else { source.as_str() },
        visible(&plugin.command),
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
