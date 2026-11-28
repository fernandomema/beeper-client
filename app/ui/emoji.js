// Emojis, reacciones y stickers. Comparte ámbito con main.js (EMOJI viene de emoji-data.js).

const GROUPS = [[0, "😀"], [1, "👋"], [3, "🐻"], [4, "🍔"], [5, "✈️"], [6, "⚽"], [7, "💡"], [8, "❤️"], [9, "🏳️"]];
const QUICK = ["👍", "❤️", "😂", "😮", "😢", "🙏"];
const strip = (text) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

function recentEmoji() {
  try { return JSON.parse(localStorage.getItem("emoji-recent") ?? "[]"); } catch { return []; }
}
function rememberEmoji(emoji) {
  try { localStorage.setItem("emoji-recent", JSON.stringify([emoji, ...recentEmoji().filter((e) => e !== emoji)].slice(0, 24))); } catch {}
}

function searchEmoji(query, limit = 200) {
  const wanted = strip(query);
  const found = [];
  for (const [emoji, words] of EMOJI) {
    // Coincidencia al principio de una palabra.
    if (` ${strip(words)}`.includes(` ${wanted}`)) found.push([emoji, words]);
    if (found.length >= limit) break;
  }
  return found;
}

let pick = null; // qué hacer con el emoji elegido

function emojiButtons(entries) {
  return entries.map(([emoji, words]) => {
    const button = el("button", "emoji", emoji);
    button.type = "button";
    button.title = words ?? "";
    button.onclick = () => { rememberEmoji(emoji); pick(emoji); };
    return button;
  });
}

function showGroup(group) {
  const entries = group === "recent" ? recentEmoji().map((e) => [e]) : EMOJI.filter((e) => e[2] === group);
  $("emoji-grid").replaceChildren(...(entries.length ? emojiButtons(entries) : [el("p", "hint", "Aún no hay recientes")]));
  $("emoji-grid").scrollTop = 0;
  for (const button of $("picker-tabs").children) button.setAttribute("aria-selected", button.dataset.group === String(group));
}

function closePicker() { $("picker").hidden = true; }

function openPicker(anchor, onPick, withStickers) {
  pick = onPick;
  pickCustom = withStickers ? (code) => insertText(`${code} `) : (code, url) => onPick(url);
  $("picker").hidden = false;
  $("picker-mode").hidden = !withStickers;
  showPickerMode("emoji");
  const tab = $("picker-tabs").querySelector('[data-group="custom"]');
  const room = discordRoom();
  tab.hidden = !room || !experiments.customEmoji;
  if (!tab.hidden) {
    const picture = el("span", "picture", initial(room.server?.name ?? "Discord"));
    if (room.server?.avatar) withImage(picture, room.server.avatar, "media", { uri: room.server.avatar });
    tab.replaceChildren(picture);
    tab.title = "Emojis de Discord";
    tab.setAttribute("aria-label", "Emojis de Discord");
  }
  $("emoji-search").value = "";
  showGroup(recentEmoji().length ? "recent" : 0);
  const box = anchor.getBoundingClientRect();
  const picker = $("picker");
  picker.style.left = `${Math.max(8, Math.min(box.left, innerWidth - picker.offsetWidth - 8))}px`;
  picker.style.top = `${Math.max(8, Math.min(box.top - picker.offsetHeight - 6, innerHeight - picker.offsetHeight - 8))}px`;
  $("emoji-search").focus();
}

function showPickerMode(mode) {
  $("emoji-pane").hidden = mode !== "emoji";
  $("sticker-pane").hidden = mode !== "sticker";
  for (const button of $("picker-mode").children) button.setAttribute("aria-selected", button.dataset.mode === mode);
  if (mode === "sticker") renderStickers().catch(status);
}

// --- Emojis personalizados ---
// El puente no publica la lista de cada servidor: se aprenden de los mensajes,
// anotando en qué servidor se vieron y cuáles has usado tú.
let customEmojis = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem("custom-emoji-2") ?? "{}");
    return Object.assign(Object.create(null), saved);
  } catch { return Object.create(null); }
})(); // mxc:// -> { code, servers: [id], mine }

function learnEmojis(list, roomId = selected) {
  let added = false;
  for (const message of list) {
    const server = rooms.find((r) => r.id === (message.via ?? roomId))?.server?.id;
    const found = [
      ...(message.emojis ?? []).map((e) => ({ ...e, mine: message.own })),
      ...(message.reactions ?? []).filter((r) => r.key.startsWith("mxc://") && r.code).map((r) => ({ code: r.code, url: r.key, mine: !!r.mine })),
    ];
    for (const { code, url, mine } of found) {
      const entry = customEmojis[url] ??= { code: `:${code.replaceAll(":", "")}:`, servers: [], mine: false };
      if (server && !entry.servers.includes(server)) { entry.servers.push(server); added = true; }
      if (mine && !entry.mine) { entry.mine = true; added = true; }
    }
  }
  if (added) saveCustomEmojis();
}

function saveCustomEmojis() {
  try { localStorage.setItem("custom-emoji-2", JSON.stringify(customEmojis)); } catch {}
}

const discordRoom = () => rooms.find((r) => r.id === sendTarget && r.network.id === "discord");
const serverOf = (id) => rooms.find((r) => r.server?.id === id)?.server;

// Recorre los canales de un servidor para encontrar más emojis.
async function scanServer(server, note) {
  const channels = rooms.filter((r) => r.server?.id === server).slice(0, 40);
  for (const [i, channel] of channels.entries()) {
    note.textContent = `Buscando en # ${channel.name} (${i + 1}/${channels.length})…`;
    try { learnEmojis(await invoke("messages", { roomId: channel.id, limit: 300 }), channel.id); } catch {}
  }
  saveCustomEmojis();
  showCustomGroup();
}

function emojiImage(code, url) {
  const box = el("span", "custom-emoji", code);
  box.title = code;
  return withImage(box, url, "media", { uri: url });
}

// Sustituye ":nombre:" por su imagen dentro del texto ya enlazado.
function applyCustomEmojis(body, emojis) {
  if (!experiments.customEmoji || !emojis?.length) return body;
  const byCode = new Map(emojis.map((e) => [e.code, e.url]));
  const pattern = new RegExp(`(${emojis.map((e) => e.code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "g");
  for (const node of [...body.childNodes]) {
    if (node.nodeType !== Node.TEXT_NODE) continue;
    const parts = node.textContent.split(pattern);
    if (parts.length > 1) node.replaceWith(...parts.map((part) => (byCode.has(part) ? emojiImage(part, byCode.get(part)) : part)));
  }
  return body;
}

function usedEmojis(text) {
  if (!experiments.customEmoji) return [];
  const server = discordRoom()?.server?.id;
  const byCode = new Map();
  // Con nombres repetidos manda el del servidor en el que se escribe.
  for (const [url, e] of Object.entries(customEmojis)) {
    if (text.includes(e.code) && (!byCode.has(e.code) || e.servers.includes(server))) byCode.set(e.code, url);
  }
  return [...byCode];
}

function customButton([url, { code }]) {
  const button = el("button", "emoji");
  button.type = "button";
  button.title = code;
  button.setAttribute("aria-label", code);
  button.append(emojiImage(code, url));
  button.onclick = () => {
    const entry = customEmojis[url];
    if (entry && !entry.mine) { entry.mine = true; saveCustomEmojis(); }
    pickCustom(code, url);
  };
  return button;
}

function showCustomGroup() {
  const all = Object.entries(customEmojis);
  const current = discordRoom()?.server?.id;
  const section = (title, entries) => (entries.length ? [el("p", "emoji-title", title), ...entries.map(customButton)] : []);
  const servers = [...new Set(all.flatMap(([, e]) => e.servers))].filter((id) => id !== current);
  const note = el("p", "emoji-title");
  const scan = el("button", "emoji-scan", "Buscar más en este servidor");
  scan.type = "button";
  scan.onclick = () => { scan.disabled = true; scanServer(current, note); };
  const nodes = [
    ...section(`Este servidor · ${serverOf(current)?.name ?? ""}`, all.filter(([, e]) => e.servers.includes(current))),
    ...(current ? [scan, note] : []),
    ...section("Usados por ti", all.filter(([, e]) => e.mine && !e.servers.includes(current))),
    ...servers.flatMap((id) => section(serverOf(id)?.name ?? "Otro servidor", all.filter(([, e]) => !e.mine && e.servers[0] === id))),
  ];
  $("emoji-grid").replaceChildren(...(nodes.length ? nodes : [el("p", "hint", "Aún no se ha visto ninguno en tus chats")]));
  $("emoji-grid").scrollTop = 0;
  for (const button of $("picker-tabs").children) button.setAttribute("aria-selected", button.dataset.group === "custom");
}

// En el texto se inserta el nombre; como reacción se usa la imagen.
let pickCustom = () => {};

// --- Stickers ---
function stickersAllowed() {
  return !features?.file || Object.values(features.file["m.sticker"]?.mime_types ?? {}).some((level) => level > 0);
}

function stickerImage(button, sticker) {
  return withImage(button, sticker.url, "media", { uri: sticker.url });
}

async function renderStickers() {
  const stickers = await invoke("stickers");
  const allowed = stickersAllowed();
  $("sticker-note").textContent = !allowed ? "Esta red no admite stickers"
    : stickers.length ? "Clic para enviar" : "Añade imágenes o guarda stickers recibidos";
  const groups = new Map();
  for (const sticker of stickers) groups.set(sticker.group, [...(groups.get(sticker.group) ?? []), sticker]);
  $("sticker-grid").replaceChildren(...[...groups].flatMap(([group, items]) => [
    ...(group ? [el("p", "sticker-group", group)] : []),
    ...items.map((sticker) => {
      const button = el("button", "sticker-choice", "…");
      button.type = "button";
      button.title = sticker.body;
      button.disabled = !allowed;
      button.onclick = async () => {
        closePicker();
        try { await invoke("send_sticker", { roomId: sendTarget, id: sticker.id }); await loadMessages(true); }
        catch (error) { status(`No se pudo enviar: ${error}`); }
      };
      return stickerImage(button, sticker);
    }),
  ]));
}

// Reduce la imagen a 512 px como máximo, que es lo que esperan las redes.
async function toSticker(file) {
  if (file.type === "image/webp" || file.type === "image/gif") return file;
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 512 / Math.max(bitmap.width, bitmap.height));
  const canvas = new OffscreenCanvas(Math.round(bitmap.width * scale), Math.round(bitmap.height * scale));
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return canvas.convertToBlob({ type: "image/png" });
}

async function addStickers(files, note = $("sticker-note"), then = renderStickers) {
  for (const file of files) {
    try {
      const blob = await toSticker(file);
      await invoke("add_sticker", new Uint8Array(await blob.arrayBuffer()), {
        headers: { filename: encodeURIComponent(file.name.replace(/\.\w+$/, "")), mime: encodeURIComponent(blob.type) },
      });
      note.textContent = `Añadido: ${file.name}`;
    } catch (error) { note.textContent = `${file.name}: ${error}`; }
  }
  // La cuenta se actualiza con el siguiente sync.
  setTimeout(() => then().catch(status), 2500);
}

// --- Reacciones ---
async function toggleReaction(message, key) {
  const roomId = message.via ?? selected;
  const mine = message.reactions?.find((r) => r.key === key)?.mine;
  try {
    if (mine) await invoke("unreact", { roomId, reactionId: mine });
    else await invoke("react", { roomId, eventId: message.id, key });
    await loadMessages();
  } catch (error) { status(`No se pudo reaccionar: ${error}`); }
}

function reactionBar(message) {
  const bar = el("div", "reactions");
  bar.append(...(message.reactions ?? []).map((r) => {
    // Algunas redes usan imágenes como reacción: se muestra un símbolo.
    const image = r.key.startsWith("mxc://");
    const button = el("button", "", image ? "" : `${r.key} ${r.count}`);
    if (image) button.append(emojiImage(r.code ?? "▫", r.key), ` ${r.count}`);
    button.type = "button";
    button.setAttribute("aria-pressed", !!r.mine);
    button.onclick = () => toggleReaction(message, r.key);
    return button;
  }));
  return bar;
}

function messageMenu(event, message) {
  if (message.roomId || message.kind === "deleted") return;
  event.preventDefault();
  const menu = $("menu");
  const quick = el("div", "quick-react");
  quick.append(...QUICK.map((emoji) => {
    const button = el("button", "", emoji);
    button.type = "button";
    button.onclick = () => { closeMenu(); toggleReaction(message, emoji); };
    return button;
  }));
  const item = (icon, label, run) => {
    const button = el("button");
    button.type = "button";
    button.append(el("span", "", icon), label);
    button.onclick = () => { closeMenu(); run(); };
    return button;
  };
  menu.replaceChildren(quick,
    item("↩", "Responder", () => setReply(message)),
    ...messageExtras(message).map(([icon, label, run]) => item(icon, label, run)),
    ...(message.kind === "image" || message.kind === "sticker" ? [item("🖼", "Copiar imagen", () => copyImage(message))] : []),
    ...(message.kind === "image" ? [item("🔤", "Copiar texto de la imagen", () => copyImageText(message))] : []),
    ...pluginItems(message).map(([icon, label, run]) => item(icon, label, run)),
    ...(message.kind === "image" || message.kind === "sticker" ? [item("✂", "Crear sticker…", () => openCropFromMessage(message))] : []),
    ...(message.own ? [] : [item("🚩", "Denunciar", () => reportMessage(message))]),
    item("😀", "Otra reacción…", () => openPicker($("composer"), (emoji) => { closePicker(); toggleReaction(message, emoji); })),
    ...(message.body ? [item("⧉", "Copiar texto", () => navigator.clipboard.writeText(message.body).catch(status))] : []),
    ...(message.kind === "sticker" || message.kind === "image"
      ? [item("⭐", "Guardar como sticker", () => invoke("save_sticker", { eventId: message.id }).then(() => status("Sticker guardado"), status))] : []),
    ...(message.media ? [item("⬇", "Descargar", () => invoke("save_attachment", { eventId: message.id }).then((p) => status(`Guardado en ${p}`), status))] : []),
    ...(message.own ? [item("🗑", "Eliminar para todos", async () => {
      if (!confirm("¿Eliminar este mensaje para todos?")) return;
      try { await invoke("delete_message", { roomId: message.via ?? selected, eventId: message.id }); await loadMessages(); }
      catch (error) { status(`No se pudo eliminar: ${error}`); }
    })] : []));
  const box = event.currentTarget.getBoundingClientRect();
  placeMenu(event.clientX || box.left, event.clientY || box.bottom);
}

// --- Escritura: insertar y autocompletar ":nombre" ---
function insertText(text, replace = 0) {
  const box = $("text");
  box.setRangeText(text, box.selectionStart - replace, box.selectionEnd, "end");
  autosize();
  keepDraft();
  box.focus();
}

let suggestions = [];
function suggestEmoji() {
  const box = $("text");
  const match = box.value.slice(0, box.selectionStart).match(/(?:^|\s):([\p{L}\d_]{2,})$/u);
  suggestions = match ? searchEmoji(match[1], 8).map(([emoji, words]) => ({ emoji, words, length: match[1].length + 1 })) : [];
  $("suggestions").hidden = !suggestions.length;
  $("suggestions").replaceChildren(...suggestions.map((s) => {
    const button = el("button", "", `${s.emoji} ${s.words.split(" ").slice(0, 2).join(" ")}`);
    button.type = "button";
    button.onclick = () => acceptSuggestion(s);
    return button;
  }));
}

function acceptSuggestion(s = suggestions[0]) {
  insertText(`${s.emoji} `, s.length);
  rememberEmoji(s.emoji);
  suggestions = [];
  $("suggestions").hidden = true;
}

function setupEmoji() {
  $("picker-tabs").replaceChildren(...[["recent", "🕘"], ["custom", ""], ...GROUPS].map(([group, icon]) => {
    const button = el("button", "", icon);
    button.type = "button";
    button.dataset.group = group;
    button.onclick = () => (group === "custom" ? showCustomGroup() : showGroup(group));
    return button;
  }));
  $("emoji-search").oninput = () => {
    const query = $("emoji-search").value.trim();
    if (!query) return showGroup(0);
    $("emoji-grid").replaceChildren(...emojiButtons(searchEmoji(query)));
  };
  $("emoji-button").onclick = (e) => {
    e.stopPropagation();
    if (!$("picker").hidden) return closePicker();
    openPicker($("emoji-button"), (emoji) => insertText(emoji), true);
  };
  for (const button of $("picker-mode").children) button.onclick = () => showPickerMode(button.dataset.mode);
  $("sticker-manage").onclick = () => { closePicker(); openSettings("stickers").catch(status); };
  $("sticker-create").onclick = () => { closePicker(); $("crop-file").click(); };
  $("sticker-add").onclick = () => $("sticker-file").click();
  $("sticker-file").onchange = () => { addStickers([...$("sticker-file").files]); $("sticker-file").value = ""; };
  document.addEventListener("pointerdown", (e) => {
    if (!$("picker").contains(e.target) && !$("emoji-button").contains(e.target) && !$("menu").contains(e.target)) closePicker();
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closePicker(); });
}
