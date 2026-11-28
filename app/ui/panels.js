// Ficha del chat, menú contextual, ajustes, conexión de redes y plugins.
// Comparte ámbito con main.js y messages.js.

// --- Temas ---
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem("theme", theme); } catch {}
}

function savedTheme() {
  try { return localStorage.getItem("theme") ?? "system"; } catch { return "system"; }
}

// --- Plugins ---
let plugins = [];
let pluginDir = "";
const results = new Map(); // id de evento -> texto que mostrar bajo el mensaje

async function loadPlugins() {
  [pluginDir, plugins] = await invoke("plugins");
}

// El resultado se muestra bajo el mensaje; las acciones están en el menú.
function messageActions(node, message) {
  if (!results.has(message.id)) return;
  node.append(pluginResult(message.id));
}

function pluginResult(id) {
  const box = el("div", "plugin-result");
  box.dataset.result = id;
  const close = el("button", "result-close", "✕");
  close.type = "button";
  close.setAttribute("aria-label", "Quitar resultado");
  close.onclick = () => { results.delete(id); box.remove(); };
  box.append(close, el("span", "", results.get(id)));
  return box;
}

function showResult(id, text) {
  results.set(id, text);
  const node = rendered.get(id)?.node.querySelector(".msg");
  if (!node) return;
  node.querySelector(".plugin-result")?.remove();
  node.append(pluginResult(id));
}

async function runPlugin(plugin, message) {
  showResult(message.id, `${plugin.name}…`);
  try {
    const text = await invoke("run_plugin", { id: plugin.id, eventId: message.media ? message.id : null, text: message.body });
    showResult(message.id, text || "(sin resultado)");
  } catch (error) { showResult(message.id, String(error)); }
}

function pluginItems(message) {
  return plugins
    .filter((p) => p.applies_to.includes(message.kind) && (message.kind !== "text" || message.body))
    // Algunos solo sirven para ciertos documentos.
    .filter((p) => !p.extensions?.length || message.kind !== "file" || p.extensions.includes(message.media?.filename.split(".").pop().toLowerCase()))
    .map((plugin) => ["🧩", plugin.name, () => runPlugin(plugin, message)]);
}

// --- Acciones sobre un chat y menú de clic derecho ---
function chatActions(room) {
  return [
    room.pinned == null ? ["pin", "📌", "Fijar"] : ["unpin", "📌", "Desfijar"],
    room.muted ? ["unmute", "🔔", "Activar sonido"] : ["mute", "🔕", "Silenciar"],
    room.unread ? ["read", "✓", "Marcar leído"] : ["unread", "●", "Marcar no leído"],
  ];
}

async function runAction(room, action) {
  try {
    await invoke("room_action", { roomId: room.id, action });
    // Se refleja al momento; el siguiente sync trae el estado definitivo.
    if (action === "pin") room.pinned = rooms.filter((r) => r.pinned != null).length;
    if (action === "unpin") room.pinned = null;
    if (action === "mute") room.muted = true;
    if (action === "unmute") room.muted = false;
    if (action === "read") room.unread = 0;
    if (action === "unread") room.unread = 1;
    render();
  } catch (error) { status(`No se pudo: ${error}`); }
}

function closeMenu() { $("menu").hidden = true; }

function openMenu(event, room) {
  event.preventDefault();
  const items = [
    ...chatActions(room).map(([action, icon, label]) => [icon, label, () => runAction(room, action)]),
    ["ℹ", "Ver ficha", async () => { await openRoom(room); await openProfile(); }],
    ["⛓", "Juntar con otro chat…", () => openMerge(room)],
    ...(chatMembers(room.id).length > 1 ? [["✂", `Separar ${room.network.name}`, () => setMerge(room.id)]] : []),
    ...(chatMembers(room.id).length > 1 && primaryOf(room.id).id !== room.id ? [["★", "Usar como principal", () => setPrimary(room.id)]] : []),
    ["📁", "Carpetas…", () => openFolders(room)],
    ["⧉", "Copiar nombre", () => navigator.clipboard.writeText(room.name).catch(status)],
    ...chatExtras(room),
  ];
  const menu = $("menu");
  menu.replaceChildren(...items.map(([icon, label, run]) => {
    const button = el("button");
    button.type = "button";
    button.setAttribute("role", "menuitem");
    button.append(el("span", "", icon), label);
    button.onclick = () => { closeMenu(); run(); };
    return button;
  }));
  // Con teclado no hay posición del puntero: se ancla al elemento.
  const box = event.currentTarget.getBoundingClientRect();
  placeMenu(event.clientX || box.left + 40, event.clientY || box.bottom);
}

function placeMenu(x, y) {
  const menu = $("menu");
  menu.hidden = false;
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8))}px`;
  menu.querySelector("button").focus();
}

// --- Juntar chats ---
// Parecido entre nombres: palabras en común, sin acentos, emojis ni números.
const nameWords = (name) => strip(name).split(/[^\p{L}]+/u).filter((w) => w.length > 2);

function similarity(a, b) {
  const left = nameWords(a), right = nameWords(b);
  if (!left.length || !right.length) return strip(a) === strip(b) ? 1 : 0;
  const shared = left.filter((w) => right.some((o) => o === w || (w.length > 3 && o.startsWith(w)) || (o.length > 3 && w.startsWith(o))));
  // Pesa más coincidir en el nombre de pila (la primera palabra).
  return shared.length / Math.max(left.length, right.length) + (left[0] === right[0] ? 0.5 : 0);
}

function openMerge(room) {
  const taken = new Set(chatMembers(room.id).map((r) => r.id));
  const chosen = new Set();
  const updateButton = () => {
    $("merge-apply").disabled = !chosen.size;
    $("merge-apply").textContent = chosen.size ? `Juntar ${chosen.size + taken.size} chats` : "Marca los chats a juntar";
  };
  const row = (other) => {
    const check = el("input");
    check.type = "checkbox";
    check.checked = chosen.has(other.id);
    check.onchange = () => { check.checked ? chosen.add(other.id) : chosen.delete(other.id); updateButton(); };
    const text = el("span", "merge-text");
    const where = el("small");
    where.append(networkIcon(other.network.id), other.network.name);
    text.append(el("span", "", other.name), where);
    // La etiqueta hace que toda la fila marque la casilla.
    const label = el("label", "merge-row");
    label.append(check, avatar(other), text);
    const item = el("li");
    item.append(label);
    return item;
  };
  const renderChoices = () => {
    const query = strip($("merge-filter").value.trim());
    const candidates = rooms
      .filter((r) => !taken.has(r.id) && r.kind !== "channel" && strip(r.name).includes(query))
      .map((r) => ({ room: r, score: similarity(room.name, r.name) + (r.group === room.group ? 0.01 : 0) }));
    candidates.sort((a, b) => b.score - a.score || b.room.last_activity - a.room.last_activity);
    const suggested = query ? [] : candidates.filter((c) => c.score >= 0.4).slice(0, 8);
    const rest = candidates.filter((c) => !suggested.includes(c))
      .sort((a, b) => b.room.last_activity - a.room.last_activity).slice(0, 40);
    const header = el("li", "list-label", "Sugeridos por nombre");
    if (suggested.length > 1) {
      header.append(smallButton("Marcar todos", "chip", () => {
        for (const c of suggested) chosen.add(c.room.id);
        updateButton();
        renderChoices();
      }));
    }
    $("merge-list").replaceChildren(
      ...(suggested.length ? [header, ...suggested.map((c) => row(c.room)), el("li", "list-label", "Todos")] : []),
      ...rest.map((c) => row(c.room)));
  };
  $("merge-title").textContent = `Juntar "${room.name}" con…`;
  $("merge-filter").value = "";
  $("merge-filter").oninput = renderChoices;
  $("merge-apply").onclick = () => { $("merge").close(); setMerge(room.id, [...chosen]); };
  updateButton();
  renderChoices();
  $("merge").showModal();
  $("merge-list").scrollTop = 0;
}

// --- Pestañas ---
function tabs(entries, current) {
  const bar = el("div", "tabs");
  bar.setAttribute("role", "tablist");
  const panels = entries.map(([id, label, panel]) => {
    const button = el("button", "", label);
    button.type = "button";
    button.setAttribute("role", "tab");
    button.dataset.tab = id;
    panel.setAttribute("role", "tabpanel");
    button.onclick = () => select(id);
    bar.append(button);
    return panel;
  });
  function select(id) {
    entries.forEach(([entry, , panel], i) => {
      panel.hidden = entry !== id;
      bar.children[i].setAttribute("aria-selected", entry === id);
    });
  }
  select(current);
  return [bar, ...panels];
}

// --- Ficha del chat ---
function lastSeen(presence) {
  if (!presence) return "Esta red no la comparte";
  if (presence.state === "online") return "En línea";
  const ago = presence.last_active_ms_ago;
  return ago == null ? "Sin datos" : new Date(Date.now() - ago).toLocaleString();
}

function memberRow(member) {
  const picture = el("span", "avatar", initial(member.name));
  picture.style.setProperty("--hue", hue(member.name));
  if (member.avatar) withImage(picture, member.avatar, "media", { uri: member.avatar });
  const text = el("span");
  text.append(el("strong", "", member.name), el("small", "", member.id));
  const row = el("li", "member");
  row.append(picture, text);
  return row;
}

function infoRow(label, value) {
  const row = el("div", "info-row");
  row.append(el("small", "", label), el("span", "", value));
  return row;
}

function fillGallery(items, media, files) {
  const visual = items.filter((m) => m.kind === "image" || m.kind === "video");
  items = items.filter((m) => m.kind !== "sticker");
  const other = items.filter((m) => !visual.includes(m));
  media.replaceChildren(...visual.slice(0, 60).map((m) => {
    if (m.kind === "image") return attachmentNode(m);
    const tile = el("div", "tile");
    tile.append(attachmentNode(m));
    return tile;
  }));
  files.replaceChildren(...other.slice(0, 60).map((m) => {
    const row = el("div", "file-row");
    row.append(el("small", "", `${m.sender} · ${new Date(m.timestamp).toLocaleDateString()}`), attachmentNode(m));
    return row;
  }));
  if (!visual.length) media.replaceChildren(el("p", "hint", "Sin fotos ni vídeos recientes"));
  if (!other.length) files.replaceChildren(el("p", "hint", "Sin archivos ni audios recientes"));
}

async function openProfile() {
  const room = primaryOf(selected);
  if (!room) return;
  const linked = chatMembers(room.id);
  const merged = linked.length > 1;

  const head = el("div", "profile-head");
  const name = el("h2", "", room.name);
  name.id = "profile-name";
  const chips = el("div", "chips");
  chips.append(...linked.map((r) => {
    const chip = el("span", "network-chip");
    chip.append(networkIcon(r.network.id), r.server?.name ?? r.network.name);
    return chip;
  }));
  head.append(...(room.kind === "channel" ? [] : [avatar(room)]), name, chips);

  const actions = el("div", "quick-actions");
  const renderActions = () => actions.replaceChildren(...chatActions(room).map(([action, icon, label]) => {
    const button = el("button");
    button.type = "button";
    button.append(el("span", "", icon), el("small", "", label));
    button.onclick = async () => { await runAction(room, action); renderActions(); };
    return button;
  }));
  renderActions();

  // Una tarjeta por red unida, con sus datos y la opción de separarla.
  const cards = linked.map((r) => {
    const card = el("div", "card");
    const title = el("div", "account-title");
    title.append(networkIcon(r.network.id), el("strong", "", merged ? `${r.network.name} · ${r.name}` : r.network.name));
    if (merged) {
      const main = primaryOf(r.id).id === r.id;
      const buttons = el("span", "card-buttons");
      buttons.append(main ? el("span", "badge-main", "★ Principal")
        : smallButton("Usar como principal", "", async () => { $("profile").close(); await setPrimary(r.id); openProfile().catch(status); }),
        smallButton("Separar", "", () => { $("profile").close(); setMerge(r.id); }));
      title.append(buttons);
    }
    const info = el("div", "", "Cargando…");
    card.append(title, info);
    return { room: r, card, info };
  });

  const media = el("div", "media-grid", "Buscando…");
  const files = el("div", "", "Buscando…");
  const members = el("ul");
  const networks = el("div", "network-cards");
  networks.append(...cards.map((c) => c.card));
  const [bar, ...panels] = tabs(
    [["media", "Multimedia", media], ["files", "Archivos", files],
      ["members", room.group ? "Miembros" : "Contacto", members],
      ["info", merged ? `Redes (${linked.length})` : "Info", networks],
      ...(room.group && room.kind !== "channel" ? [["room", "Sala", roomSettingsPanel(room)]] : [])],
    "media",
  );
  $("profile-body").replaceChildren(head, actions, chatNotifyCard(linked.map((r) => r.id)), bar, ...panels);
  $("profile").showModal();
  chatSettingsCard(room).then((card) => card && $("profile-body").querySelector(".notify-card")?.after(card)).catch(status);

  for (const { room: r, info } of cards) {
    invoke("profile", { roomId: r.id }).then((profile) => {
      const contact = !profile.group && profile.members[0];
      info.replaceChildren(
        ...(contact ? [infoRow("Nombre en la red", contact.name), infoRow("Identificador", contact.id)] : []),
        ...(profile.group ? [infoRow("Miembros", String(profile.members.length))] : [infoRow("Última conexión", lastSeen(profile.presence))]),
        ...(profile.presence?.status ? [infoRow("Estado", profile.presence.status)] : []),
        ...(profile.topic ? [infoRow("Descripción", profile.topic)] : []),
        infoRow("Cifrado", profile.encrypted ? "🔒 Cifrado en Matrix" : "Sin cifrar"));
      members.append(...(r.id === room.id ? memberTools(r) : []), ...profile.members.slice(0, 100).map((member) => {
        const row = memberRow(member);
        if (profile.group) row.append(kickButton(r, member));
        return row;
      }));
    }).catch((error) => { info.textContent = error; });
  }

  Promise.all(linked.map((r) => invoke("shared_media", { roomId: r.id })))
    .then((parts) => fillGallery(parts.flat().sort((a, b) => b.timestamp - a.timestamp), media, files))
    .catch((error) => { media.textContent = files.textContent = error; });
}

// --- Ajustes: cuentas ---
const STATES = {
  CONNECTED: "Conectada", BAD_CREDENTIALS: "Sesión caducada", CONNECTING: "Conectando",
  BACKFILLING: "Sincronizando historial", TRANSIENT_DISCONNECT: "Reconectando", LOGGED_OUT: "Desconectada",
};

function smallButton(label, className, run) {
  const button = el("button", className, label);
  button.type = "button";
  button.onclick = run;
  return button;
}

function accountCard(account) {
  const card = el("div", "card account-card");
  const title = el("div", "account-title");
  title.append(networkIcon(account.network), el("strong", "", account.name),
    smallButton("Añadir otra", "", () => openConnect(account)));
  card.append(title, ...account.logins.map((login) => {
    const row = el("div", "login-row");
    row.append(el("span", login.ok ? "dot ok" : "dot bad"), el("span", "", login.name),
      el("small", "", STATES[login.state] ?? login.state));
    if (!login.ok) row.append(smallButton("Reconectar", "primary", () => openConnect(account, login)));
    return row;
  }));
  return card;
}

async function renderAccounts() {
  const accounts = await invoke("accounts");
  const connected = accounts.filter((a) => a.logins.length);
  $("accounts").replaceChildren(...(connected.length ? connected.map(accountCard) : [el("p", "hint", "No hay datos de cuentas")]));
  $("new-networks").replaceChildren(...accounts.filter((a) => !a.logins.length).map((account) => {
    const button = smallButton("", "tile-button", () => openConnect(account));
    button.append(networkIcon(account.network), el("span", "", account.name));
    return button;
  }));
}

// --- Conexión de una red: conversación con el bot, presentada como asistente ---
let connect = null; // { account, login, roomId, since, timer, signature }

function stopConnect() {
  if (connect) clearTimeout(connect.timer);
  connect = null;
}

function openConnect(account, login) {
  stopConnect();
  connect = { account, login, roomId: null, since: 0, timer: null, signature: "" };
  $("connect-title").textContent = `${login ? "Reconectar" : "Conectar"} ${account.name}`;
  $("connect-log").replaceChildren(el("p", "hint",
    `Se hará a través del bot de ${account.name} en Beeper. Lo que escribas aquí (teléfono, códigos, contraseñas) se le envía a ese bot.`));
  $("connect-flows").replaceChildren();
  $("connect-start").hidden = false;
  $("connect-start").disabled = false;
  $("connect-reply").hidden = true;
  $("connect").showModal();
}

async function say(text) {
  await invoke("send_text", { roomId: connect.roomId, text });
}

async function startConnect(command) {
  const current = connect;
  $("connect-start").disabled = true;
  $("connect-log").append(el("p", "hint", "Contactando con el bot…"));
  try {
    current.roomId = await invoke("bridge_chat", { bridge: current.account.bridge });
    if (connect !== current) return;
    current.since = Date.now() - 5000;
    await say(command ?? (current.login ? `relogin ${current.login.id}` : "login"));
    $("connect-start").hidden = true;
    $("connect-reply").hidden = false;
    pollConnect(current, Date.now());
  } catch (error) {
    $("connect-log").append(el("p", "error", String(error)));
    $("connect-start").disabled = false;
  }
}

async function pollConnect(current, started) {
  if (connect !== current) return;
  try {
    const all = await invoke("messages", { roomId: current.roomId });
    if (connect !== current) return;
    const recent = all.filter((m) => m.timestamp >= current.since);
    const replies = recent.filter((m) => !m.own);
    const signature = JSON.stringify(replies.map((m) => [m.id, m.body, m.media?.filename, m.media?.size]));
    if (replies.length && signature !== current.signature) {
      current.signature = signature;
      showReplies(replies);
    } else if (!replies.length && Date.now() - started > 20000 && !current.warned) {
      current.warned = true;
      $("connect-log").append(el("p", "error", "El bot no responde. Puede que Beeper no ofrezca este puente a tu cuenta; prueba desde la app oficial."));
    }
  } catch (error) { status(error); }
  current.timer = setTimeout(() => pollConnect(current, started), 2000);
}

function showReplies(replies) {
  $("connect-log").replaceChildren(...replies.map((m) => {
    const node = el("div", "step");
    if (m.media) {
      blobs.delete(m.id); // un QR renovado reutiliza el mismo evento
      node.append(attachmentNode(m));
    }
    if (m.body) node.append(el("p", "", m.body.replaceAll("`", "")));
    return node;
  }));
  // Si el bot ofrece varias formas de entrar, se muestran como botones.
  const flows = [...replies.at(-1).body.matchAll(/^\s*[*-]\s*`([\w.-]+)`\s*[-:–]?\s*(.*)$/gm)];
  $("connect-flows").replaceChildren(...flows.map(([, id, description]) =>
    smallButton(description || id, "", () => {
      $("connect-flows").replaceChildren();
      say(`login ${id}`).catch(status);
    })));
  $("connect-log").scrollTop = $("connect-log").scrollHeight;
}

// --- Ajustes ---
let settingsTab = "general";

function showSettingsTab(id) {
  settingsTab = id;
  for (const button of $("settings-nav").querySelectorAll("button[data-tab]")) {
    button.setAttribute("aria-selected", button.dataset.tab === id);
  }
  for (const panel of $("settings").querySelectorAll("[data-panel]")) {
    panel.hidden = panel.dataset.panel !== id;
  }
}

async function openSettings(tab = settingsTab) {
  $("theme-options").querySelector(`input[value="${savedTheme()}"]`).checked = true;
  showSettingsTab(tab);
  $("settings").showModal();
  $("settings-nav").querySelector('[aria-selected="true"]')?.focus();
  await loadPlugins();
  $("plugin-dir").textContent = pluginDir;
  $("plugins").replaceChildren(...(plugins.length
    ? plugins.map((p) => {
      const card = el("div", "card");
      card.append(el("strong", "", p.name), el("p", "hint", p.description), el("p", "hint", appliesText(p)), readiness(p));
      return card;
    })
    : [el("p", "hint", "No hay plugins instalados. Búscalos en la Tienda.")]));
  renderNotifySettings();
  renderAppearance();
  renderMic();
  renderHotkeys();
  renderExperiments();
  // Se piden al abrir su pestaña: consultan disco y servidor.
  renderStorage().catch((e) => { $("storage-note").textContent = e; });
  renderSessions().catch((e) => { $("sessions-note").textContent = e; });
  renderExtensions();
  renderAbout().catch(status);
  await renderStickerManager();
  await renderAccounts();
  renderMessages();
}

// Cierra al pulsar fuera. El gesto debe empezar y terminar en el fondo.
function closeOnBackdrop(dialog) {
  let outside = false;
  const isOutside = (e) => {
    const box = dialog.getBoundingClientRect();
    return e.target === dialog && (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom);
  };
  dialog.addEventListener("pointerdown", (e) => { outside = isOutside(e); });
  dialog.addEventListener("click", (e) => { if (outside && isOutside(e)) dialog.close(); });
}

function setupPanels() {
  applyTheme(savedTheme());
  $("theme-options").onchange = (e) => applyTheme(e.target.value);
  $("profile-button").onclick = () => openProfile().catch(status);
  for (const button of $("settings-nav").querySelectorAll("button[data-tab]")) {
    button.onclick = () => showSettingsTab(button.dataset.tab);
  }
  $("custom-bridge").onsubmit = (e) => {
    e.preventDefault();
    const short = $("custom-name").value.trim().toLowerCase().replace(/^sh-/, "");
    openConnect({ bridge: `sh-${short}`, name: `${short} (autoalojado)`, network: short, logins: [] });
  };
  $("add-network").onclick = () => openSettings("accounts").catch(status);
  $("connect-start").onclick = () => startConnect();
  $("connect-reply").onsubmit = (e) => {
    e.preventDefault();
    const text = $("connect-input").value.trim();
    if (!text || !connect?.roomId) return;
    $("connect-input").value = "";
    say(text).catch(status);
  };
  $("connect-cancel").onclick = () => $("connect").close();
  $("connect").onclose = () => {
    // Si quedó un inicio de sesión a medias, se le dice al bot que lo descarte.
    if (connect?.roomId) say("cancel").catch(() => {});
    stopConnect();
    renderAccounts().catch(status);
  };
  // Las acciones de verificación quedan fuera: requieren cancelar a propósito.
  ["profile", "settings", "connect", "merge"].forEach((id) => closeOnBackdrop($(id)));
  document.addEventListener("pointerdown", (e) => { if (!$("menu").contains(e.target)) closeMenu(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeMenu(); });
  document.addEventListener("scroll", closeMenu, true);
}
