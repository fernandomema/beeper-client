// Notificaciones y sonidos. Los ajustes son de este equipo (localStorage).

const SOUNDS = {
  // [frecuencia en Hz, inicio en s, duración en s]
  ping: ["Ping", [[880, 0, 0.18]]],
  doble: ["Doble", [[660, 0, 0.1], [990, 0.12, 0.14]]],
  gota: ["Gota", [[1200, 0, 0.05], [700, 0.05, 0.16]]],
  suave: ["Suave", [[523, 0, 0.35]]],
};
const MAX_SOUND = 600 * 1024;

function loadPrefs() {
  const base = { enabled: true, preview: true, sound: "ping", soundDirect: "", soundGroup: "", rooms: {}, custom: {} };
  try { return { ...base, ...JSON.parse(localStorage.getItem("notify") ?? "{}") }; } catch { return base; }
}
let prefs = loadPrefs();
function savePrefs() {
  try { localStorage.setItem("notify", JSON.stringify(prefs)); }
  catch { status("No se pudieron guardar los ajustes de notificaciones"); }
}

let audio = null;
function playSound(id) {
  if (id === "none") return;
  if (prefs.custom[id]) return void new Audio(prefs.custom[id].data).play().catch(() => {});
  audio ??= new AudioContext();
  audio.resume().catch(() => {});
  for (const [frequency, start, length] of (SOUNDS[id] ?? SOUNDS.ping)[1]) {
    const oscillator = audio.createOscillator();
    const gain = audio.createGain();
    const at = audio.currentTime + start;
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(0.18, at);
    gain.gain.exponentialRampToValueAtTime(0.001, at + length);
    oscillator.connect(gain).connect(audio.destination);
    oscillator.start(at);
    oscillator.stop(at + length);
  }
}

function soundOptions(inherit) {
  return [
    ...(inherit ? [["", "Sonido general"]] : []),
    ["none", "Sin sonido"],
    ...Object.entries(SOUNDS).map(([id, [name]]) => [id, name]),
    ...Object.entries(prefs.custom).map(([id, c]) => [id, c.name]),
  ];
}

function addCustomSound(file, then) {
  if (file.size > MAX_SOUND) return status("El sonido debe pesar menos de 600 kB");
  const reader = new FileReader();
  reader.onload = () => {
    const id = `custom-${Date.now()}`;
    prefs.custom[id] = { name: file.name.slice(0, 40), data: reader.result };
    savePrefs();
    then(id);
  };
  reader.readAsDataURL(file);
}

function chooseSoundButton(label, then) {
  const input = el("input");
  input.type = "file";
  input.accept = "audio/*";
  input.hidden = true;
  input.onchange = () => { if (input.files[0]) addCustomSound(input.files[0], then); };
  const button = el("button", "", label);
  button.type = "button";
  button.title = "Usar un archivo de audio";
  button.onclick = () => input.click();
  const box = el("span");
  box.append(button, input);
  return box;
}

function playButton(id) {
  const button = el("button", "round", "▶");
  button.type = "button";
  button.setAttribute("aria-label", "Escuchar");
  button.onclick = (e) => { e.preventDefault(); playSound(id()); };
  return button;
}

// Lista de sonidos como opciones, cada una con su botón de escucha.
function soundList() {
  const list = el("div", "sound-list");
  list.append(...soundOptions(false).map(([id, name]) => {
    const radio = el("input");
    radio.type = "radio";
    radio.name = "sound";
    radio.checked = prefs.sound === id;
    radio.onchange = () => { prefs.sound = id; savePrefs(); playSound(id); };
    const label = el("label");
    label.append(radio, el("span", "", name));
    const row = el("div", "sound-item");
    row.append(label);
    if (id !== "none") row.append(playButton(() => id));
    if (prefs.custom[id]) {
      const remove = el("button", "round", "✕");
      remove.type = "button";
      remove.setAttribute("aria-label", `Borrar ${name}`);
      remove.onclick = () => {
        delete prefs.custom[id];
        if (prefs.sound === id) prefs.sound = "ping";
        if (prefs.soundDirect === id) prefs.soundDirect = "";
        if (prefs.soundGroup === id) prefs.soundGroup = "";
        for (const room of Object.values(prefs.rooms)) if (room.sound === id) delete room.sound;
        savePrefs();
        renderNotifySettings();
      };
      row.append(remove);
    }
    return row;
  }));
  return list;
}

// Chats con ajustes propios, para verlos y restablecerlos.
function exceptionRows() {
  const rows = Object.entries(prefs.rooms)
    .filter(([, p]) => p.enabled === false || p.sound)
    .map(([id, own]) => {
      const room = rooms.find((r) => r.id === id);
      if (!room) return null;
      const detail = own.enabled === false ? "Sin notificaciones" : `Sonido: ${soundOptions(false).find(([s]) => s === own.sound)?.[1] ?? "otro"}`;
      const reset = el("button", "", "Restablecer");
      reset.type = "button";
      reset.onclick = () => { delete prefs.rooms[id]; savePrefs(); renderNotifySettings(); };
      return settingRow(room.name, `${room.network.name} · ${detail}`, reset);
    })
    .filter(Boolean);
  return rows.length ? rows : [el("p", "hint", "Ninguno. Se configuran desde la ficha de cada chat.")];
}

// Panel de Ajustes.
function renderNotifySettings() {
  const test = el("button", "primary", "Probar notificación");
  test.type = "button";
  test.onclick = () => {
    playSound(prefs.sound);
    invoke("notify", { title: "Beeper client", body: "Así se verán los avisos", roomId: selected }).catch(status);
  };
  const flag = (key, label, hint) => settingRow(label, hint, switchControl(prefs[key], label, (v) => { prefs[key] = v; savePrefs(); renderNotifySettings(); }));
  const general = settingsCard("General",
    flag("enabled", "Notificaciones", "Con la bandeja activa siguen llegando al cerrar la ventana"),
    flag("preview", "Mostrar el texto del mensaje", "Si no, solo se ve quién escribe"), test);
  // Sonido propio según sea una persona o un grupo.
  const byType = (key, label) => {
    const select = el("select");
    select.setAttribute("aria-label", label);
    select.append(...soundOptions(true).map(([id, name]) => {
      const option = el("option", "", name);
      option.value = id;
      return option;
    }));
    select.value = prefs[key];
    select.onchange = () => { prefs[key] = select.value; savePrefs(); playSound(select.value || prefs.sound); };
    const box = el("div", "sound-row");
    box.append(select, playButton(() => prefs[key] || prefs.sound));
    return settingRow(label, "", box);
  };
  const types = settingsCard("Por tipo de chat", byType("soundDirect", "Chats con personas"), byType("soundGroup", "Grupos y canales"));
  types.classList.toggle("disabled", !prefs.enabled);
  const sound = settingsCard("Sonido general", soundList(),
    chooseSoundButton("+ Añadir sonido propio", (id) => { prefs.sound = id; savePrefs(); renderNotifySettings(); }));
  sound.classList.toggle("disabled", !prefs.enabled);
  $("notify-settings").replaceChildren(general, backgroundCard(), sound, types, settingsCard("Chats con ajustes propios", ...exceptionRows()));
}

// Tarjeta compacta de la ficha de un chat.
function chatNotifyCard(roomIds) {
  const card = el("div", "card notify-card");
  const current = () => prefs.rooms[roomIds[0]] ?? {};
  const update = (change) => {
    for (const id of roomIds) prefs.rooms[id] = { ...current(), ...change };
    savePrefs();
  };
  const render = () => {
    const enabled = current().enabled !== false;
    const head = settingRow("🔔 Notificaciones", prefs.enabled ? "" : "Desactivadas en Ajustes",
      switchControl(enabled, "Notificar este chat", (v) => { update({ enabled: v }); render(); }));
    card.replaceChildren(head);
    if (!enabled) return;
    const select = el("select");
    select.setAttribute("aria-label", "Sonido de este chat");
    select.append(...soundOptions(true).map(([id, name]) => {
      const option = el("option", "", name);
      option.value = id;
      return option;
    }));
    select.value = current().sound ?? "";
    select.onchange = () => { update({ sound: select.value }); playSound(select.value || prefs.sound); };
    const row = el("div", "sound-row");
    row.append(select, playButton(() => current().sound || prefs.sound),
      chooseSoundButton("＋", (id) => { update({ sound: id }); render(); }));
    card.append(row);
  };
  render();
  return card;
}

const alerts = new Set(); // salas ya avisadas en esta tanda

function handleIncoming(incoming) {
  if (!prefs.enabled) return;
  for (const message of incoming) {
    const room = rooms.find((r) => r.id === message.room_id);
    const own = prefs.rooms[message.room_id] ?? {};
    // Una palabra vigilada avisa incluso en chats silenciados.
    const keyword = matchedKeyword(message.body);
    if (!room || room.archived || (!keyword && (room.muted || own.enabled === false))) continue;
    // Si ya se está mirando ese chat no hace falta avisar.
    if (document.hasFocus() && chatMembers(selected).some((r) => r.id === room.id)) continue;
    if (alerts.has(room.id)) continue;
    alerts.add(room.id);
    setTimeout(() => alerts.delete(room.id), 3000);
    const who = room.group ? `${message.sender}: ` : "";
    invoke("notify", {
      title: `${keyword ? `🔎 ${keyword} · ` : ""}${room.name} · ${room.network.name}`,
      body: prefs.preview ? `${who}${message.body}` : "Mensaje nuevo",
      roomId: room.id,
    }).catch(status);
    playSound(own.sound || (room.group ? prefs.soundGroup : prefs.soundDirect) || prefs.sound);
  }
}
