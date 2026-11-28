// Creador de stickers, extensiones integradas, ajustes de sala y denuncias.

// --- Extensiones integradas ---
let extensions = stored("extensions", { linkPreviews: true, keywords: false, words: "" });

function matchedKeyword(body) {
  if (!extensions.keywords) return null;
  const text = strip(body);
  return extensions.words.split(",").map((w) => w.trim()).filter(Boolean).find((w) => text.includes(strip(w))) ?? null;
}

function previewCard(preview) {
  const link = linkNode("", preview.url);
  link.className = "link-preview";
  link.append(el("strong", "", preview.title), el("small", "", preview.description), el("small", "", (() => { try { return new URL(preview.url).host; } catch { return preview.url; } })()));
  return link;
}

function renderExtensions() {
  const save = () => { store("extensions", extensions); rendered.clear(); $("messages").replaceChildren(); renderMessages(true); };
  const words = el("input");
  words.value = extensions.words;
  words.placeholder = "factura, urgente, mi nombre";
  words.setAttribute("aria-label", "Palabras separadas por comas");
  words.onchange = () => { extensions.words = words.value; save(); };
  $("extensions").replaceChildren(
    settingsCard("Vista previa de enlaces", settingRow("Mostrar tarjetas", "Usa la que envía el puente; la app no visita el enlace",
      switchControl(extensions.linkPreviews, "Vista previa de enlaces", (v) => { extensions.linkPreviews = v; save(); }))),
    settingsCard("Avisos por palabra", settingRow("Avisar si aparece", "También en chats silenciados, con la app abierta",
      switchControl(extensions.keywords, "Avisos por palabra", (v) => { extensions.keywords = v; save(); })), words));
}

// --- Creador de stickers ---
let crop = null; // { x, y, width, height } en píxeles del lienzo
let original = null;

function drawCropBox() {
  const canvas = $("crop-canvas");
  const scale = canvas.clientWidth / canvas.width;
  Object.assign($("crop-box").style, { left: `${crop.x * scale}px`, top: `${crop.y * scale}px`, width: `${crop.width * scale}px`, height: `${crop.height * scale}px` });
}

async function openCrop(blob) {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, 1024 / Math.max(bitmap.width, bitmap.height));
  const canvas = $("crop-canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  original = context.getImageData(0, 0, canvas.width, canvas.height);
  const fit = Math.min(1, 420 / canvas.width, (innerHeight * 0.45) / canvas.height);
  canvas.style.width = `${canvas.width * fit}px`;
  canvas.style.height = `${canvas.height * fit}px`;
  $("crop-stage").style.width = canvas.style.width;
  $("crop-note").textContent = "";
  crop = { x: 0, y: 0, width: canvas.width, height: canvas.height };
  $("crop").showModal();
  drawCropBox();
}

function openCropFromMessage(message) {
  blobUrl(message).then(async (url) => openCrop(await (await fetch(url)).blob()), (e) => status(friendlyError(e)));
}

// Un píxel es "fondo" si es transparente o se parece al color de la esquina.
function backgroundTest(data) {
  const corner = data.slice(0, 4);
  return (i) => data[i + 3] < 16 || (corner[3] >= 16 && Math.abs(data[i] - corner[0]) + Math.abs(data[i + 1] - corner[1]) + Math.abs(data[i + 2] - corner[2]) < 48);
}

// Ajusta el recuadro a lo que no es fondo.
function autoCrop() {
  const canvas = $("crop-canvas");
  const { data, width, height } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
  const isBackground = backgroundTest(data);
  let left = width, top = height, right = -1, bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (isBackground((y * width + x) * 4)) continue;
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
    }
  }
  if (right < 0) return ($("crop-note").textContent = "Toda la imagen parece fondo");
  crop = { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
  drawCropBox();
}

// Rellena desde los bordes: solo desaparece el fondo conectado con ellos.
function removeBackground() {
  const canvas = $("crop-canvas");
  const context = canvas.getContext("2d");
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  const { data, width, height } = image;
  const isBackground = backgroundTest(data);
  const seen = new Uint8Array(width * height);
  const pending = [];
  const visit = (x, y) => {
    const p = y * width + x;
    if (x < 0 || y < 0 || x >= width || y >= height || seen[p] || !isBackground(p * 4)) return;
    seen[p] = 1;
    pending.push(p);
  };
  for (let x = 0; x < width; x++) { visit(x, 0); visit(x, height - 1); }
  for (let y = 0; y < height; y++) { visit(0, y); visit(width - 1, y); }
  while (pending.length) {
    const p = pending.pop();
    const x = p % width, y = (p - x) / width;
    visit(x + 1, y); visit(x - 1, y); visit(x, y + 1); visit(x, y - 1);
  }
  for (let p = 0; p < seen.length; p++) if (seen[p]) data[p * 4 + 3] = 0;
  context.putImageData(image, 0, 0);
  $("crop-note").textContent = "Fondo quitado. Funciona mejor con fondos lisos.";
}

async function saveCrop() {
  const side = Math.max(crop.width, crop.height);
  const scale = Math.min(1, 512 / side);
  const out = new OffscreenCanvas(Math.max(1, Math.round(crop.width * scale)), Math.max(1, Math.round(crop.height * scale)));
  out.getContext("2d").drawImage($("crop-canvas"), crop.x, crop.y, crop.width, crop.height, 0, 0, out.width, out.height);
  const blob = await out.convertToBlob({ type: "image/png" });
  $("crop-note").textContent = "Guardando…";
  try {
    await invoke("add_sticker", new Uint8Array(await blob.arrayBuffer()), { headers: { filename: "sticker", mime: "image%2Fpng" } });
    $("crop").close();
    status("Sticker guardado; aparecerá tras sincronizar");
  } catch (error) { $("crop-note").textContent = error; }
}

function dragCrop(event) {
  const resize = event.target.tagName === "I";
  const canvas = $("crop-canvas");
  const scale = canvas.clientWidth / canvas.width;
  const start = { px: event.clientX, py: event.clientY, ...crop };
  const move = (e) => {
    const dx = (e.clientX - start.px) / scale, dy = (e.clientY - start.py) / scale;
    const clamp = (v, min, max) => Math.round(Math.min(max, Math.max(min, v)));
    if (resize) {
      crop.width = clamp(start.width + dx, 24, canvas.width - crop.x);
      crop.height = clamp(start.height + dy, 24, canvas.height - crop.y);
    } else {
      crop.x = clamp(start.x + dx, 0, canvas.width - crop.width);
      crop.y = clamp(start.y + dy, 0, canvas.height - crop.height);
    }
    drawCropBox();
  };
  const stop = () => { removeEventListener("pointermove", move); removeEventListener("pointerup", stop); };
  addEventListener("pointermove", move);
  addEventListener("pointerup", stop);
  event.preventDefault();
}

// --- Denunciar y ajustes de sala ---
async function reportMessage(message) {
  const reason = await askText("Motivo de la denuncia", "");
  if (reason === null) return;
  try {
    await invoke("report", { roomId: roomOf(message), eventId: message.id, reason });
    status("Denuncia enviada al servidor");
  } catch (error) { status(`No se pudo denunciar: ${error}`); }
}

function roomSettingsPanel(room) {
  const panel = el("div", "room-settings", "Cargando…");
  invoke("room_settings", { roomId: room.id }).then((settings) => {
    const set = (setting, value) => invoke("set_room_setting", { roomId: room.id, setting, value: String(value) })
      .then(() => status("Cambio enviado"), (error) => status(`La red no deja cambiarlo: ${error}`));
    const topic = el("textarea");
    topic.rows = 3;
    topic.value = settings.topic;
    topic.setAttribute("aria-label", "Tema de la sala");
    const file = el("input");
    file.type = "file";
    file.accept = "image/*";
    file.setAttribute("aria-label", "Avatar de la sala");
    file.onchange = async () => {
      const [image] = file.files;
      if (!image) return;
      invoke("set_room_avatar", new Uint8Array(await image.arrayBuffer()), { headers: { room: encodeURIComponent(room.id), mime: encodeURIComponent(image.type) } })
        .then(() => status("Avatar cambiado"), (error) => status(`No se pudo: ${error}`));
    };
    const join = el("select");
    join.setAttribute("aria-label", "Quién puede entrar");
    join.append(...[["invite", "Solo con invitación"], ["knock", "Pidiéndolo"], ["public", "Cualquiera"]].map(([value, label]) => {
      const option = el("option", "", label);
      option.value = value;
      return option;
    }));
    join.value = settings.join_rule ?? "invite";
    join.onchange = () => {
      if (join.value === "public" && !confirm("¿Permitir que cualquiera entre en esta sala?")) return (join.value = settings.join_rule ?? "invite");
      set("join_rule", join.value);
    };
    const flag = (key, label) => settingRow(label, "", switchControl(settings[key], label, (v) => set(key, v)));
    panel.replaceChildren(
      el("small", "", "Tema"), topic, smallButton("Guardar tema", "", () => set("topic", topic.value)),
      el("small", "", "Avatar"), file,
      flag("only_admins_write", "Solo administradores escriben"),
      flag("only_admins_invite", "Solo administradores invitan"),
      settingRow("Quién puede entrar", "", join));
  }).catch((error) => { panel.textContent = error; });
  return panel;
}

function setupStudio() {
  $("crop-file").onchange = () => { const [file] = $("crop-file").files; if (file) openCrop(file).catch(status); $("crop-file").value = ""; };
  $("crop-box").onpointerdown = dragCrop;
  $("crop-auto").onclick = autoCrop;
  $("crop-square").onclick = () => {
    const side = Math.min(crop.width, crop.height);
    crop = { x: Math.round(crop.x + (crop.width - side) / 2), y: Math.round(crop.y + (crop.height - side) / 2), width: side, height: side };
    drawCropBox();
  };
  $("crop-background").onclick = removeBackground;
  $("crop-reset").onclick = () => {
    $("crop-canvas").getContext("2d").putImageData(original, 0, 0);
    crop = { x: 0, y: 0, width: $("crop-canvas").width, height: $("crop-canvas").height };
    $("crop-note").textContent = "";
    drawCropBox();
  };
  $("crop-save").onclick = () => saveCrop().catch((e) => { $("crop-note").textContent = e; });
}
