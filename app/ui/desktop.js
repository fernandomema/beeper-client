// Bandeja, segundo plano, inicio con el sistema y apertura desde una notificación.

let desktop = stored("desktop", { tray: true });

function applyTray() {
  invoke("set_tray", { enabled: desktop.tray }).catch((e) => status(`Bandeja: ${e}`));
}

function backgroundCard() {
  const auto = switchControl(false, "Iniciar con el sistema", async (enabled) => {
    try { await invoke(`plugin:autostart|${enabled ? "enable" : "disable"}`); }
    catch (error) { status(`Inicio automático: ${error}`); auto.checked = !enabled; }
  });
  invoke("plugin:autostart|is_enabled").then((enabled) => { auto.checked = enabled; }, () => { auto.disabled = true; });
  return settingsCard("Segundo plano",
    settingRow("Icono en la bandeja", "Al cerrar la ventana la app sigue abierta ahí",
      switchControl(desktop.tray, "Icono en la bandeja", (v) => { desktop.tray = v; store("desktop", desktop); applyTray(); })),
    settingRow("Iniciar con el sistema", "Arranca oculta en la bandeja", auto));
}

async function setupDesktop() {
  applyTray();
  await listen("open-chat", async ({ payload }) => {
    const room = rooms.find((r) => r.id === payload);
    if (room) openRoom(room);
  });
}
