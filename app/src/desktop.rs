//! Bandeja del sistema, segundo plano y notificaciones que abren su chat.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, State, Window, WindowEvent,
};

const TRAY: &str = "main";

/// Con la bandeja activa, cerrar la ventana solo la oculta y la app sigue avisando.
#[derive(Default)]
pub struct Background(AtomicBool);

pub fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Abrir / Open", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Salir / Quit", true, None::<&str>)?;
    let mut builder = TrayIconBuilder::with_id(TRAY)
        .menu(&Menu::with_items(app, &[&open, &quit])?)
        .tooltip("Beeper client")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show(app),
            "quit" => app.exit(0),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    let tray = builder.build(app)?;
    // La interfaz decide si se muestra, según el ajuste guardado.
    tray.set_visible(false)?;
    Ok(())
}

pub fn on_window_event(window: &Window, event: &WindowEvent) {
    if let WindowEvent::CloseRequested { api, .. } = event {
        if window.state::<Background>().0.load(Ordering::Relaxed) {
            api.prevent_close();
            let _ = window.hide();
        }
    }
}

#[tauri::command]
pub fn set_tray(app: AppHandle, state: State<'_, Background>, enabled: bool) -> Result<(), String> {
    let tray = app.tray_by_id(TRAY).ok_or("sin icono de bandeja")?;
    tray.set_visible(enabled).map_err(|e| e.to_string())?;
    state.0.store(enabled, Ordering::Relaxed);
    Ok(())
}

/// Notificación que, al pulsarla, muestra la ventana y abre el chat.
#[tauri::command]
pub fn notify(
    app: AppHandle,
    title: String,
    body: String,
    room_id: Option<String>,
) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let notification = notify_rust::Notification::new()
            .appname("Beeper client")
            .summary(&title)
            // El cuerpo admite marcado: se escapa lo que viene de otros.
            .body(
                &body
                    .replace('&', "&amp;")
                    .replace('<', "&lt;")
                    .replace('>', "&gt;"),
            )
            .action("default", "Abrir")
            .show()
            .map_err(|e| e.to_string())?;
        std::thread::spawn(move || {
            notification.wait_for_action(|action| {
                if action == "default" {
                    show(&app);
                    if let Some(room) = &room_id {
                        let _ = app.emit("open-chat", room);
                    }
                }
            });
        });
        Ok(())
    }
    #[cfg(not(target_os = "linux"))]
    {
        use tauri_plugin_notification::NotificationExt;
        let _ = room_id;
        app.notification()
            .builder()
            .title(title)
            .body(body)
            .show()
            .map_err(|e| e.to_string())
    }
}
