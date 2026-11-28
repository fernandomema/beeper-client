// Ajustes de apariencia, notificaciones y stickers.

// --- Apariencia ---
const APPEARANCE = { zoom: 1, textSize: 14, accent: "", density: "normal", partsIn: null, partsOut: null, colorIn: "", colorOut: "", networkColors: false, previews: true, enterSends: true };
const BASE_PARTS = { shape: "round", fill: "solid", tail: false, bar: false, shadow: false };
const PRESET_PARTS = {
  round: { ...BASE_PARTS }, tail: { ...BASE_PARTS, shape: "soft", tail: true }, pill: { ...BASE_PARTS, shape: "pill" },
  square: { ...BASE_PARTS, shape: "square" }, outline: { ...BASE_PARTS, fill: "outline" }, gradient: { ...BASE_PARTS, fill: "gradient" },
  card: { ...BASE_PARTS, shape: "soft", fill: "card", shadow: true }, flat: { ...BASE_PARTS, fill: "none" },
};

function applyParts(node, side, parts) {
  for (const [key, value] of Object.entries(parts)) node.dataset[`${side}${key[0].toUpperCase()}${key.slice(1)}`] = value;
}

let look = (() => {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem("appearance") ?? "{}"); } catch {}
  const merged = { ...APPEARANCE, ...saved };
  // Los estilos antiguos eran un solo nombre: se convierten en sus piezas.
  for (const side of ["In", "Out"]) {
    merged[`parts${side}`] = { ...PRESET_PARTS.round, ...(PRESET_PARTS[saved[`bubbles${side}`] ?? saved.bubbles] ?? {}), ...(merged[`parts${side}`] ?? {}) };
  }
  return merged;
})();

function applyAppearance() {
  const root = document.documentElement;
  root.style.setProperty("--text-size", `${look.textSize}px`);
  if (look.accent) root.style.setProperty("--accent", look.accent);
  else root.style.removeProperty("--accent");
  // Un tema del marketplace manda sobre el acento.
  if (typeof market !== "undefined" && market.theme) applyMarketTheme();
  root.dataset.density = look.density;
  // El estilo va en cada contenedor de mensajes, para que las muestras usen el suyo.
  applyParts($("messages"), "in", look.partsIn);
  applyParts($("messages"), "out", look.partsOut);
  for (const [side, color] of [["in", look.colorIn], ["out", look.colorOut]]) {
    if (color) {
      root.style.setProperty(`--msg-${side}`, color);
      root.style.setProperty(`--msg-${side}-text`, readableOn(color));
    } else {
      root.style.removeProperty(`--msg-${side}`);
      root.style.removeProperty(`--msg-${side}-text`);
    }
  }
  root.classList.toggle("network-colors", look.networkColors);
  root.classList.toggle("no-previews", !look.previews);
  window.__TAURI__.webview?.getCurrentWebview().setZoom(look.zoom).catch((e) => status(`Zoom: ${e}`));
}

function setLook(change) {
  look = { ...look, ...change };
  try { localStorage.setItem("appearance", JSON.stringify(look)); } catch {}
  applyAppearance();
}

const zoomBy = (step) => setLook({ zoom: Math.min(2, Math.max(0.6, Math.round((look.zoom + step) * 10) / 10)) });

function settingRow(label, hint, control) {
  const row = el("div", "setting");
  const text = el("span");
  text.append(el("span", "", label), el("small", "", hint));
  row.append(text, control);
  return row;
}

function switchControl(checked, label, onChange) {
  const input = el("input", "toggle");
  input.type = "checkbox";
  input.setAttribute("role", "switch");
  input.setAttribute("aria-label", label);
  input.checked = checked;
  input.onchange = () => onChange(input.checked);
  return input;
}

function segmented(options, value, onChange) {
  const box = el("div", "segmented");
  box.append(...options.map(([id, label]) => {
    const button = el("button", "", label);
    button.type = "button";
    button.setAttribute("aria-pressed", id === value);
    button.onclick = () => {
      for (const other of box.children) other.setAttribute("aria-pressed", other === button);
      onChange(id);
    };
    return button;
  }));
  return box;
}

function settingsCard(title, ...rows) {
  const card = el("div", "card settings-card");
  card.append(el("h4", "", title), ...rows);
  return card;
}

// --- Estilos de burbuja, con muestra real ---
const BUBBLES = [
  ["round", "Moderno"], ["tail", "Con cola"], ["pill", "Píldora"], ["square", "Recto"],
  ["outline", "Contorno"], ["gradient", "Degradado"], ["card", "Tarjeta"], ["flat", "Sin burbujas"],
];

// Mismas clases que un mensaje de verdad, así la muestra no miente.
function sampleMessage(own, name, body, time) {
  const message = el("div", own ? "msg own first" : "msg first");
  const sender = el("span", own ? "sender self" : "sender", name);
  sender.style.setProperty("--hue", hue(name));
  message.style.setProperty("--net", own ? COLORS.telegram : COLORS.whatsapp);
  message.append(sender, el("span", "body", body), el("time", "", time));
  const row = el("div", own ? "row own" : "row");
  row.append(message);
  return row;
}

// Negro o blanco, el que más contraste con el color elegido.
function readableOn(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return r * 0.299 + g * 0.587 + b * 0.114 > 150 ? "#111116" : "#ffffff";
}

// Con `only` ("In" u "Out") la muestra enseña un solo lado.
// Con `only` ("In" u "Out") la muestra enseña un solo lado.
function sample(incoming, outgoing, full, only) {
  const box = el("div", "bubble-sample");
  applyParts(box, "in", incoming);
  applyParts(box, "out", outgoing);
  box.setAttribute("aria-hidden", "true");
  box.append(
    sampleMessage(false, "Ana", full ? "¿Quedamos mañana para comer? 🍝" : "¡Hola!", "13:02"),
    sampleMessage(true, "Tú", full ? "¡Claro! A las dos en el sitio de siempre." : "¿Qué tal?", "13:04"),
    ...(full ? [sampleMessage(false, "Ana", "Perfecto 👌", "13:05")] : []));
  if (only) {
    for (const row of [...box.children]) if (row.classList.contains("own") !== (only === "Out")) row.remove();
  }
  return box;
}

let editingSide = "In"; // "In" (recibidos) u "Out" (enviados)

const sameParts = (a, b) => Object.keys(BASE_PARTS).every((key) => a[key] === b[key]);

function bubbleGallery() {
  const side = editingSide;
  const parts = look[`parts${side}`];
  const preview = el("div", "bubble-preview");
  preview.dataset.editing = side;
  preview.append(sample(look.partsIn, look.partsOut, true));
  const redraw = (change) => { setLook(change); renderAppearance(); };
  const set = (change) => redraw({ [`parts${side}`]: { ...parts, ...change } });

  const which = segmented([["In", "Recibidos"], ["Out", "Enviados"]], side, (v) => { editingSide = v; renderAppearance(); });
  const same = el("button", "", "Igualar el otro lado");
  same.type = "button";
  same.onclick = () => {
    const other = side === "In" ? "Out" : "In";
    const shown = look[`color${side}`] || (side === "Out" ? currentColor("--accent") : currentColor("--bubble"));
    redraw({ [`parts${other}`]: { ...parts }, [`color${other}`]: shown, [`color${side}`]: shown });
  };

  const presets = [...BUBBLES.map(([id, label]) => [label, PRESET_PARTS[id]]), ...marketStyles()];
  const grid = el("div", "bubble-grid");
  grid.append(...presets.map(([label, preset]) => {
    const button = el("button", "bubble-option");
    button.type = "button";
    button.setAttribute("aria-pressed", sameParts(parts, preset));
    button.setAttribute("aria-label", `Estilo ${label}`);
    button.append(sample(preset, preset, false, side), el("span", "", label));
    button.onclick = () => set(preset);
    return button;
  }));

  const choice = (key, label, options) => settingRow(label, "", segmented(options, parts[key], (v) => set({ [key]: v })));
  const flag = (key, label, hint) => settingRow(label, hint, switchControl(parts[key], label, (v) => set({ [key]: v })));

  const picker = el("input");
  picker.type = "color";
  picker.setAttribute("aria-label", "Color de la burbuja");
  picker.value = look[`color${side}`] || (side === "Out" ? "#6552e0" : "#2b2b34");
  picker.onchange = () => redraw({ [`color${side}`]: picker.value });
  const reset = el("button", "", "Por defecto");
  reset.type = "button";
  reset.disabled = !look[`color${side}`];
  reset.onclick = () => redraw({ [`color${side}`]: "" });
  const color = el("div", "stepper");
  color.append(picker, reset);

  return settingsCard("Estilo de los mensajes", preview,
    settingRow("Estoy editando", "Cada lado tiene su estilo y su color", which),
    el("h4", "", "Presets"), grid,
    el("h4", "", "Personalizar"),
    choice("shape", "Forma", [["round", "Redonda"], ["soft", "Suave"], ["pill", "Píldora"], ["square", "Recta"]]),
    choice("fill", "Relleno", [["solid", "Sólido"], ["outline", "Contorno"], ["gradient", "Degradado"], ["card", "Tinte"], ["none", "Ninguno"]]),
    flag("tail", "Pestañita", "El pico del primer mensaje de cada bloque"),
    flag("bar", "Borde lateral", "Franja del color de la red"),
    flag("shadow", "Sombra", ""),
    settingRow("Color", "", color), same);
}

// Valor real de una variable de tema, como #rrggbb.
function currentColor(name) {
  const probe = el("span");
  probe.style.color = `var(${name})`;
  document.body.append(probe);
  const parts = getComputedStyle(probe).color.match(/[\d.]+/g) ?? [0, 0, 0];
  probe.remove();
  return `#${parts.slice(0, 3).map((v) => Math.round(Number(v)).toString(16).padStart(2, "0")).join("")}`;
}

const ACCENTS = ["", "#2f7cf6", "#12a37f", "#e0457b", "#e8701a", "#c93c3c"];

function renderAppearance() {
  const zoom = el("div", "stepper");
  const value = el("span", "", `${Math.round(look.zoom * 100)} %`);
  const step = (label, aria, run) => {
    const button = el("button", "", label);
    button.type = "button";
    button.setAttribute("aria-label", aria);
    button.onclick = () => { run(); value.textContent = `${Math.round(look.zoom * 100)} %`; };
    return button;
  };
  zoom.append(step("−", "Reducir zoom", () => zoomBy(-0.1)), value, step("+", "Aumentar zoom", () => zoomBy(0.1)),
    step("Restablecer", "Restablecer zoom", () => setLook({ zoom: 1 })));

  const accents = el("div", "swatches");
  accents.append(...ACCENTS.map((color) => {
    const button = el("button");
    button.type = "button";
    button.setAttribute("aria-label", color || "Color por defecto");
    button.setAttribute("aria-pressed", look.accent === color);
    button.style.background = color || "#6552e0";
    button.onclick = () => { setLook({ accent: color }); renderAppearance(); };
    return button;
  }));

  const flag = (key, label, hint) => settingRow(label, hint, switchControl(look[key], label, (v) => { setLook({ [key]: v }); render(); if (key === "networkColors") renderAppearance(); }));
  $("appearance-options").replaceChildren(
    bubbleGallery(),
    settingsCard("Tamaño",
      settingRow("Zoom", "También con Ctrl + y Ctrl −", zoom),
      settingRow("Texto de los mensajes", "", segmented([[13, "Pequeño"], [14, "Normal"], [16, "Grande"], [18, "Enorme"]], look.textSize, (v) => setLook({ textSize: v }))),
      settingRow("Densidad de la lista", "", segmented([["compact", "Compacta"], ["normal", "Normal"], ["roomy", "Amplia"]], look.density, (v) => setLook({ density: v })))),
    settingsCard("Estilo",
      settingRow("Color de acento", "", accents),
      flag("networkColors", "Color de cada red en los mensajes", "Útil para distinguirlas en chats juntados")),
    settingsCard("Privacidad", ...readingSettings(),
      settingRow("Mostrar que estoy escribiendo", "Tus contactos ven «escribiendo…»",
        switchControl(experiments.sendTyping, "Mostrar que estoy escribiendo", (v) => { experiments.sendTyping = v; store("experiments", experiments); }))),
    settingsCard("Idioma", settingRow("Idioma", "",
      segmented([["auto", "Automático"], ["es", "Español"], ["en", "English"]], language, setLanguage))),
    settingsCard("Comportamiento",
      flag("previews", "Mostrar el último mensaje en la lista", ""),
      flag("enterSends", "Enter envía el mensaje", "Si se desactiva, se envía con Ctrl + Enter")));
}

// --- Stickers por carpetas ---
let draft = [];
let folders = [];
let folder = null; // null: todos; "": sin carpeta
const selection = new Set();
let dragged = [];

async function saveStickers(removed = []) {
  const edits = draft.map(({ id, body, group }) => ({ id, body, group }));
  $("manage-note").textContent = "Guardando…";
  try {
    await invoke("update_stickers", { edits, removed, folders });
    $("manage-note").textContent = "Guardado";
  } catch (error) { $("manage-note").textContent = `No se pudo guardar: ${error}`; }
}

const inFolder = (sticker) => folder === null || sticker.group === folder;

function changed(removed) {
  saveStickers(removed);
  drawStickerManager();
}

function moveTo(ids, target) {
  for (const sticker of draft) if (ids.includes(sticker.id)) sticker.group = target;
  selection.clear();
  changed();
}

// Coloca los arrastrados delante de `before`.
function reorder(ids, before) {
  if (ids.includes(before.id)) return;
  const moving = draft.filter((s) => ids.includes(s.id));
  draft = draft.filter((s) => !ids.includes(s.id));
  for (const sticker of moving) if (folder === null) sticker.group = before.group;
  draft.splice(draft.indexOf(before), 0, ...moving);
  changed();
}

function folderRow(id, label, icon) {
  const item = el("li");
  const button = el("button", "folder");
  button.type = "button";
  button.setAttribute("aria-current", folder === id);
  button.append(el("span", "", icon), el("span", "folder-name", label),
    el("small", "", String(draft.filter((s) => id === null || s.group === id).length)));
  button.onclick = () => { folder = id; selection.clear(); drawStickerManager(); };
  if (id !== null) {
    button.ondragover = (e) => { e.preventDefault(); button.classList.add("drop"); };
    button.ondragleave = () => button.classList.remove("drop");
    button.ondrop = (e) => { e.preventDefault(); if (dragged.length) moveTo(dragged, id); };
  }
  item.append(button);
  return item;
}

function tool(label, run, className = "") {
  const button = el("button", className, label);
  button.type = "button";
  button.onclick = run;
  return button;
}

// Pide un texto en un diálogo propio: `prompt()` no es fiable en todos los WebView.
function askText(title, value) {
  return new Promise((resolve) => {
    $("ask-title").textContent = title;
    $("ask-input").value = value;
    $("ask").returnValue = "";
    $("ask").onclose = () => resolve($("ask").returnValue === "ok" ? $("ask-input").value.trim() : null);
    $("ask").showModal();
    $("ask-input").select();
  });
}

async function renameFolder(old) {
  const name = await askText("Nuevo nombre de la carpeta", old);
  if (!name || name === old) return;
  folders = [...new Set(folders.map((f) => (f === old ? name : f)))];
  for (const sticker of draft) if (sticker.group === old) sticker.group = name;
  folder = name;
  changed();
}

function shiftFolder(name, step) {
  const from = folders.indexOf(name), to = from + step;
  if (to < 0 || to >= folders.length) return;
  [folders[from], folders[to]] = [folders[to], folders[from]];
  changed();
}

function drawToolbar(visible) {
  const bar = $("manage-toolbar");
  const chosen = draft.filter((s) => selection.has(s.id));
  if (!chosen.length) {
    bar.replaceChildren(
      tool("＋ Añadir imágenes", () => $("manage-file").click(), "primary"),
      ...(visible.length ? [tool("Seleccionar todo", () => { visible.forEach((s) => selection.add(s.id)); drawStickerManager(); })] : []),
      ...(folder ? [
        tool("✎ Renombrar", () => renameFolder(folder)),
        tool("↑", () => shiftFolder(folder, -1)),
        tool("↓", () => shiftFolder(folder, 1)),
        tool("Eliminar carpeta", () => {
          if (!confirm(`¿Eliminar la carpeta "${folder}"? Sus stickers se conservan.`)) return;
          folders = folders.filter((f) => f !== folder);
          for (const sticker of draft) if (sticker.group === folder) sticker.group = "";
          folder = null;
          changed();
        }),
      ] : []));
    return;
  }
  const move = el("select");
  move.setAttribute("aria-label", "Mover a carpeta");
  move.append(...[["-", "Mover a…"], ["", "Sin carpeta"], ...folders.map((f) => [f, f])].map(([value, label]) => {
    const option = el("option", "", label);
    option.value = value;
    return option;
  }));
  move.onchange = () => { if (move.value !== "-") moveTo(chosen.map((s) => s.id), move.value); };
  bar.replaceChildren(
    el("strong", "", `${chosen.length} seleccionados`), move,
    ...(chosen.length === 1 ? [tool("✎ Nombre", async () => {
      const name = await askText("Nombre del sticker", chosen[0].body);
      if (name) { chosen[0].body = name; changed(); }
    })] : []),
    tool("🗑 Borrar", () => {
      if (!confirm(`¿Borrar ${chosen.length} sticker(s)?`)) return;
      const removed = chosen.map((s) => s.id);
      draft = draft.filter((s) => !selection.has(s.id));
      selection.clear();
      changed(removed);
    }),
    tool("Cancelar", () => { selection.clear(); drawStickerManager(); }));
}

function drawStickerManager() {
  $("folder-list").replaceChildren(
    folderRow(null, "Todos", "🗂"),
    ...folders.map((name) => folderRow(name, name, "📁")),
    folderRow("", "Sin carpeta", "📄"));
  const visible = draft.filter(inFolder);
  drawToolbar(visible);
  $("manage-grid").replaceChildren(...visible.map((sticker) => {
    const tile = el("button", "sticker-choice", "…");
    tile.type = "button";
    tile.title = sticker.body;
    tile.setAttribute("aria-label", sticker.body);
    tile.setAttribute("aria-pressed", selection.has(sticker.id));
    tile.draggable = true;
    stickerImage(tile, sticker);
    tile.onclick = () => {
      selection.has(sticker.id) ? selection.delete(sticker.id) : selection.add(sticker.id);
      drawStickerManager();
    };
    tile.ondragstart = (e) => {
      dragged = selection.has(sticker.id) ? [...selection] : [sticker.id];
      e.dataTransfer.setData("text/plain", sticker.id);
    };
    tile.ondragend = () => { dragged = []; };
    tile.ondragover = (e) => e.preventDefault();
    tile.ondrop = (e) => { e.preventDefault(); if (dragged.length) reorder(dragged, sticker); };
    return tile;
  }));
  if (!visible.length) {
    $("manage-grid").replaceChildren(el("p", "hint", draft.length ? "Carpeta vacía: arrastra stickers hasta ella o añade imágenes" : "Todavía no tienes stickers: añade o suelta imágenes aquí"));
  }
}

async function renderStickerManager() {
  const [stickers, saved] = await Promise.all([invoke("stickers"), invoke("sticker_folders")]);
  draft = stickers;
  // Carpetas guardadas más las que solo constan en algún sticker.
  folders = [...new Set([...saved, ...stickers.map((s) => s.group).filter(Boolean)])];
  if (folder && !folders.includes(folder)) folder = null;
  selection.clear();
  drawStickerManager();
}

// Los nuevos entran en la carpeta abierta cuando la cuenta los devuelve.
function importStickers(files) {
  const before = new Set(draft.map((s) => s.id));
  const target = folder;
  addStickers(files, $("manage-note"), async () => {
    await renderStickerManager();
    const added = draft.filter((s) => !before.has(s.id)).map((s) => s.id);
    if (target && added.length) moveTo(added, target);
  });
}

function setupManage() {
  applyAppearance();
  $("manage-file").onchange = () => { importStickers([...$("manage-file").files]); $("manage-file").value = ""; };
  $("manage-grid").ondragover = (e) => e.preventDefault();
  $("manage-grid").ondrop = (e) => {
    e.preventDefault();
    const images = [...e.dataTransfer.files].filter((f) => f.type.startsWith("image/"));
    if (images.length) importStickers(images);
  };
  $("folder-new").onsubmit = (e) => {
    e.preventDefault();
    const name = $("folder-name").value.trim();
    if (!name) return;
    if (!folders.includes(name)) folders.push(name);
    $("folder-name").value = "";
    folder = name;
    selection.clear();
    changed();
  };
  document.addEventListener("keydown", (e) => {
    if (!e.ctrlKey) return;
    if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomBy(0.1); }
    if (e.key === "-") { e.preventDefault(); zoomBy(-0.1); }
    if (e.key === "0") { e.preventDefault(); setLook({ zoom: 1 }); }
  });
}
