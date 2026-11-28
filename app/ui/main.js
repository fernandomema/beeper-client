const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const $ = (id) => document.getElementById(id);

const COLORS = {
  signal: "#3a76f0", gmessages: "#1a73e8", twitter: "#111111", bluesky: "#1185fe",
  whatsapp: "#25a35a", telegram: "#2496d4", discord: "#5865f2", slack: "#7a3b7d",
  instagram: "#d6337c", tiktok: "#111111", linkedin: "#0a66c2", googlechat: "#00897b",
  facebook: "#0866ff", ai: "#8a63d2", matrix: "#555566",
};

let rooms = [];
let selected = null;
let sendTarget = null; // sala a la que se envía (varias en un chat unificado)
let targetChosen = false;
let mergedGroups = [];
let network = "all";
let unreadOnly = false;
let archivedOnly = false;
let requestsOnly = false;
let server = "dm"; // dentro de Discord o Slack: "dm" o el id del servidor
const collapsed = new Set(); // categorías plegadas
let messages = [];
let pending = []; // mensajes enviados que aún no ha devuelto el servidor
// Borradores por chat, guardados para que sigan ahí tras cerrar la app.
const drafts = new Map((() => { try { return JSON.parse(localStorage.getItem("drafts") ?? "[]"); } catch { return []; } })());

function saveDrafts() {
  try { localStorage.setItem("drafts", JSON.stringify([...drafts])); } catch {}
}

function keepDraft() {
  // Mientras se edita un mensaje, la caja no es un borrador.
  if (!selected || editing) return;
  const text = $("text").value;
  const had = drafts.has(selected);
  text.trim() ? drafts.set(selected, text) : drafts.delete(selected);
  saveDrafts();
  if (had !== drafts.has(selected)) renderRooms();
}

const status = (text) => { $("status").textContent = text; $("status").title = text; };

// Todo el contenido remoto se inserta con textContent, nunca como HTML.
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function hue(text) {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.codePointAt(0)) % 360;
  return hash;
}

const LOGOS = { whatsapp: "whatsapp", telegram: "telegram", discord: "discord", slack: "slack",
  instagram: "instagram", tiktok: "tiktok", linkedin: "linkedin", googlechat: "googlechat",
  facebook: "messenger", matrix: "matrix", signal: "signal", gmessages: "googlemessages", twitter: "x" };
const SYMBOLS = { all: "✱", ai: "✦", other: "⋯" };

const initial = (name) => [...name.replace(/^[^\p{L}\p{N}]+/u, "")][0]?.toUpperCase() ?? "#";

// --- Imágenes: se piden solo al hacerse visibles, con pocas descargas a la vez ---
const images = new Map(); // clave -> Promise<data URL | null>
const queue = [];
let active = 0;

function pump() {
  while (active < 6 && queue.length) {
    active++;
    const { command, args, resolve, key } = queue.shift();
    invoke(command, args)
      .then(resolve, () => { images.delete(key); resolve(null); }) // se reintentará
      .finally(() => { active--; pump(); });
  }
}

function fetchImage(key, command, args) {
  if (!images.has(key)) {
    images.set(key, new Promise((resolve) => { queue.push({ command, args, resolve, key }); pump(); }));
  }
  return images.get(key);
}

const loaded = new Map(); // clave -> data URL ya disponible, para no parpadear
const waiting = new WeakMap();

function paint(node, url) {
  const img = el("img");
  img.alt = "";
  img.src = url;
  node.replaceChildren(img);
  node.classList.add("has-image");
}

const observer = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    observer.unobserve(target);
    const { key, command, args } = waiting.get(target);
    fetchImage(key, command, args).then((url) => {
      if (url) { loaded.set(key, url); paint(target, url); }
    });
  }
});

function withImage(node, key, command, args) {
  if (loaded.has(key)) paint(node, loaded.get(key));
  else { waiting.set(node, { key, command, args }); observer.observe(node); }
  return node;
}

// La inicial solo queda cuando el chat no tiene ninguna imagen.
function avatar(room) {
  const node = el("span", "avatar", initial(room.name));
  node.style.setProperty("--hue", hue(room.name));
  node.title = room.network.name;
  return withImage(node, room.id, "room_avatar", { roomId: room.id });
}

function networkIcon(id) {
  const icon = el("span", "icon", LOGOS[id] ? "" : SYMBOLS[id] ?? "⋯");
  icon.style.setProperty("--net", id === "all" ? "var(--accent)" : COLORS[id] ?? "#77778a");
  if (LOGOS[id]) {
    const logo = el("span", "logo");
    logo.style.setProperty("--logo", `url("net/${LOGOS[id]}.svg")`);
    icon.append(logo);
  }
  return icon;
}

function badge(count) {
  return el("span", "badge", count > 99 ? "99+" : count);
}

function shortTime(timestamp) {
  if (!timestamp) return "";
  const date = new Date(timestamp);
  const days = (new Date().setHours(0, 0, 0, 0) - new Date(timestamp).setHours(0, 0, 0, 0)) / 864e5;
  if (days <= 0) return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (days < 7) return date.toLocaleDateString([], { weekday: "short" });
  return date.toLocaleDateString([], { day: "2-digit", month: "2-digit", year: "2-digit" });
}

// --- Chats unificados ---
// La sala principal da nombre y avatar: la primera del grupo guardado.
function primaryOf(roomId) {
  const group = mergedGroups.find((g) => g.includes(roomId));
  return group?.map((id) => rooms.find((r) => r.id === id)).find(Boolean) ?? rooms.find((r) => r.id === roomId);
}

async function setPrimary(roomId) {
  try {
    mergedGroups = await invoke("set_primary_chat", { roomId });
    render();
    const main = primaryOf(roomId);
    if (main && chatMembers(main.id).some((r) => r.id === selected)) await openRoom(main);
  } catch (error) { status(`No se pudo: ${error}`); }
}

// Las salas de un chat unificado, de la actividad más reciente a la más antigua.
function chatMembers(roomId) {
  const group = mergedGroups.find((g) => g.includes(roomId)) ?? [roomId];
  return group.map((id) => rooms.find((r) => r.id === id)).filter(Boolean)
    .sort((a, b) => b.last_activity - a.last_activity);
}

// En "Todos" cada grupo es una fila; dentro de una red se ve cada sala por separado.
function mergeRows(list) {
  if (network !== "all") return list;
  const seen = new Set();
  return list.flatMap((room) => {
    const members = chatMembers(room.id);
    if (members.length < 2) return [room];
    const key = members.map((r) => r.id).sort().join();
    if (seen.has(key)) return [];
    seen.add(key);
    return [{
      ...primaryOf(room.id),
      // La hora y la vista previa son las de la red con el último mensaje.
      last_activity: members[0].last_activity,
      latest: members[0].id,
      unread: members.reduce((sum, r) => sum + r.unread, 0),
      pinned: members.find((r) => r.pinned != null)?.pinned ?? null,
      mergedNetworks: [...new Set(members.map((r) => r.network.id))],
    }];
  });
}

function isSelected(room) {
  return chatMembers(room.id).some((r) => r.id === selected) || room.id === selected;
}

async function setMerge(roomId, others = []) {
  try {
    mergedGroups = await invoke("merge_chats", { roomId, others });
    render();
    const current = rooms.find((r) => r.id === selected);
    if (current) await openRoom(current);
  } catch (error) { status(`No se pudo: ${error}`); }
}

// --- Vista previa del último mensaje ---
const previews = new Map(); // sala -> { at, text }
const previewQueue = [];
const previewWaiting = new WeakMap();
let previewing = 0;
const KINDS = { poll: "📊 Encuesta", location: "📍 Ubicación", image: "📷 Foto", video: "🎬 Vídeo", audio: "🎤 Audio", file: "📄 Documento", sticker: "💟 Sticker" };

function previewText(room, message) {
  if (!message) return room.network.name;
  if (message.kind === "notice") return noticeText(message.body);
  const who = message.own ? "Tú: " : room.group ? `${message.sender.split(" ")[0]}: ` : "";
  const what = KINDS[message.kind]
    ? `${KINDS[message.kind]}${message.body && message.kind !== "location" ? ` · ${message.body}` : ""}`
    : message.body.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  return who + what.replace(/\s+/g, " ").slice(0, 120);
}

function pumpPreviews() {
  while (previewing < 3 && previewQueue.length) {
    const { room, node } = previewQueue.shift();
    if (!node.isConnected) continue;
    previewing++;
    invoke("messages", { roomId: room.id }).then((list) => {
      const text = previewText(room, list.at(-1));
      previews.set(room.id, { at: room.last_activity, text });
      node.textContent = text;
    }, () => {}).finally(() => { previewing--; pumpPreviews(); });
  }
}

const previewObserver = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    previewObserver.unobserve(target);
    previewQueue.push({ room: previewWaiting.get(target), node: target });
  }
  pumpPreviews();
});

function previewNode(row) {
  const room = rooms.find((r) => r.id === (row.latest ?? row.id)) ?? row;
  const cached = previews.get(room.id);
  const node = el("span", "preview", cached?.text ?? room.preview ?? "…");
  if (cached?.at !== room.last_activity) {
    previewWaiting.set(node, room);
    previewObserver.observe(node);
  }
  return node;
}

// --- Redes y lista de chats ---
// "Todos" reúne conversaciones; los canales viven dentro de su red.
const inNetwork = (room, id) => {
  if (id === "all") return room.kind !== "channel";
  if (id.startsWith("space:")) return !!spaceOf(id)?.rooms.includes(room.id);
  return room.network.id === id;
};
const hasChannels = () => network !== "all" && !network.startsWith("space:") && rooms.some((r) => inNetwork(r, network) && r.kind === "channel");

function renderNetworks() {
  const found = new Map([["all", { id: "all", name: "Todos" }]]);
  for (const room of rooms) found.set(room.network.id, room.network);
  if (!found.has(network) && !spaceOf(network)) network = "all";
  const entries = [...found.values()].map((n) => {
    const mine = rooms.filter((r) => inNetwork(r, n.id) && !r.archived && !r.request);
    // El contador cuenta chats pendientes, no mensajes.
    return { ...n, count: mine.length, unread: mine.filter((r) => r.unread && !r.muted).length };
  });
  const [all, ...others] = entries;
  others.sort((a, b) => b.count - a.count);

  $("networks").replaceChildren(...[all, ...others].map((n) => {
    const button = el("button", "network");
    button.type = "button";
    button.title = `${n.name}: ${n.count} chats`;
    button.setAttribute("aria-current", n.id === network);
    button.append(networkIcon(n.id), el("span", "label", n.name));
    if (n.unread) button.append(badge(n.unread));
    button.onclick = () => {
      network = n.id;
      server = "dm";
      render();
      $("rooms").scrollTop = 0;
    };
    const item = el("li");
    item.append(button);
    return item;
  }), ...folderButtons());
}

function renderServers() {
  const show = hasChannels();
  $("servers").hidden = !show;
  $("chat").classList.toggle("with-servers", show);
  if (!show) return;

  const servers = new Map();
  for (const room of rooms) {
    if (room.network.id !== network || room.kind !== "channel") continue;
    const entry = servers.get(room.server.id) ?? { ...room.server, unread: 0 };
    if (room.unread && !room.muted && !room.archived) entry.unread++;
    servers.set(entry.id, entry);
  }
  if (server !== "dm" && !servers.has(server)) server = "dm";
  const dmUnread = rooms.filter((r) => r.network.id === network && r.kind !== "channel" && r.unread && !r.muted && !r.archived).length;
  const entries = [
    { id: "dm", name: "Mensajes directos", unread: dmUnread },
    ...[...servers.values()].sort((a, b) => a.name.localeCompare(b.name)),
  ];

  $("servers").replaceChildren(...entries.map((s) => {
    const button = el("button", "server");
    button.type = "button";
    button.title = s.name;
    button.setAttribute("aria-label", s.name);
    button.setAttribute("aria-current", s.id === server);
    const picture = el("span", "picture", s.id === "dm" ? "✉" : initial(s.name));
    if (s.avatar) withImage(picture, s.avatar, "media", { uri: s.avatar });
    button.append(picture);
    if (s.unread) button.append(badge(s.unread));
    button.onclick = () => { server = s.id; render(); $("rooms").scrollTop = 0; };
    const item = el("li");
    item.append(button);
    return item;
  }));
}

const inServer = () => hasChannels() && server !== "dm";

function listTitle() {
  if (network === "all") return "Todos";
  if (spaceOf(network)) return spaceOf(network).name;
  const room = rooms.find((r) => inNetwork(r, network) && r.server?.id === server);
  if (inServer() && room) return room.server.name;
  return hasChannels() ? "Mensajes directos" : rooms.find((r) => r.network.id === network)?.network.name;
}

function visibleRooms() {
  const query = $("filter").value.trim().toLowerCase();
  const list = rooms.filter((r) => {
    if (unreadOnly && !r.unread && r.id !== selected) return false;
    if (query && !r.name.toLowerCase().includes(query)) return false;
    // Los archivados solo salen con su filtro o al buscar.
    if (!query && r.archived !== archivedOnly) return false;
    // Las solicitudes tienen su propia bandeja.
    if (!query && r.request !== requestsOnly) return false;
    if (requestsOnly) return true;
    // Al buscar en "Todos" también aparecen los canales.
    if (network === "all") return query ? true : r.kind !== "channel";
    if (network.startsWith("space:")) return inNetwork(r, network);
    if (r.network.id !== network) return false;
    if (!hasChannels()) return true;
    return server === "dm" ? r.kind !== "channel" : r.kind === "channel" && r.server.id === server;
  });
  // Primero los fijados, en su orden; el resto ya viene por actividad.
  return mergeRows(list).sort((a, b) => (a.pinned ?? Infinity) - (b.pinned ?? Infinity) || b.last_activity - a.last_activity);
}

function roomButton(room) {
  const channel = room.kind === "channel";
  const button = el("button", channel ? "room channel" : "room");
  button.type = "button";
  button.dataset.id = room.id;
  button.classList.toggle("unread", !!room.unread);
  button.setAttribute("aria-current", isSelected(room));
  const unread = room.unread ? badge(room.unread) : el("span");
  if (channel) {
    button.append(el("span", "hash", "#"), el("span", "name", room.name), unread);
    if (!inServer()) button.title = room.server.name;
  } else {
    button.append(
      avatar(room),
      el("span", "name", room.mergedNetworks ? `⛓ ${room.name}` : room.name),
      el("span", "time", `${room.pinned != null ? "📌 " : ""}${room.muted ? "🔕 " : ""}${shortTime(room.last_activity)}`),
      drafts.has(room.id) && room.id !== selected ? el("span", "preview draft", `Borrador: ${drafts.get(room.id).replace(/\s+/g, " ").slice(0, 80)}`) : previewNode(room),
      unread,
    );
  }
  button.onclick = () => openRoom(room);
  button.oncontextmenu = (event) => openMenu(event, room);
  button.classList.toggle("muted", room.muted);
  button.classList.toggle("pinned", room.pinned != null);
  const item = el("li", channel ? "channel-item" : "");
  item.append(button);
  return item;
}

// Canales como en Discord: sin categoría primero y después por categoría.
function channelItems(list) {
  const categories = new Map();
  for (const room of [...list].sort((a, b) => a.name.localeCompare(b.name))) {
    const key = room.category ?? "";
    if (!categories.has(key)) categories.set(key, []);
    categories.get(key).push(room);
  }
  return [...categories.keys()].sort((a, b) => a.localeCompare(b)).flatMap((category) => {
    const members = categories.get(category);
    if (!category) return members.map(roomButton);
    const key = `${server}/${category}`;
    const closed = collapsed.has(key) && !$("filter").value;
    const toggle = el("button", "category", `${closed ? "▸" : "▾"} ${category}`);
    toggle.type = "button";
    toggle.dataset.id = key;
    toggle.setAttribute("aria-expanded", !closed);
    toggle.onclick = () => { collapsed.has(key) ? collapsed.delete(key) : collapsed.add(key); renderRooms(); };
    const header = el("li");
    header.append(toggle);
    // Plegada, siguen visibles los canales pendientes y el abierto.
    const shown = closed ? members.filter((r) => r.unread || r.id === selected) : members;
    return [header, ...shown.map(roomButton)];
  });
}

function renderRooms() {
  // Las filas se reconstruyen: se dejan de observar las anteriores.
  previewObserver.disconnect();
  const list = visibleRooms();
  const focused = document.activeElement?.closest("#rooms button")?.dataset.id;
  $("list-title").textContent = listTitle();
  $("rooms").replaceChildren(...(requestsOnly ? inviteRows() : []), ...(inServer() ? channelItems(list) : list.map(roomButton)));
  if (focused) $("rooms").querySelector(`[data-id="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  $("empty").hidden = list.length > 0 || (requestsOnly && invites.length > 0);
  $("empty").textContent = rooms.length ? "No hay chats con este filtro" : "Cargando chats…";
}

function render() {
  renderNetworks();
  renderServers();
  renderRooms();
}

// --- Conversación ---
function placeholder(text) {
  $("messages").replaceChildren(el("p", "placeholder", text));
}

const PAGE = 80;
let historyLimit = PAGE;
let loadingOlder = false;

async function loadOlder() {
  if (loadingOlder || !selected || !messages.length || historyLimit >= 800) return;
  loadingOlder = true;
  const box = $("messages");
  const fromBottom = box.scrollHeight - box.scrollTop;
  const chat = selected;
  historyLimit += PAGE * 2;
  status("Cargando mensajes antiguos…");
  try {
    await loadMessages();
    if (chat === selected) box.scrollTop = box.scrollHeight - fromBottom;
    status("Sincronizado");
  } finally { loadingOlder = false; }
}

async function loadMessages(forceBottom = false) {
  const roomId = selected;
  if (!roomId) return;
  const members = chatMembers(roomId);
  const merged = members.length > 1;
  const ids = merged ? members.map((r) => r.id) : [roomId];
  const parts = await Promise.all(ids.map(async (id) => {
    const list = await invoke("messages", { roomId: id, limit: historyLimit });
    if (!merged) return list;
    const name = rooms.find((r) => r.id === id)?.network.name;
    return list.map((m) => ({ ...m, via: id, networkName: name }));
  }));
  if (roomId !== selected) return; // se cambió de chat mientras cargaba
  messages = parts.flat().sort((a, b) => a.timestamp - b.timestamp);
  // Por defecto se responde por donde escribieron la última vez.
  const incoming = messages.findLast((m) => !m.own)?.via;
  if (merged && !targetChosen && incoming) setTarget(incoming, false);
  learnEmojis(messages);
  renderMessages(forceBottom);
  scheduleRetry(roomId);
  renderSelection();
  renderThread();
  markOpenChat();
}

function setTarget(roomId, chosen = true) {
  targetChosen ||= chosen;
  const changed = roomId !== sendTarget;
  sendTarget = roomId;
  renderTarget();
  if (changed) loadFeatures(roomId).catch(status);
}

// Selector de red junto al clip, solo en chats unificados.
function renderTarget() {
  const members = chatMembers(selected);
  $("target").hidden = members.length < 2;
  if ($("target").hidden) return;
  const current = members.find((r) => r.id === sendTarget) ?? members[0];
  const label = `Enviar por ${current.network.name} · ${current.name}`;
  $("target").title = label;
  $("target").setAttribute("aria-label", label);
  $("target").replaceChildren(networkIcon(current.network.id));
}

function openTargetMenu() {
  const menu = $("menu");
  menu.replaceChildren(...chatMembers(selected).map((room) => {
    const button = el("button");
    button.type = "button";
    button.setAttribute("aria-current", room.id === sendTarget);
    button.append(networkIcon(room.network.id), `${room.network.name} · ${room.name}`);
    button.onclick = () => { closeMenu(); setTarget(room.id); $("text").focus(); };
    return button;
  }));
  const box = $("target").getBoundingClientRect();
  placeMenu(box.left, box.top - 8 - 44 * menu.children.length);
}

let retry = { roomId: null, count: 0, timer: null };
function scheduleRetry(roomId) {
  if (retry.roomId !== roomId) {
    clearTimeout(retry.timer);
    retry = { roomId, count: 0, timer: null };
  }
  const delays = [1500, 4000, 10000];
  if (retry.timer || retry.count >= delays.length) return;
  if (!messages.some((m) => m.kind === "undecryptable")) return;
  retry.timer = setTimeout(() => {
    retry.timer = null;
    if (selected === roomId) loadMessages().catch(status);
  }, delays[retry.count++]);
}

function autosize() {
  $("text").style.height = "auto";
  $("text").style.height = `${$("text").scrollHeight + 2}px`;
}

async function openRoom(room) {
  // En un chat unificado la cabecera es siempre la de la sala principal.
  room = primaryOf(room.id) ?? room;
  keepDraft();
  stopTypingNotice();
  selected = room.id;
  sendTarget = room.id;
  targetChosen = false;
  historyLimit = PAGE;
  messages = [];
  $("title").textContent = room.name;
  const channel = room.kind === "channel";
  $("title").textContent = channel ? `# ${room.name}` : room.name;
  $("subtitle").textContent = channel
    ? [room.server.name, room.category].filter(Boolean).join(" · ")
    : chatMembers(room.id).length > 1
      ? chatMembers(room.id).map((r) => r.network.name).join(" + ")
      : room.network.name;
  $("title-avatar").replaceChildren(...(channel ? [] : [avatar(room)]));
  $("composer").hidden = false;
  $("profile-button").disabled = false;
  stopRecording(false);
  replyTo = null;
  renderReply();
  renderTarget();
  renderTyping();
  renderRequestBar();
  closeSearch();
  renderScheduledBar();
  stopEdit(false);
  endSelection();
  mentioned = [];
  pinned = [];
  renderPinned();
  loadPinned().catch(status);
  loadFeatures(room.id).catch(status);
  $("text").value = drafts.get(room.id) ?? "";
  autosize();
  $("text").focus();
  placeholder("Cargando mensajes…");
  renderRooms();
  try {
    await loadMessages(true);
  } catch (error) {
    if (selected === room.id) placeholder(`No se pudo cargar: ${error}`);
  }
}

// Las actualizaciones se agrupan: nunca hay dos recargas de la lista a la vez.
let refreshing = false;
let again = false;
async function refresh() {
  if (refreshing) { again = true; return; }
  refreshing = true;
  try {
    do {
      again = false;
      [rooms, mergedGroups] = await Promise.all([invoke("rooms"), invoke("merged_chats")]);
      await loadInvites().catch(status);
      await loadSpaces().catch(status);
      render();
      renderRequestBar();
    } while (again);
  } finally {
    refreshing = false;
  }
}

function showChat(user) {
  $("login").hidden = true;
  $("chat").hidden = false;
  $("account").textContent = user;
  status("Sincronizando…");
  placeholder("Elige un chat para empezar");
  renderRooms();
  refresh().catch(status);
  checkVerified().catch(status);
  loadPlugins().catch(status);
}

$("login").onsubmit = async (e) => {
  e.preventDefault();
  $("login-error").textContent = "Conectando…";
  try {
    showChat(await invoke("login", {
      server: $("server").value,
      username: $("username").value,
      password: $("password").value,
    }));
    $("password").value = "";
  } catch (error) { $("login-error").textContent = error; }
};

$("settings-button").onclick = () => openSettings().catch(status);
$("title-avatar").parentElement.oncontextmenu = (event) => {
  const room = rooms.find((r) => r.id === selected);
  if (room) openMenu(event, room);
};

$("recovery").onsubmit = async (e) => {
  e.preventDefault();
  $("recovery-status").textContent = "Recuperando claves…";
  try {
    await invoke("recover", { key: $("key").value });
    $("key").value = "";
    $("recovery-status").textContent = "Claves recuperadas";
    await checkVerified();
    await loadMessages();
  } catch (error) { $("recovery-status").textContent = error; }
};

// --- Verificación por emojis ---
let polling = null;

async function checkVerified() {
  const verified = await invoke("is_verified");
  $("verify").hidden = verified;
  $("recovery").hidden = verified;
  $("verified").hidden = !verified;
}

function stopPolling() {
  clearTimeout(polling);
  polling = null;
}

function showVerification({ state, emojis = [], reason }) {
  const texts = {
    idle: "",
    waiting: "Acepta la solicitud en tu otro Beeper…",
    compare: "¿Ves estos mismos emojis, en el mismo orden, en el otro dispositivo?",
    confirmed: "Esperando a que confirmes en el otro dispositivo…",
    done: "Dispositivo verificado. Las claves antiguas pueden tardar un poco en llegar.",
    cancelled: `Verificación cancelada: ${reason}`,
  };
  $("verification-text").textContent = texts[state];
  $("emojis").replaceChildren(...emojis.map((e) => {
    const item = document.createElement("li");
    const symbol = document.createElement("span");
    symbol.textContent = e.symbol;
    item.append(symbol, e.description);
    return item;
  }));
  $("match").hidden = $("mismatch").hidden = state !== "compare";
  $("close").textContent = state === "done" || state === "cancelled" ? "Cerrar" : "Cancelar";
}

async function poll() {
  try {
    const result = await invoke("verify_status");
    if (!$("verification").open) return;
    showVerification(result);
    if (result.state === "done") {
      await checkVerified();
      return loadMessages();
    }
    if (result.state === "cancelled") return;
  } catch (error) {
    $("verification-text").textContent = error;
  }
  polling = setTimeout(poll, 1000);
}

$("verify").onclick = async () => {
  stopPolling();
  showVerification({ state: "waiting" });
  $("verification").showModal();
  try {
    await invoke("verify_start");
    if ($("verification").open) poll();
  } catch (error) {
    $("verification-text").textContent = error;
  }
};

$("match").onclick = () => {
  $("match").hidden = $("mismatch").hidden = true;
  invoke("verify_confirm").catch(status);
};
$("mismatch").onclick = () => {
  invoke("verify_cancel", { mismatch: true }).catch(status);
  $("verification").close();
};
$("close").onclick = () => $("verification").close();
// También cubre el cierre con Escape.
$("verification").onclose = () => {
  stopPolling();
  invoke("verify_cancel", { mismatch: false }).catch(status);
};

async function send() {
  if (await submitEdit()) return;
  const text = $("text").value;
  const chat = selected;
  const roomId = sendTarget;
  if (!roomId || !text.trim()) return;
  $("text").value = "";
  const reply = replyTo?.chat === chat ? replyTo : null;
  stopTypingNotice();
  setReply(null);
  drafts.delete(chat);
  saveDrafts();
  autosize();
  const echo = { id: `pending-${Date.now()}`, roomId, kind: "text", body: text, own: true, sender: "yo", timestamp: Date.now() };
  pending.push(echo);
  renderMessages(true);
  try {
    if (reply) await invoke("send_reply", { roomId, text, eventId: reply.id, sender: reply.senderId });
    else await invoke("send_text", { roomId, text, emojis: usedEmojis(text), mentions: usedMentions(text) });
    mentioned = [];
    await loadMessages();
  } catch (error) {
    status(`No se pudo enviar: ${error}`);
    drafts.set(chat, text);
    saveDrafts();
    if (selected === chat && reply) { replyTo = reply; renderReply(); }
    if (selected === chat && !$("text").value) { $("text").value = text; autosize(); }
  } finally {
    pending = pending.filter((p) => p !== echo);
    if (selected === chat) renderMessages();
  }
}

$("composer").onsubmit = (e) => { e.preventDefault(); send(); };
$("text").oninput = () => { keepDraft(); autosize(); suggestEmoji(); suggestMention().catch(status); noticeTyping(); };
$("text").onkeydown = (e) => {
  if (suggestions.length && (e.key === "Tab" || e.key === "Enter")) { e.preventDefault(); return acceptSuggestion(); }
  if (mentionChoices.length && (e.key === "Tab" || e.key === "Enter")) { e.preventDefault(); return acceptMention(); }
  if (mentionChoices.length && e.key === "Escape") { mentionChoices = []; $("mentions").hidden = true; return; }
  if (editing && e.key === "Escape") return stopEdit();
  // Flecha arriba con la caja vacía edita el último mensaje propio.
  if (e.key === "ArrowUp" && !$("text").value && editLast()) { e.preventDefault(); return; }
  if (replyTo && e.key === "Escape") return setReply(null);
  if (suggestions.length && e.key === "Escape") { suggestions = []; $("suggestions").hidden = true; return; }
  // Enter envía; Mayús+Enter hace salto de línea.
  const submit = look.enterSends ? !e.shiftKey : e.ctrlKey;
  if (e.key === "Enter" && submit && !e.isComposing) { e.preventDefault(); send(); }
};
$("filter").oninput = renderRooms;
$("target").onclick = openTargetMenu;
$("filter").onkeydown = (e) => {
  if (e.key === "Enter") { const [first] = visibleRooms(); if (first) openRoom(first); }
  if (e.key === "Escape") { $("filter").value = ""; renderRooms(); }
};
$("archived-only").onclick = () => {
  archivedOnly = !archivedOnly;
  $("archived-only").setAttribute("aria-pressed", archivedOnly);
  renderRooms();
};
$("unread-only").onclick = () => {
  unreadOnly = !unreadOnly;
  $("unread-only").setAttribute("aria-pressed", unreadOnly);
  renderRooms();
};

setupComposerExtras();
setupEmoji();
setupPanels();
setupManage();
setupCompose();
setupSettings();
setupChats();
setupDesktop().catch(status);
setupExtras();
setupStudio();
setupMarket();
setupSpaces();
setupUpdates().catch(status);
$("messages").addEventListener("scroll", () => {
  if (experiments.history && $("messages").scrollTop < 80) loadOlder().catch(status);
});

const typing = new Map(); // sala -> { names, timer }

function typingText(roomId) {
  const names = typing.get(roomId)?.names ?? [];
  if (!names.length) return "";
  if (!rooms.find((r) => r.id === roomId)?.group) return "escribiendo…";
  return names.length === 1 ? `${names[0].split(" ")[0]} está escribiendo…` : `${names.length} personas escribiendo…`;
}

function renderTyping() {
  const text = selected && chatMembers(selected).map((r) => typingText(r.id)).find(Boolean);
  $("typing").textContent = text || "";
  $("typing").hidden = !text;
  for (const button of $("rooms").querySelectorAll("button.room")) {
    const line = typingText(button.dataset.id);
    button.classList.toggle("is-typing", !!line);
    const preview = button.querySelector(".preview");
    if (preview) preview.dataset.typing = line;
  }
}

function handleTyping(updates) {
  for (const { room_id, names } of updates) {
    clearTimeout(typing.get(room_id)?.timer);
    if (!names.length) { typing.delete(room_id); continue; }
    // Si no llega el "ha parado", se borra solo.
    typing.set(room_id, { names, timer: setTimeout(() => { typing.delete(room_id); renderTyping(); }, 30000) });
  }
  if (updates.length) renderTyping();
}

let typingSent = { room: null, at: 0, timer: null };
function stopTypingNotice() {
  clearTimeout(typingSent.timer);
  if (typingSent.room) invoke("set_typing", { roomId: typingSent.room, typing: false }).catch(() => {});
  typingSent = { room: null, at: 0, timer: null };
}
function noticeTyping() {
  if (!experiments.sendTyping || !sendTarget || !$("text").value) return stopTypingNotice();
  clearTimeout(typingSent.timer);
  typingSent.timer = setTimeout(stopTypingNotice, 5000);
  if (typingSent.room === sendTarget && Date.now() - typingSent.at < 4000) return;
  typingSent.room = sendTarget;
  typingSent.at = Date.now();
  invoke("set_typing", { roomId: sendTarget, typing: true }).catch(() => {});
}

(async () => {
  await listen("sync", ({ payload: { error, changed, incoming, typing: writing } }) => {
    if (error) return status(`Error de sync: ${error}`);
    status("Sincronizado");
    refresh().then(() => { handleIncoming(incoming); handleTyping(writing); renderTyping(); }, status);
    checkIncomingVerification().catch(status);
    // Solo se recarga el chat abierto si trae novedades o quedan mensajes sin descifrar.
    if (chatMembers(selected).some((r) => changed.includes(r.id)) || messages.some((m) => m.kind === "undecryptable")) {
      loadMessages().catch(status);
    }
  });
  const user = await invoke("resume");
  if (user) showChat(user);
  else $("login").hidden = false;
})().catch((error) => {
  $("login").hidden = false;
  $("login-error").textContent = error;
});
