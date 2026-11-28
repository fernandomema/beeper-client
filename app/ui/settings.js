// Ajustes: almacenamiento, sesiones, atajos, micrófono y experimentos.

function stored(key, base) {
  try { return { ...base, ...JSON.parse(localStorage.getItem(key) ?? "{}") }; } catch { return { ...base }; }
}
function store(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { status("No se pudo guardar el ajuste"); }
}

// --- Atajos de teclado ---
const ACTIONS = {
  search: ["Buscar chat", "Ctrl+K"],
  find: ["Buscar en el chat", "Ctrl+F"],
  settings: ["Abrir ajustes", "Ctrl+,"],
  next: ["Chat siguiente", "Alt+ArrowDown"],
  previous: ["Chat anterior", "Alt+ArrowUp"],
  unread: ["Filtrar no leídos", "Ctrl+Shift+U"],
  emoji: ["Emojis y stickers", "Ctrl+E"],
  attach: ["Adjuntar", "Ctrl+Shift+A"],
  voice: ["Grabar nota de voz", "Ctrl+Shift+V"],
  profile: ["Ver ficha del chat", "Ctrl+I"],
  zoomIn: ["Aumentar zoom", "Ctrl++"],
  zoomOut: ["Reducir zoom", "Ctrl+-"],
  zoomReset: ["Zoom normal", "Ctrl+0"],
};
let hotkeys = stored("hotkeys", Object.fromEntries(Object.entries(ACTIONS).map(([id, [, key]]) => [id, key])));
let capturing = null;

function keyName(e) {
  if (["Control", "Shift", "Alt", "Meta"].includes(e.key)) return null;
  let key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
  if (key === "=") key = "+";
  // Con "+" la mayúscula forma parte del propio carácter.
  const shift = e.shiftKey && key !== "+";
  return [e.ctrlKey && "Ctrl", e.altKey && "Alt", shift && "Shift", e.metaKey && "Meta", key].filter(Boolean).join("+");
}

function step(delta) {
  const list = visibleRooms();
  if (!list.length) return;
  const index = list.findIndex(isSelected);
  openRoom(list[Math.min(list.length - 1, Math.max(0, index + delta))]);
}

const RUN = {
  search: () => $("filter").select(),
  find: () => openSearch(),
  settings: () => openSettings().catch(status),
  next: () => step(1),
  previous: () => step(-1),
  unread: () => $("unread-only").click(),
  emoji: () => selected && $("emoji-button").click(),
  attach: () => selected && !$("attach-button").disabled && $("attach-button").click(),
  voice: () => selected && startRecording(),
  profile: () => selected && openProfile().catch(status),
  zoomIn: () => zoomBy(0.1),
  zoomOut: () => zoomBy(-0.1),
  zoomReset: () => setLook({ zoom: 1 }),
};

function onKey(e) {
  const name = keyName(e);
  if (!name) return;
  if (capturing) {
    e.preventDefault();
    e.stopPropagation();
    if (e.key !== "Escape") {
      // Un atajo solo puede pertenecer a una acción.
      for (const id of Object.keys(hotkeys)) if (hotkeys[id] === name) hotkeys[id] = "";
      hotkeys[capturing] = e.key === "Backspace" ? "" : name;
      store("hotkeys", hotkeys);
    }
    capturing = null;
    return renderHotkeys();
  }
  if ($("chat").hidden || document.querySelector("dialog[open]")) return;
  // Sin modificador se estaría escribiendo.
  if (!e.ctrlKey && !e.altKey && !e.metaKey && !/^F\d+$/.test(e.key)) return;
  const action = Object.keys(hotkeys).find((id) => hotkeys[id] === name);
  if (!action) return;
  e.preventDefault();
  // El clic simulado no debe cerrar lo que abre.
  setTimeout(RUN[action]);
}

function renderHotkeys() {
  const reset = el("button", "", "Restablecer todos");
  reset.type = "button";
  reset.onclick = () => {
    hotkeys = Object.fromEntries(Object.entries(ACTIONS).map(([id, [, key]]) => [id, key]));
    store("hotkeys", hotkeys);
    renderHotkeys();
  };
  $("hotkey-list").replaceChildren(settingsCard("Atajos", ...Object.entries(ACTIONS).map(([id, [label]]) => {
    const button = el("button", "keycap", capturing === id ? "Pulsa las teclas…" : hotkeys[id].replace("Arrow", "") || "Sin asignar");
    button.type = "button";
    button.setAttribute("aria-label", `Cambiar atajo de ${label}`);
    button.onclick = () => { capturing = id; renderHotkeys(); };
    return settingRow(label, "", button);
  })), el("p", "hint", "Esc cancela y Retroceso deja la acción sin atajo."), reset);
}

// --- Almacenamiento ---
const bytes = (n) => n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.ceil(n / 1e3)} kB`;
const FILE_KINDS = { image: "Imágenes", video: "Vídeos", audio: "Audios", application: "Documentos" };

function usageRow(label, size, max, detail, onClear) {
  const text = el("span", "usage-label");
  const bar = el("i", "usage-bar");
  bar.style.setProperty("--share", `${max ? Math.max(2, (size / max) * 100) : 0}%`);
  text.append(el("span", "", label), el("small", "", detail), bar);
  const row = el("div", "usage-row");
  row.append(text, el("span", "usage-size", bytes(size)));
  if (onClear) {
    const button = el("button", "", "Liberar");
    button.type = "button";
    button.onclick = onClear;
    row.append(button);
  }
  return row;
}

function groupBy(files, key) {
  const groups = new Map();
  for (const file of files) {
    const entry = groups.get(file[key]) ?? { size: 0, count: 0 };
    entry.size += file.size;
    entry.count++;
    groups.set(file[key], entry);
  }
  return [...groups].sort((a, b) => b[1].size - a[1].size);
}

async function clearCache(room, kind, what) {
  if (!confirm(`¿Borrar de la caché ${what}? Se podrá volver a descargar.`)) return;
  $("storage-note").textContent = "Borrando…";
  try {
    const count = await invoke("clear_cache", { room, kind });
    blobs.clear();
    await renderStorage();
    $("storage-note").textContent = `${count} archivos borrados de la caché`;
  } catch (error) { $("storage-note").textContent = error; }
}

async function renderStorage() {
  const { databases, files } = await invoke("storage");
  const total = databases.reduce((sum, [, size]) => sum + size, 0);
  const biggest = Math.max(...databases.map(([, size]) => size), 1);
  const byKind = groupBy(files, "kind");
  const byRoom = groupBy(files, "room");
  const all = el("button", "", "Vaciar adjuntos en caché");
  all.type = "button";
  all.disabled = !files.length;
  all.onclick = () => clearCache(null, null, "todos los adjuntos anotados");
  const roomName = (id) => rooms.find((r) => r.id === id)?.name ?? "Chat desconocido";
  const note = el("p", "hint", "El detalle por chat y tipo cuenta los adjuntos descargados desde esta versión.");

  $("storage-view").replaceChildren(
    settingsCard(`En disco: ${bytes(total)}`, ...databases.map(([name, size]) => usageRow(name, size, biggest, ""))),
    settingsCard("Por tipo de archivo", ...(byKind.length ? byKind.map(([kind, g]) =>
      usageRow(FILE_KINDS[kind] ?? "Otros", g.size, byKind[0][1].size, `${g.count} archivos`, () => clearCache(null, kind, (FILE_KINDS[kind] ?? "estos archivos").toLowerCase()))) : [note.cloneNode(true)])),
    settingsCard("Por chat", ...(byRoom.length ? byRoom.slice(0, 40).map(([room, g]) =>
      usageRow(roomName(room), g.size, byRoom[0][1].size, `${g.count} archivos`, () => clearCache(room, null, `los adjuntos de "${roomName(room)}"`))) : [note.cloneNode(true)])),
    ...(files.length ? [settingsCard("Archivos más grandes", ...files.slice(0, 15).map((f) =>
      usageRow(f.name, f.size, files[0].size, roomName(f.room))))] : []),
    all, note);
}

// --- Sesiones ---
function askPassword(device) {
  return new Promise((resolve) => {
    $("password-title").textContent = `Cerrar "${device.name}"`;
    $("password-input").value = "";
    $("password-dialog").returnValue = "";
    $("password-dialog").onclose = () => {
      resolve($("password-dialog").returnValue === "ok" ? $("password-input").value : null);
      $("password-input").value = "";
    };
    $("password-dialog").showModal();
  });
}

async function renderSessions() {
  $("sessions-view").replaceChildren(el("p", "hint", "Cargando…"));
  const devices = await invoke("devices");
  $("sessions-view").replaceChildren(...devices.map((device) => {
    const card = el("div", "card device");
    const text = el("span");
    const seen = device.last_seen ? new Date(device.last_seen).toLocaleString() : "sin datos";
    text.append(
      el("strong", "", `${device.name}${device.current ? " · este equipo" : ""}`),
      el("small", "", `${device.verified ? "✓ Verificada" : "Sin verificar"} · ${device.id}`),
      el("small", "", `Última actividad: ${seen}${device.last_seen_ip ? ` · ${device.last_seen_ip}` : ""}`));
    const button = el("button", "", device.current ? "Cerrar sesión" : "Cerrar");
    button.type = "button";
    button.onclick = async () => {
      try {
        if (device.current) {
          if (!confirm("¿Cerrar la sesión en este equipo? Se borra la copia local y tendrás que volver a entrar y verificar.")) return;
          await invoke("logout");
          return;
        }
        const password = await askPassword(device);
        if (!password) return;
        await invoke("delete_device", { deviceId: device.id, password });
        await renderSessions();
      } catch (error) { $("sessions-note").textContent = error; }
    };
    card.append(text, button);
    return card;
  }));
}

// --- Micrófono ---
let mic = stored("mic", { device: "", echo: true, noise: true, gain: true });
let micTest = null;

function micConstraints() {
  return {
    ...(mic.device ? { deviceId: { exact: mic.device } } : {}),
    echoCancellation: mic.echo, noiseSuppression: mic.noise, autoGainControl: mic.gain,
  };
}

function stopMicTest() {
  if (!micTest) return;
  clearInterval(micTest.timer);
  micTest.stream.getTracks().forEach((t) => t.stop());
  micTest.context.close();
  micTest = null;
}

async function testMic(meter, button) {
  if (micTest) { stopMicTest(); button.textContent = "Probar micrófono"; meter.value = 0; return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: micConstraints() });
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    context.createMediaStreamSource(stream).connect(analyser);
    const samples = new Uint8Array(analyser.fftSize);
    micTest = { stream, context, timer: setInterval(() => {
      analyser.getByteTimeDomainData(samples);
      meter.value = Math.min(1, samples.reduce((m, v) => Math.max(m, Math.abs(v - 128)), 0) / 96);
    }, 80) };
    button.textContent = "Detener prueba";
    // Con el permiso dado ya se ven los nombres de los dispositivos.
    await fillMicList($("mic-device"));
  } catch (error) { status(`Micrófono: ${error.message ?? error}`); }
}

async function fillMicList(select) {
  const devices = (await navigator.mediaDevices?.enumerateDevices() ?? []).filter((d) => d.kind === "audioinput" && d.deviceId);
  select.replaceChildren(...[["", "El del sistema"], ...devices.map((d, i) => [d.deviceId, d.label || `Micrófono ${i + 1}`])].map(([id, label]) => {
    const option = el("option", "", label);
    option.value = id;
    return option;
  }));
  select.value = devices.some((d) => d.deviceId === mic.device) ? mic.device : "";
}

function renderMic() {
  const select = el("select");
  select.id = "mic-device";
  select.setAttribute("aria-label", "Micrófono");
  select.onchange = () => { mic.device = select.value; store("mic", mic); stopMicTest(); renderMic(); };
  fillMicList(select).catch(status);
  const meter = el("meter");
  meter.max = 1;
  meter.value = 0;
  const test = el("button", "", "Probar micrófono");
  test.type = "button";
  test.onclick = () => testMic(meter, test);
  const flag = (key, label) => settingRow(label, "", switchControl(mic[key], label, (v) => { mic[key] = v; store("mic", mic); stopMicTest(); }));
  const line = el("div", "mic-test");
  line.append(test, meter);
  $("mic-view").replaceChildren(
    settingsCard("Notas de voz", settingRow("Micrófono", "", select), flag("echo", "Cancelar eco"), flag("noise", "Reducir ruido"), flag("gain", "Ajustar volumen automáticamente"), line));
}

// --- Experimentos y privacidad ---
let experiments = stored("experiments", { history: false, customEmoji: true, sendTyping: false });

function renderExperiments() {
  const flag = (key, label, hint) => settingRow(label, hint, switchControl(experiments[key], label, (v) => {
    experiments[key] = v;
    store("experiments", experiments);
    rendered.clear();
    $("messages").replaceChildren();
    renderMessages(true);
  }));
  $("experiments-view").replaceChildren(
    settingsCard("Funciones experimentales",
      flag("history", "Cargar mensajes antiguos", "Al llegar arriba en un chat se piden más. Puede ir lento."),
      flag("customEmoji", "Emojis personalizados de Discord", "Mostrarlos y poder enviar los que ya hayas visto")));
}

function setupSettings() {
  document.addEventListener("keydown", onKey, true);
  $("settings").addEventListener("close", () => { stopMicTest(); capturing = null; });
}
