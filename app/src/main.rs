#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod clipboard;
mod desktop;
mod market;
mod updater;

use core_client::{
    list_plugins, plugin_dir, program_available, Account, Device, ImageText, Invite, Message,
    Pinned, Plugin, Profile, RoomSummary, Session, Space, Sticker, StickerEdit, Storage,
    VerificationStatus,
};
use percent_encoding::percent_decode_str;
use serde_json::Value;
use tauri::{
    ipc::{InvokeBody, Request, Response},
    AppHandle, Emitter, Manager, State,
};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::Mutex;

#[derive(Default)]
pub(crate) struct AppState(Mutex<Option<Session>>);

type CmdResult<T> = Result<T, String>;

pub(crate) async fn current(state: &State<'_, AppState>) -> CmdResult<Session> {
    state
        .0
        .lock()
        .await
        .clone()
        .ok_or_else(|| "sin sesión".into())
}

fn start_sync(app: AppHandle, session: Session) {
    tauri::async_runtime::spawn(async move {
        session
            .sync_forever(|update| {
                if let Some(error) = &update.error {
                    eprintln!("error de sync: {error}");
                }
                let _ = app.emit("sync", update);
            })
            .await;
    });
}

/// Devuelve el usuario si había una sesión guardada. Arranca el sync una sola vez.
#[tauri::command]
async fn resume(app: AppHandle, state: State<'_, AppState>) -> CmdResult<Option<String>> {
    let mut slot = state.0.lock().await;
    if slot.is_none() {
        if let Some(session) = Session::restore().await.map_err(|e| e.to_string())? {
            start_sync(app, session.clone());
            *slot = Some(session);
        }
    }
    Ok(slot.as_ref().map(Session::user_id))
}

#[tauri::command]
async fn login(
    app: AppHandle,
    state: State<'_, AppState>,
    server: String,
    username: String,
    password: String,
) -> CmdResult<String> {
    let mut slot = state.0.lock().await;
    if slot.is_some() {
        return Err("ya hay una sesión".into());
    }
    let session = Session::login(server.trim(), username.trim(), &password)
        .await
        .map_err(|e| format!("{e:#}"))?;
    let user = session.user_id();
    start_sync(app, session.clone());
    *slot = Some(session);
    Ok(user)
}

#[tauri::command]
async fn recover(state: State<'_, AppState>, key: String) -> CmdResult<()> {
    current(&state)
        .await?
        .recover(key.trim())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn is_verified(state: State<'_, AppState>) -> CmdResult<bool> {
    current(&state)
        .await?
        .is_verified()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn verify_start(state: State<'_, AppState>) -> CmdResult<()> {
    current(&state)
        .await?
        .start_verification()
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn verify_status(state: State<'_, AppState>) -> CmdResult<VerificationStatus> {
    current(&state)
        .await?
        .verification_status()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn verify_confirm(state: State<'_, AppState>) -> CmdResult<()> {
    current(&state)
        .await?
        .confirm_verification()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn verify_cancel(state: State<'_, AppState>, mismatch: bool) -> CmdResult<()> {
    current(&state)
        .await?
        .cancel_verification(mismatch)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn rooms(state: State<'_, AppState>) -> CmdResult<Vec<RoomSummary>> {
    Ok(current(&state).await?.rooms().await)
}

#[tauri::command]
async fn room_avatar(state: State<'_, AppState>, room_id: String) -> CmdResult<Option<String>> {
    current(&state)
        .await?
        .room_avatar(&room_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn media(state: State<'_, AppState>, uri: String) -> CmdResult<Option<String>> {
    current(&state)
        .await?
        .media_data_url(&uri)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn messages(
    state: State<'_, AppState>,
    room_id: String,
    limit: Option<u32>,
) -> CmdResult<Vec<Message>> {
    current(&state)
        .await?
        .messages(&room_id, limit.unwrap_or(80))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn attachment(state: State<'_, AppState>, event_id: String) -> CmdResult<Response> {
    let bytes = current(&state).await?.attachment_bytes(&event_id).await;
    bytes.map(Response::new).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn save_attachment(state: State<'_, AppState>, event_id: String) -> CmdResult<String> {
    current(&state)
        .await?
        .save_attachment(&event_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn room_features(state: State<'_, AppState>, room_id: String) -> CmdResult<Value> {
    current(&state)
        .await?
        .room_features(&room_id)
        .await
        .map_err(|e| e.to_string())
}

/// El cuerpo es el archivo; los datos van en cabeceras codificadas como URI.
#[tauri::command]
async fn send_file(state: State<'_, AppState>, request: Request<'_>) -> CmdResult<()> {
    let header = |name: &str| {
        let value = request.headers().get(name).and_then(|v| v.to_str().ok());
        let value = value.ok_or_else(|| format!("falta la cabecera {name}"))?;
        percent_decode_str(value)
            .decode_utf8()
            .map(|v| v.into_owned())
            .map_err(|e| e.to_string())
    };
    let InvokeBody::Raw(data) = request.body() else {
        return Err("se esperaba un archivo".into());
    };
    let (room, name, mime) = (header("room")?, header("filename")?, header("mime")?);
    let caption = header("caption").unwrap_or_default();
    let session = current(&state).await?;
    session
        .send_file(&room, &name, &mime, data.clone(), &caption)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn profile(state: State<'_, AppState>, room_id: String) -> CmdResult<Profile> {
    current(&state)
        .await?
        .profile(&room_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn shared_media(state: State<'_, AppState>, room_id: String) -> CmdResult<Vec<Message>> {
    current(&state)
        .await?
        .shared_media(&room_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn accounts(state: State<'_, AppState>) -> CmdResult<Vec<Account>> {
    Ok(current(&state).await?.accounts().await)
}

#[tauri::command]
async fn bridge_chat(state: State<'_, AppState>, bridge: String) -> CmdResult<String> {
    current(&state)
        .await?
        .bridge_chat(&bridge)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn room_action(state: State<'_, AppState>, room_id: String, action: String) -> CmdResult<()> {
    current(&state)
        .await?
        .room_action(&room_id, &action)
        .await
        .map_err(|e| e.to_string())
}

/// Plugins instalados y la carpeta donde se buscan.
#[tauri::command]
fn plugins() -> CmdResult<(String, Vec<Plugin>)> {
    let dir = plugin_dir().map_err(|e| e.to_string())?;
    Ok((
        dir.display().to_string(),
        list_plugins().map_err(|e| e.to_string())?,
    ))
}

#[tauri::command]
async fn run_plugin(
    state: State<'_, AppState>,
    id: String,
    event_id: Option<String>,
    text: String,
) -> CmdResult<String> {
    let session = current(&state).await?;
    session
        .run_plugin(&id, event_id.as_deref(), &text)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn merged_chats(state: State<'_, AppState>) -> CmdResult<Vec<Vec<String>>> {
    Ok(current(&state).await?.merged_chats().await)
}

#[tauri::command]
async fn merge_chats(
    state: State<'_, AppState>,
    room_id: String,
    others: Vec<String>,
) -> CmdResult<Vec<Vec<String>>> {
    let session = current(&state).await?;
    session
        .merge_chats(&room_id, &others)
        .await
        .map_err(|e| e.to_string())
}

/// Abre en el navegador un enlace de un mensaje. Solo web y correo.
#[tauri::command]
fn open_url(app: AppHandle, url: String) -> CmdResult<()> {
    let allowed = ["https://", "http://", "mailto:"];
    if !allowed
        .iter()
        .any(|p| url.to_ascii_lowercase().starts_with(p))
    {
        return Err("tipo de enlace no permitido".into());
    }
    // En el AppImage, LD_LIBRARY_PATH apunta a librerías empaquetadas que rompen
    // las utilidades de xdg-open (tr, cut…) y acaba abriendo Firefox en vez del
    // navegador predeterminado; se lanza con el entorno limpio.
    #[cfg(target_os = "linux")]
    {
        let _ = &app;
        return std::process::Command::new("xdg-open")
            .arg(url)
            .env_remove("LD_LIBRARY_PATH")
            .env_remove("LD_PRELOAD")
            .env_remove("GIO_MODULE_DIR")
            .env(
                "PATH",
                std::env::var("PATH")
                    .unwrap_or_default()
                    .split(':')
                    .filter(|p| !p.contains("/.mount_"))
                    .collect::<Vec<_>>()
                    .join(":"),
            )
            .env(
                "XDG_DATA_DIRS",
                std::env::var("XDG_DATA_DIRS")
                    .unwrap_or_default()
                    .split(':')
                    .filter(|p| !p.contains("/.mount_"))
                    .collect::<Vec<_>>()
                    .join(":"),
            )
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string());
    }
    #[cfg(not(target_os = "linux"))]
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn react(
    state: State<'_, AppState>,
    room_id: String,
    event_id: String,
    key: String,
) -> CmdResult<()> {
    current(&state)
        .await?
        .react(&room_id, &event_id, &key)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn unreact(
    state: State<'_, AppState>,
    room_id: String,
    reaction_id: String,
) -> CmdResult<()> {
    current(&state)
        .await?
        .unreact(&room_id, &reaction_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn stickers(state: State<'_, AppState>) -> CmdResult<Vec<Sticker>> {
    Ok(current(&state).await?.stickers().await)
}

#[tauri::command]
async fn save_sticker(state: State<'_, AppState>, event_id: String) -> CmdResult<()> {
    current(&state)
        .await?
        .save_sticker(&event_id)
        .await
        .map_err(|e| format!("{e:#}"))
}

/// El cuerpo es la imagen; el nombre y el tipo van en cabeceras.
#[tauri::command]
async fn add_sticker(state: State<'_, AppState>, request: Request<'_>) -> CmdResult<()> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("se esperaba una imagen".into());
    };
    let header = |name: &str| {
        let value = request
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        percent_decode_str(value).decode_utf8_lossy().into_owned()
    };
    let (name, mime) = (header("filename"), header("mime"));
    let session = current(&state).await?;
    session
        .add_sticker(&name, &mime, data.clone())
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn update_stickers(
    state: State<'_, AppState>,
    edits: Vec<StickerEdit>,
    removed: Vec<String>,
    folders: Vec<String>,
) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .update_stickers(&edits, &removed, &folders)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn send_sticker(state: State<'_, AppState>, room_id: String, id: String) -> CmdResult<()> {
    current(&state)
        .await?
        .send_sticker(&room_id, &id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn sticker_folders(state: State<'_, AppState>) -> CmdResult<Vec<String>> {
    Ok(current(&state).await?.sticker_folders().await)
}

#[tauri::command]
async fn send_reply(
    state: State<'_, AppState>,
    room_id: String,
    text: String,
    event_id: String,
    sender: String,
) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .send_reply(&room_id, &text, &event_id, &sender)
        .await
        .map_err(|e| e.to_string())
}

/// El cuerpo es el Ogg grabado; sala, duración y onda van en cabeceras.
#[tauri::command]
async fn send_voice(state: State<'_, AppState>, request: Request<'_>) -> CmdResult<()> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("se esperaba una grabación".into());
    };
    let header = |name: &str| {
        let value = request
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        percent_decode_str(value).decode_utf8_lossy().into_owned()
    };
    let duration = header("duration")
        .parse()
        .map_err(|_| "duración no válida")?;
    let waveform = header("waveform")
        .split(',')
        .filter_map(|v| v.parse().ok())
        .collect();
    let session = current(&state).await?;
    let sent = session
        .send_voice(&header("room"), data.clone(), duration, waveform)
        .await;
    sent.map_err(|e| e.to_string())
}

#[tauri::command]
async fn send_poll(
    state: State<'_, AppState>,
    room_id: String,
    question: String,
    answers: Vec<String>,
    multiple: bool,
) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .send_poll(&room_id, &question, &answers, multiple)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn vote_poll(
    state: State<'_, AppState>,
    room_id: String,
    poll_id: String,
    answers: Vec<String>,
) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .vote_poll(&room_id, &poll_id, &answers)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn send_location(
    state: State<'_, AppState>,
    room_id: String,
    latitude: f64,
    longitude: f64,
) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .send_location(&room_id, latitude, longitude)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn delete_message(
    state: State<'_, AppState>,
    room_id: String,
    event_id: String,
) -> CmdResult<()> {
    current(&state)
        .await?
        .delete_message(&room_id, &event_id)
        .await
        .map_err(|e| e.to_string())
}

/// WebKitGTK trae el micrófono desactivado; se permite solo el audio.
#[cfg(target_os = "linux")]
fn enable_microphone(app: &tauri::App) -> tauri::Result<()> {
    use webkit2gtk::{
        glib::prelude::Cast, PermissionRequestExt, SettingsExt, UserMediaPermissionRequest,
        UserMediaPermissionRequestExt, WebViewExt,
    };
    let Some(window) = app.get_webview_window("main") else {
        return Ok(());
    };
    window.with_webview(|webview| {
        let view = webview.inner();
        if let Some(settings) = WebViewExt::settings(&view) {
            settings.set_enable_media_stream(true);
        }
        view.connect_permission_request(|_, request| {
            let audio_only = request
                .downcast_ref::<UserMediaPermissionRequest>()
                .is_some_and(|r| r.is_for_audio_device() && !r.is_for_video_device());
            if audio_only {
                request.allow();
            }
            audio_only
        });
    })
}

#[tauri::command]
async fn set_primary_chat(
    state: State<'_, AppState>,
    room_id: String,
) -> CmdResult<Vec<Vec<String>>> {
    current(&state)
        .await?
        .set_primary_chat(&room_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn edit_message(
    state: State<'_, AppState>,
    room_id: String,
    event_id: String,
    text: String,
) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .edit_message(&room_id, &event_id, &text)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn forward(
    state: State<'_, AppState>,
    from: String,
    event_ids: Vec<String>,
    to: String,
) -> CmdResult<usize> {
    let session = current(&state).await?;
    session
        .forward(&from, &event_ids, &to)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn set_pinned_message(
    state: State<'_, AppState>,
    room_id: String,
    event_id: String,
    pinned: bool,
) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .set_pinned_message(&room_id, &event_id, pinned)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn pinned_messages(state: State<'_, AppState>, room_id: String) -> CmdResult<Vec<Pinned>> {
    let session = current(&state).await?;
    session
        .pinned_messages(&room_id)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn mark_read(
    state: State<'_, AppState>,
    room_id: String,
    event_id: String,
    public: bool,
) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .mark_read(&room_id, &event_id, public)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn set_archived(
    state: State<'_, AppState>,
    room_id: String,
    archived: bool,
) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .set_archived(&room_id, archived)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn block(state: State<'_, AppState>, room_id: String, block: bool) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .block(&room_id, block)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn accept_request(state: State<'_, AppState>, room_id: String) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .accept_request(&room_id)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn delete_chat(state: State<'_, AppState>, room_id: String, request: bool) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .delete_chat(&room_id, request)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn set_disappearing(
    state: State<'_, AppState>,
    room_id: String,
    millis: u64,
) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .set_disappearing(&room_id, millis)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn leave(state: State<'_, AppState>, room_id: String) -> CmdResult<()> {
    let session = current(&state).await?;
    session.leave(&room_id).await.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn rename(state: State<'_, AppState>, room_id: String, name: String) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .rename(&room_id, &name)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn member_action(
    state: State<'_, AppState>,
    room_id: String,
    user_id: String,
    action: String,
) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .member_action(&room_id, &user_id, &action)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn create_chat(
    state: State<'_, AppState>,
    name: String,
    invites: Vec<String>,
) -> CmdResult<String> {
    let session = current(&state).await?;
    session
        .create_chat(&name, &invites)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn invites(state: State<'_, AppState>) -> CmdResult<Vec<Invite>> {
    let session = current(&state).await?;
    Ok(session.invites().await)
}

#[tauri::command]
async fn answer_invite(state: State<'_, AppState>, room_id: String, accept: bool) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .answer_invite(&room_id, accept)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn image_text(state: State<'_, AppState>, event_id: String) -> CmdResult<ImageText> {
    current(&state)
        .await?
        .image_text(&event_id)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn open_video(app: AppHandle, state: State<'_, AppState>, event_id: String) -> CmdResult<()> {
    let path = current(&state)
        .await?
        .save_video(&event_id)
        .await
        .map_err(|e| e.to_string())?;
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn incoming_verification(state: State<'_, AppState>) -> CmdResult<bool> {
    Ok(current(&state).await?.incoming_verification().await)
}

#[tauri::command]
async fn answer_verification(state: State<'_, AppState>, accept: bool) -> CmdResult<()> {
    current(&state)
        .await?
        .answer_verification(accept)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn report(
    state: State<'_, AppState>,
    room_id: String,
    event_id: String,
    reason: String,
) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .report(&room_id, &event_id, &reason)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn room_settings(state: State<'_, AppState>, room_id: String) -> CmdResult<Value> {
    current(&state)
        .await?
        .room_settings(&room_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_room_setting(
    state: State<'_, AppState>,
    room_id: String,
    setting: String,
    value: String,
) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .set_room_setting(&room_id, &setting, &value)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_room_avatar(state: State<'_, AppState>, request: Request<'_>) -> CmdResult<()> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("se esperaba una imagen".into());
    };
    let header = |name: &str| {
        let value = request
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        percent_decode_str(value).decode_utf8_lossy().into_owned()
    };
    let (room, mime) = (header("room"), header("mime"));
    let session = current(&state).await?;
    session
        .set_room_avatar(&room, &mime, data.clone())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn spaces(state: State<'_, AppState>) -> CmdResult<Vec<Space>> {
    let session = current(&state).await?;
    Ok(session.spaces().await)
}

#[tauri::command]
async fn create_space(state: State<'_, AppState>, name: String) -> CmdResult<String> {
    let session = current(&state).await?;
    session
        .create_space(&name)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn set_space_child(
    state: State<'_, AppState>,
    space: String,
    room_id: String,
    add: bool,
) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .set_space_child(&space, &room_id, add)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn delete_space(state: State<'_, AppState>, space: String) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .delete_space(&space)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn join_address(state: State<'_, AppState>, address: String) -> CmdResult<String> {
    let session = current(&state).await?;
    session
        .join_address(&address)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn send_thread(
    state: State<'_, AppState>,
    room_id: String,
    text: String,
    root: String,
    last: String,
) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .send_thread(&room_id, &text, &root, &last)
        .await
        .map_err(|e| format!("{e:#}"))
}

/// Qué programas de la lista están instalados.
#[tauri::command]
fn programs_available(names: Vec<String>) -> Vec<bool> {
    names
        .iter()
        .take(100)
        .map(|n| program_available(n))
        .collect()
}

#[tauri::command]
async fn send_text(
    state: State<'_, AppState>,
    room_id: String,
    text: String,
    emojis: Option<Vec<(String, String)>>,
    mentions: Option<Vec<(String, String)>>,
) -> CmdResult<()> {
    let session = current(&state).await?;
    let (emojis, mentions) = (emojis.unwrap_or_default(), mentions.unwrap_or_default());
    session
        .send_text(&room_id, &text, &emojis, &mentions)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_typing(state: State<'_, AppState>, room_id: String, typing: bool) -> CmdResult<()> {
    current(&state)
        .await?
        .set_typing(&room_id, typing)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn storage(state: State<'_, AppState>) -> CmdResult<Storage> {
    current(&state)
        .await?
        .storage()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn clear_cache(
    state: State<'_, AppState>,
    room: Option<String>,
    kind: Option<String>,
) -> CmdResult<usize> {
    let session = current(&state).await?;
    session
        .clear_cache(room.as_deref(), kind.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn devices(state: State<'_, AppState>) -> CmdResult<Vec<Device>> {
    current(&state)
        .await?
        .devices()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn delete_device(
    state: State<'_, AppState>,
    device_id: String,
    password: String,
) -> CmdResult<()> {
    let session = current(&state).await?;
    session
        .delete_device(&device_id, &password)
        .await
        .map_err(|e| format!("{e:#}"))
}

/// Cierra la sesión de este equipo y reinicia la app.
#[tauri::command]
async fn logout(app: AppHandle, state: State<'_, AppState>) -> CmdResult<()> {
    current(&state)
        .await?
        .logout()
        .await
        .map_err(|e| e.to_string())?;
    app.restart()
}

fn main() {
    // El AppImage fija GST_PLUGIN_SYSTEM_PATH_1_0 a su carpeta, que no trae plugins:
    // sin ellos el proceso de render de WebKit muere al crear un <video>/<audio>.
    #[cfg(target_os = "linux")]
    {
        let dirs = "/usr/lib/x86_64-linux-gnu/gstreamer-1.0:/usr/lib64/gstreamer-1.0:/usr/lib/gstreamer-1.0";
        let now = std::env::var("GST_PLUGIN_SYSTEM_PATH_1_0").unwrap_or_default();
        std::env::set_var("GST_PLUGIN_SYSTEM_PATH_1_0", format!("{dirs}:{now}"));
        // mpeg4videoparse del sistema hace segfault en libc con ciertos vídeos y
        // mata el proceso de render; sin él el vídeo falla con un error normal.
        if std::env::var_os("GST_PLUGIN_FEATURE_RANK").is_none() {
            std::env::set_var("GST_PLUGIN_FEATURE_RANK", "mpeg4videoparse:NONE");
        }
    }
    // Avisos del SDK por stderr; se puede ampliar con RUST_LOG.
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "warn".into()),
        )
        .with_writer(std::io::stderr)
        .init();

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .manage(AppState::default())
        .manage(desktop::Background::default())
        // Abrir la app otra vez muestra la ventana que ya existe.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            desktop::show(app)
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .arg("--hidden")
                .build(),
        )
        .on_window_event(desktop::on_window_event)
        .setup(|_app| {
            // tg://, whatsapp:// y signal:// abren el chat correspondiente.
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let handle = _app.handle().clone();
                _app.deep_link().on_open_url(move |event| {
                    desktop::show(&handle);
                    let urls: Vec<String> = event.urls().iter().map(ToString::to_string).collect();
                    let _ = handle.emit("open-link", urls);
                });
                // El AppImage no instala el .desktop que registra los esquemas.
                #[cfg(any(target_os = "linux", windows))]
                let _ = _app.deep_link().register_all();
            }
            #[cfg(target_os = "linux")]
            enable_microphone(_app)?;
            desktop::setup_tray(_app)?;
            // Arrancada con el sistema, se queda en la bandeja.
            if std::env::args().any(|a| a == "--hidden") {
                if let Some(window) = _app.get_webview_window("main") {
                    window.hide()?;
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            resume,
            login,
            recover,
            is_verified,
            verify_start,
            verify_status,
            verify_confirm,
            verify_cancel,
            rooms,
            programs_available,
            updater::about,
            updater::check_update,
            updater::install_update,
            spaces,
            create_space,
            set_space_child,
            delete_space,
            join_address,
            send_thread,
            clipboard::copy_image,
            clipboard::read_clipboard,
            market::market_catalog,
            market::market_install,
            market::market_remove,
            report,
            room_settings,
            set_room_setting,
            set_room_avatar,
            incoming_verification,
            answer_verification,
            image_text,
            open_video,
            edit_message,
            forward,
            set_pinned_message,
            pinned_messages,
            mark_read,
            set_archived,
            block,
            accept_request,
            delete_chat,
            set_disappearing,
            leave,
            rename,
            member_action,
            create_chat,
            invites,
            answer_invite,
            set_primary_chat,
            set_typing,
            storage,
            clear_cache,
            devices,
            delete_device,
            logout,
            sticker_folders,
            send_reply,
            send_voice,
            send_poll,
            vote_poll,
            send_location,
            delete_message,
            react,
            unreact,
            stickers,
            save_sticker,
            add_sticker,
            update_stickers,
            send_sticker,
            desktop::notify,
            desktop::set_tray,
            merged_chats,
            merge_chats,
            open_url,
            profile,
            shared_media,
            accounts,
            bridge_chat,
            room_action,
            plugins,
            run_plugin,
            attachment,
            save_attachment,
            room_features,
            send_file,
            room_avatar,
            media,
            messages,
            send_text
        ])
        .run(tauri::generate_context!())
        .expect("error al arrancar la aplicación");
}
