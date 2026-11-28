// Buscar en el chat, pegar y soltar archivos, copiar imágenes, formato de texto,
// envío programado y verificación pedida desde otro dispositivo.

// --- Errores de red al descargar ---
function friendlyError(error) {
  const text = String(error);
  if (/certificate|CaUsedAsEndEntity|UnknownIssuer/i.test(text)) {
    return "Tu red está interceptando la descarga (certificado no válido). Prueba otra red o una VPN.";
  }
  if (/error sending request|timed out/i.test(text)) return "Sin conexión con el servidor de archivos";
  return text;
}

// --- Texto con formato: se reconstruye con una lista blanca de etiquetas ---
const ALLOWED = new Set(["B", "STRONG", "I", "EM", "U", "S", "DEL", "STRIKE", "CODE", "PRE", "BR", "P", "UL", "OL", "LI", "BLOCKQUOTE", "A", "H1", "H2", "H3", "H4", "H5", "H6"]);

function cleanNodes(source, depth = 0) {
  const out = [];
  for (const node of source.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) { out.push(...richText(node.textContent).childNodes); continue; }
    if (node.nodeType !== Node.ELEMENT_NODE || depth > 20) continue;
    // La cita del mensaje respondido ya se muestra aparte.
    if (["MX-REPLY", "SCRIPT", "STYLE", "TEMPLATE"].includes(node.tagName)) continue;
    if (node.tagName === "IMG") { out.push(document.createTextNode(node.getAttribute("alt") ?? "")); continue; }
    const children = cleanNodes(node, depth + 1);
    if (!ALLOWED.has(node.tagName)) { out.push(...children); continue; }
    if (node.tagName === "A") {
      const href = node.getAttribute("href") ?? "";
      // Las menciones (matrix.to) se muestran resaltadas, sin abrir nada.
      if (href.startsWith("https://matrix.to/#/@")) { const chip = el("span", "mention"); chip.append(...children); out.push(chip); continue; }
      if (!/^(https?:\/\/|mailto:)/i.test(href)) { out.push(...children); continue; }
      const link = linkNode("", href);
      link.append(...children);
      let host = "";
      try { host = new URL(href).host; } catch {}
      // El texto lo elige quien escribe: se indica a dónde lleva si no lo dice.
      out.push(link, ...(host && !link.textContent.includes(host) ? [document.createTextNode(` (${host})`)] : []));
      continue;
    }
    const clean = document.createElement(node.tagName.toLowerCase());
    clean.append(...children);
    out.push(clean);
  }
  return out;
}

function messageBody(m) {
  if (!m.html) return richText(m.body);
  // DOMParser no ejecuta nada ni carga recursos.
  const parsed = new DOMParser().parseFromString(m.html, "text/html");
  const body = el("span", "body formatted");
  body.append(...cleanNodes(parsed.body));
  return body;
}

// Barra de formato: envuelve la selección con la sintaxis de Markdown.
const FORMATS = [["B", "Negrita (Ctrl+B)", "**", "**"], ["I", "Cursiva (Ctrl+Shift+I)", "*", "*"], ["S", "Tachado", "~~", "~~"],
  ["<>", "Código", "`", "`"], ["❝", "Cita", "> ", ""], ["•", "Lista", "- ", ""]];

function wrapSelection(before, after) {
  const box = $("text");
  const { selectionStart: start, selectionEnd: end, value } = box;
  const selected = value.slice(start, end);
  // Cita y lista van al principio de cada línea.
  const replacement = after ? `${before}${selected}${after}` : selected.split("\n").map((line) => before + line).join("\n");
  box.setRangeText(replacement, start, end, "end");
  queueMicrotask(keepDraft);
  if (after && !selected) box.setSelectionRange(start + before.length, start + before.length);
  box.focus();
  autosize();
}

function formattingAllowed() {
  return !features?.formatting || Object.values(features.formatting).some((level) => level > 0);
}

function renderFormatBar() {
  const box = $("text");
  const show = document.activeElement === box && box.selectionStart !== box.selectionEnd && formattingAllowed();
  $("format-bar").hidden = !show;
}

// --- Buscar en el chat ---
let found = [];
let foundIndex = 0;

function openSearch() {
  if (!selected) return;
  $("chat-search").hidden = false;
  $("search-input").select();
  runSearch();
}

function closeSearch() {
  $("chat-search").hidden = true;
  found = [];
  for (const [, { node }] of rendered) node.classList.remove("found", "current-found");
  CSS.highlights?.delete("search");
}

function runSearch(keep) {
  const query = strip($("search-input").value.trim());
  found = query ? messages.filter((m) => strip(`${m.body} ${m.media?.filename ?? ""} ${m.poll?.question ?? ""}`).includes(query)).map((m) => m.id) : [];
  foundIndex = keep ? Math.max(0, found.indexOf(keep)) : found.length - 1;
  showFound();
}

function showFound() {
  for (const [key, { node }] of rendered) {
    node.classList.toggle("found", found.includes(key));
    node.classList.toggle("current-found", key === found[foundIndex]);
  }
  $("search-count").textContent = $("search-input").value.trim() ? (found.length ? `${foundIndex + 1}/${found.length}` : "Sin resultados") : "";
  rendered.get(found[foundIndex])?.node.scrollIntoView({ block: "center" });
}

function stepSearch(delta) {
  if (!found.length) return;
  foundIndex = (foundIndex + delta + found.length) % found.length;
  showFound();
}

async function searchOlder() {
  const button = $("search-older");
  button.disabled = true;
  const before = messages.length;
  const current = found[foundIndex];
  await loadOlder().catch(status);
  runSearch(current);
  button.disabled = historyLimit >= 800;
  if (messages.length === before) status("No hay mensajes más antiguos disponibles");
}

// --- Pegar y soltar archivos ---
let toSend = [];

function offerFiles(files) {
  if (!selected || !files.length) return;
  toSend = [...files].slice(0, 10);
  $("send-preview").replaceChildren(...toSend.map((file) => {
    if (file.type.startsWith("image/")) {
      const img = el("img");
      img.src = URL.createObjectURL(file);
      img.onload = () => URL.revokeObjectURL(img.src);
      img.alt = file.name;
      return img;
    }
    return el("p", "", `📄 ${file.name} · ${fileSize(file.size)}`);
  }));
  $("send-title").textContent = `Enviar a ${$("title").textContent}`;
  $("send-caption").value = "";
  $("send-files").showModal();
  $("send-caption").focus();
}

async function sendFiles(files, caption) {
  const roomId = sendTarget;
  for (const [i, file] of files.entries()) {
    status(`Enviando ${file.name || "archivo"}…`);
    const encode = encodeURIComponent;
    const mime = file.type || "application/octet-stream";
    const name = file.name || `pegado.${mime.split("/")[1] ?? "bin"}`;
    await invoke("send_file", new Uint8Array(await file.arrayBuffer()), {
      headers: { room: encode(roomId), filename: encode(name), mime: encode(mime), caption: encode(i === 0 ? caption : "") },
    });
  }
  status("Enviado");
  await loadMessages(true);
}

// --- Copiar y pegar, con el portapapeles del sistema ---
async function copyImage(message) {
  status("Copiando imagen…");
  try {
    await invoke("copy_image", { eventId: message.id });
    status("Imagen copiada");
  } catch (error) { status(`No se pudo copiar la imagen: ${friendlyError(error)}`); }
}

function onPaste(e) {
  if (document.querySelector("dialog[open]") || !selected) return;
  const files = [...(e.clipboardData?.items ?? [])].filter((i) => i.kind === "file").map((i) => i.getAsFile()).filter((f) => f && f.size);
  if (files.length) { e.preventDefault(); return offerFiles(files); }
  const text = e.clipboardData?.getData("text/plain") ?? "";
  const looksLikeFile = /^(file:\/\/|\/\S.*\.(png|jpe?g|gif|webp|mp4|webm|mp3|ogg|pdf)$)/i.test(text.trim());
  // Texto normal: lo pega el navegador.
  if (text && !looksLikeFile) return;
  e.preventDefault();
  invoke("read_clipboard").then((pasted) => {
    if (!pasted.length) { if (text) insertText(text); return; }
    offerFiles(pasted.map((f) => new File([Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0))], f.name, { type: f.mime })));
  }, (error) => { if (text) insertText(text); status(`No se pudo pegar: ${error}`); });
}

// --- Envío programado: la app tiene que estar abierta (la bandeja vale) ---
let scheduled = (() => { try { return JSON.parse(localStorage.getItem("scheduled") ?? "[]"); } catch { return []; } })();
let sendingScheduled = false;

function saveScheduled() {
  try { localStorage.setItem("scheduled", JSON.stringify(scheduled)); } catch { status("No se pudo guardar el envío programado"); }
  renderScheduledBar();
}

function renderScheduledBar() {
  const mine = scheduled.filter((s) => selected && chatMembers(selected).some((r) => r.id === s.roomId));
  $("scheduled-bar").hidden = !mine.length;
  $("scheduled-bar").textContent = `🕒 ${mine.length} mensaje(s) programado(s)`;
}

function openSchedule() {
  const text = $("text").value.trim();
  $("schedule-text").value = text;
  const soon = new Date(Date.now() + 3600e3 - new Date().getTimezoneOffset() * 60e3);
  $("schedule-when").value = soon.toISOString().slice(0, 16);
  renderScheduledList();
  $("schedule").showModal();
}

function renderScheduledList() {
  $("schedule-list").replaceChildren(...[...scheduled].sort((a, b) => a.at - b.at).map((item) => {
    const row = el("li", "card");
    const room = rooms.find((r) => r.id === item.roomId);
    row.append(el("strong", "", `${room?.name ?? "Chat"} · ${new Date(item.at).toLocaleString()}`), el("span", "", item.text),
      ...(item.error ? [el("span", "error", item.error)] : []),
      smallButton("Cancelar envío", "", () => { scheduled = scheduled.filter((s) => s !== item); saveScheduled(); renderScheduledList(); }));
    return row;
  }));
}

async function sendDue() {
  if (sendingScheduled || !rooms.length) return;
  sendingScheduled = true;
  for (const item of scheduled.filter((s) => s.at <= Date.now() && !s.error)) {
    // Si la app estuvo cerrada mucho tiempo, no se envía solo: se pregunta.
    if (Date.now() - item.at > 12 * 3600e3) { item.error = "No se envió: la app estaba cerrada a esa hora"; continue; }
    try {
      await invoke("send_text", { roomId: item.roomId, text: item.text });
      scheduled = scheduled.filter((s) => s !== item);
      status("Mensaje programado enviado");
    } catch (error) { item.error = `No se pudo enviar: ${error}`; }
  }
  saveScheduled();
  sendingScheduled = false;
}

// --- Verificación pedida desde otro dispositivo ---
let askingVerification = false;

async function checkIncomingVerification() {
  if (askingVerification || $("verification").open) return;
  if (!(await invoke("incoming_verification"))) return;
  askingVerification = true;
  $("incoming").showModal();
}

async function answerVerification(accept) {
  $("incoming").close();
  askingVerification = false;
  try {
    await invoke("answer_verification", { accept });
    if (!accept) return;
    stopPolling();
    showVerification({ state: "waiting" });
    $("verification").showModal();
    poll();
  } catch (error) { status(`Verificación: ${error}`); }
}

function setupExtras() {
  $("format-bar").replaceChildren(...FORMATS.map(([label, title, before, after]) => {
    const button = el("button", "", label);
    button.type = "button";
    button.title = title;
    button.setAttribute("aria-label", title);
    // No debe quitar la selección del cuadro de texto.
    button.onpointerdown = (e) => e.preventDefault();
    button.onclick = () => wrapSelection(before, after);
    return button;
  }));
  document.addEventListener("selectionchange", renderFormatBar);
  $("text").addEventListener("keydown", (e) => {
    if (!e.ctrlKey || !formattingAllowed()) return;
    const key = e.key.toLowerCase();
    if (key === "b") { e.preventDefault(); wrapSelection("**", "**"); }
    if (key === "i" && e.shiftKey) { e.preventDefault(); wrapSelection("*", "*"); }
  });

  $("search-input").oninput = () => runSearch();
  $("search-input").onkeydown = (e) => {
    if (e.key === "Enter") { e.preventDefault(); stepSearch(e.shiftKey ? 1 : -1); }
    if (e.key === "Escape") closeSearch();
  };
  $("search-prev").onclick = () => stepSearch(-1);
  $("search-next").onclick = () => stepSearch(1);
  $("search-older").onclick = searchOlder;
  $("search-close").onclick = closeSearch;

  document.addEventListener("paste", onPaste);
  const drop = document.querySelector("main > section");
  drop.addEventListener("dragover", (e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); drop.classList.add("dropping"); } });
  drop.addEventListener("dragleave", (e) => { if (!drop.contains(e.relatedTarget)) drop.classList.remove("dropping"); });
  drop.addEventListener("drop", (e) => {
    drop.classList.remove("dropping");
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    offerFiles(e.dataTransfer.files);
  });
  $("send-form").onsubmit = (e) => {
    e.preventDefault();
    const files = toSend;
    const caption = $("send-caption").value;
    $("send-files").close();
    sendFiles(files, caption).catch((error) => status(`No se pudo enviar: ${error}`));
  };

  $("schedule-button").onclick = openSchedule;
  $("scheduled-bar").onclick = openSchedule;
  $("schedule-form").onsubmit = (e) => {
    e.preventDefault();
    const at = new Date($("schedule-when").value).getTime();
    const text = $("schedule-text").value.trim();
    if (!text || !(at > Date.now())) return ($("schedule-note").textContent = "Escribe un mensaje y una hora futura");
    scheduled.push({ roomId: sendTarget, text, at });
    if ($("text").value.trim() === text) { $("text").value = ""; autosize(); }
    saveScheduled();
    $("schedule-note").textContent = "";
    $("schedule").close();
    status(`Programado para ${new Date(at).toLocaleString()}`);
  };
  setInterval(() => sendDue().catch(status), 15000);

  $("incoming-accept").onclick = () => answerVerification(true);
  $("incoming-reject").onclick = () => answerVerification(false);
  $("incoming").addEventListener("cancel", (e) => { e.preventDefault(); answerVerification(false); });
  for (const id of ["send-files", "schedule"]) closeOnBackdrop($(id));
}
