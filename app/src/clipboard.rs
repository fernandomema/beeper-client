//! Portapapeles nativo: el del WebView no copia imágenes ni entrega las pegadas
//! desde un gestor de archivos.

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use tauri::{AppHandle, State};

use crate::AppState;

const MAX_BYTES: u64 = 100 * 1024 * 1024;

#[derive(Serialize)]
pub struct Pasted {
    name: String,
    mime: String,
    /// Contenido en base64.
    data: String,
}

fn mime_of(name: &str) -> &'static str {
    match name
        .rsplit('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "ogg" => "audio/ogg",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

/// GTK solo se puede usar desde el hilo principal.
#[cfg(target_os = "linux")]
async fn on_main<T: Send + 'static>(
    app: &AppHandle,
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    let (answer, result) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = answer.send(work());
    })
    .map_err(|e| e.to_string())?;
    result.await.map_err(|e| e.to_string())
}

#[cfg(target_os = "linux")]
#[tauri::command]
pub async fn copy_image(
    app: AppHandle,
    state: State<'_, AppState>,
    event_id: String,
) -> Result<(), String> {
    let session = crate::current(&state).await?;
    let bytes = session
        .attachment_bytes(&event_id)
        .await
        .map_err(|e| format!("{e:#}"))?;
    on_main(&app, move || {
        use gtk::gdk_pixbuf::prelude::PixbufLoaderExt;
        let loader = gtk::gdk_pixbuf::PixbufLoader::new();
        loader.write(&bytes).map_err(|e| e.to_string())?;
        loader.close().map_err(|e| e.to_string())?;
        let image = loader.pixbuf().ok_or("formato de imagen no admitido")?;
        let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
        clipboard.set_image(&image);
        // Pide al gestor del portapapeles que la conserve.
        clipboard.store();
        Ok(())
    })
    .await?
}

#[cfg(target_os = "linux")]
enum Source {
    Files(Vec<std::path::PathBuf>),
    Image(Vec<u8>),
    Nothing,
}

/// Lo que haya para pegar: archivos copiados o una imagen. Vacío si solo hay texto.
/// Quien llama muestra una vista previa y pide confirmación antes de enviar.
#[cfg(target_os = "linux")]
#[tauri::command]
pub async fn read_clipboard(app: AppHandle) -> Result<Vec<Pasted>, String> {
    let source = on_main(&app, || {
        let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
        let mut uris: Vec<String> = clipboard
            .wait_for_uris()
            .iter()
            .map(|u| u.to_string())
            .collect();
        // Algunos gestores copian la ruta como texto.
        if uris.is_empty() {
            let text = clipboard
                .wait_for_text()
                .map(|t| t.to_string())
                .unwrap_or_default();
            uris = text
                .lines()
                .filter(|l| {
                    l.starts_with("file://")
                        || (l.starts_with('/') && mime_of(l) != "application/octet-stream")
                })
                .map(ToOwned::to_owned)
                .collect();
        }
        let files: Vec<_> = uris
            .iter()
            .filter_map(|u| {
                if u.starts_with('/') {
                    Some(std::path::PathBuf::from(u))
                } else {
                    gtk::glib::filename_from_uri(u).ok().map(|(path, _)| path)
                }
            })
            .filter(|p| p.is_file())
            .take(10)
            .collect();
        if !files.is_empty() {
            return Source::Files(files);
        }
        let image = clipboard.wait_for_image();
        match image.and_then(|i| i.save_to_bufferv("png", &[]).ok()) {
            Some(png) => Source::Image(png),
            None => Source::Nothing,
        }
    })
    .await?;

    match source {
        Source::Nothing => Ok(Vec::new()),
        Source::Image(png) => Ok(vec![Pasted {
            name: "imagen-pegada.png".into(),
            mime: "image/png".into(),
            data: STANDARD.encode(png),
        }]),
        Source::Files(files) => files
            .into_iter()
            .map(|path| {
                let size = std::fs::metadata(&path).map_err(|e| e.to_string())?.len();
                if size > MAX_BYTES {
                    return Err("archivo demasiado grande para pegar".into());
                }
                let name = path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned();
                let data = std::fs::read(&path).map_err(|e| e.to_string())?;
                Ok(Pasted {
                    mime: mime_of(&name).into(),
                    name,
                    data: STANDARD.encode(data),
                })
            })
            .collect(),
    }
}

#[cfg(not(target_os = "linux"))]
#[tauri::command]
pub async fn copy_image(_state: State<'_, AppState>, _event_id: String) -> Result<(), String> {
    Err("copiar imágenes aún no está disponible en este sistema".into())
}

#[cfg(not(target_os = "linux"))]
#[tauri::command]
pub async fn read_clipboard() -> Result<Vec<Pasted>, String> {
    Ok(Vec::new())
}
