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

// Enlaces de otras apps -> {red, teléfono o id}. Solo se puede abrir un chat que ya exista.
function parseChatLink(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  const q = (k) => u.searchParams.get(k) || "";
  const digits = (v) => v.replace(/\D/g, "");
  const host = u.hostname.replace(/^www\./, "");
  let network, id;
  if (u.protocol === "whatsapp:" || host === "wa.me" || host === "api.whatsapp.com") {
    network = "whatsapp"; id = digits(q("phone") || (host === "wa.me" ? u.pathname : ""));
  } else if (u.protocol === "tg:" || host === "t.me") {
    network = "telegram"; id = digits(q("id") || q("phone") || (host === "t.me" ? u.pathname.replace(/^\/\+/, "") : ""));
  } else if (u.protocol === "signal:" || host === "signal.me") {
    network = "signal"; id = digits(u.hash || u.pathname);
  }
  return network && id ? { network, id } : null;
}

function findChatLink(link) {
  return link && rooms.find((r) => !r.group && r.network.id.includes(link.network)
    && (r.remote_id || "").split("@")[0].replace(/\D/g, "") === link.id);
}

function openChatLink(raw) {
  const link = parseChatLink(raw), room = findChatLink(link);
  if (!link) return status("Enlace de chat no reconocido (los @usuarios de Telegram no se pueden resolver)");
  if (room) openRoom(room); else status(`No hay un chat de ${link.network} con ${link.id}`);
}

async function setupDesktop() {
  applyTray();
  await listen("open-link", ({ payload }) => payload.forEach(openChatLink));
  // Arrancada desde el enlace: el evento llegó antes de que la interfaz escuchara.
  invoke("plugin:deep-link|get_current").then((urls) => (urls || []).forEach(openChatLink), () => {});
  await listen("open-chat", async ({ payload }) => {
    const room = rooms.find((r) => r.id === payload);
    if (room) openRoom(room);
  });
}
