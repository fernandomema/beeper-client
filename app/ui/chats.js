// Editar, reenviar, selección, fijados, menciones, leídos, solicitudes, miembros y chats nuevos.
// Comparte ámbito con main.js.

const roomOf = (message) => message.via ?? selected;

// --- Editar (usa la misma barra que responder) ---
let editing = null; // { id, roomId, chat, previous }

function startEdit(message) {
  setReply(null);
  editing = { id: message.id, roomId: roomOf(message), chat: selected, previous: $("text").value };
  $("reply-bar").hidden = false;
  $("reply-who").textContent = "Editando mensaje";
  $("reply-text").textContent = message.body;
  $("text").value = message.body;
  autosize();
  $("text").focus();
}

function stopEdit(restore = true) {
  if (!editing) return;
  if (restore) $("text").value = editing.previous;
  editing = null;
  renderReply();
  autosize();
}

// Devuelve true si el envío era una edición.
async function submitEdit() {
  if (!editing) return false;
  const edit = editing;
  const text = $("text").value;
  if (!text.trim()) return true;
  stopEdit();
  try {
    await invoke("edit_message", { roomId: edit.roomId, eventId: edit.id, text });
    await loadMessages();
  } catch (error) { status(`No se pudo editar: ${error}`); }
  return true;
}

function editLast() {
  const mine = messages.findLast((m) => m.own && m.kind === "text");
  if (mine) startEdit(mine);
  return !!mine;
}

// --- Selector de chat (reenviar) ---
function chooseChat(title) {
  return new Promise((resolve) => {
    let chosen = null;
    const draw = () => {
      const query = strip($("choose-filter").value.trim());
      $("choose-list").replaceChildren(...rooms
        .filter((r) => !r.blocked && !r.request && strip(r.name).includes(query))
        .slice(0, 50)
        .map((room) => {
          const button = el("button", "room");
          button.type = "button";
          button.append(avatar(room), el("span", "name", room.name), el("span"), el("span", "preview", room.network.name), el("span"));
          button.onclick = () => { chosen = room; $("choose").close(); };
          const item = el("li");
          item.append(button);
          return item;
        }));
    };
    $("choose-title").textContent = title;
    $("choose-filter").value = "";
    $("choose-filter").oninput = draw;
    $("choose").onclose = () => resolve(chosen);
    draw();
    $("choose").showModal();
  });
}

async function forwardMessages(list) {
  const target = await chooseChat(list.length === 1 ? "Reenviar mensaje a…" : `Reenviar ${list.length} mensajes a…`);
  if (!target) return;
  status("Reenviando…");
  try {
    // Uno a uno, para conservar el orden aunque vengan de varias redes.
    for (const message of list) {
      if (message.edited && message.kind === "text") await invoke("send_text", { roomId: target.id, text: message.body });
      else await invoke("forward", { from: roomOf(message), eventIds: [message.id], to: target.id });
    }
    status(`Reenviado a ${target.name}`);
    endSelection();
  } catch (error) { status(`No se pudo reenviar: ${error}`); }
}

// --- Selección múltiple ---
const marked = new Set();
let selecting = false;

function startSelection(message) {
  selecting = true;
  marked.add(message.id);
  renderSelection();
}

function endSelection() {
  selecting = false;
  marked.clear();
  renderSelection();
}

const markedMessages = () => messages.filter((m) => marked.has(m.id));

function renderSelection() {
  $("messages").classList.toggle("selecting", selecting);
  for (const [key, { node }] of rendered) node.classList.toggle("marked", marked.has(key));
  $("selection-bar").hidden = !selecting;
  $("composer").hidden = selecting || !selected;
  if (!selecting) return;
  const list = markedMessages();
  $("selection-count").textContent = `${list.length} seleccionados`;
  for (const id of ["selection-forward", "selection-copy"]) $(id).disabled = !list.length;
  $("selection-delete").disabled = !list.length || !list.every((m) => m.own);
}

function toggleMarked(event) {
  if (!selecting) return;
  const node = event.target.closest(".row");
  const key = [...rendered].find(([, entry]) => entry.node === node)?.[0];
  if (!key) return;
  event.preventDefault();
  event.stopPropagation();
  marked.has(key) ? marked.delete(key) : marked.add(key);
  renderSelection();
}

// --- Mensajes fijados ---
let pinned = [];
let pinnedIndex = 0;

async function loadPinned() {
  const roomId = selected;
  const list = await invoke("pinned_messages", { roomId });
  if (roomId !== selected) return;
  pinned = list;
  pinnedIndex = 0;
  renderPinned();
}

function renderPinned() {
  $("pinned").hidden = !pinned.length;
  if (!pinned.length) return;
  const item = pinned[pinnedIndex];
  $("pinned-title").textContent = `📌 ${item.sender}${pinned.length > 1 ? ` · ${pinnedIndex + 1}/${pinned.length}` : ""}`;
  $("pinned-text").textContent = item.text;
}

async function togglePin(message) {
  const pin = !pinned.some((p) => p.id === message.id);
  try {
    await invoke("set_pinned_message", { roomId: roomOf(message), eventId: message.id, pinned: pin });
    status(pin ? "Mensaje fijado" : "Mensaje desfijado");
    setTimeout(() => loadPinned().catch(status), 1200);
  } catch (error) { status(`No se pudo: ${error}`); }
}

// Opciones que se añaden al menú de un mensaje.
function messageExtras(message) {
  const isPinned = pinned.some((p) => p.id === message.id);
  return [
    ...(message.own && message.kind === "text" ? [["✎", "Editar", () => startEdit(message)]] : []),
    ...(threadsAllowed(message) ? [["💬", "Responder en hilo", () => openThread(message.thread_root ?? message.id)]] : []),
    ["↪", "Reenviar", () => forwardMessages([message])],
    ["📌", isPinned ? "Desfijar" : "Fijar", () => togglePin(message)],
    ["☑", "Seleccionar", () => startSelection(message)],
  ];
}

// --- Menciones ---
const memberCache = new Map(); // sala -> miembros
let mentionChoices = [];
let mentioned = []; // [nombre, id] elegidos en el texto actual

async function members(roomId) {
  if (!memberCache.has(roomId)) memberCache.set(roomId, (await invoke("profile", { roomId })).members);
  return memberCache.get(roomId);
}

async function suggestMention() {
  const box = $("text");
  const match = box.value.slice(0, box.selectionStart).match(/(?:^|\s)@([\p{L}\d_.]*)$/u);
  const room = rooms.find((r) => r.id === sendTarget);
  if (!match || !room?.group) { mentionChoices = []; $("mentions").hidden = true; return; }
  const query = strip(match[1]);
  const all = await members(sendTarget).catch(() => []);
  mentionChoices = all.filter((m) => strip(m.name).includes(query)).slice(0, 8).map((m) => ({ ...m, length: match[1].length + 1 }));
  $("mentions").hidden = !mentionChoices.length;
  $("mentions").replaceChildren(...mentionChoices.map((member) => {
    const button = el("button", "", member.name);
    button.type = "button";
    button.onclick = () => acceptMention(member);
    return button;
  }));
}

function acceptMention(member = mentionChoices[0]) {
  insertText(`@${member.name} `, member.length);
  mentioned.push([member.name, member.id]);
  mentionChoices = [];
  $("mentions").hidden = true;
}

const usedMentions = (text) => mentioned.filter(([name]) => text.includes(`@${name}`));

// --- Marcar como leído al abrir ---
// Como en las demás apps: al abrir se marca como leído y se confirma.
let reading = stored("reading", { mode: "public" });
const readSent = new Map(); // sala -> último evento marcado

function markOpenChat() {
  if (reading.mode === "off" || !selected || !document.hasFocus()) return;
  const latest = new Map();
  for (const message of messages) latest.set(roomOf(message), message.id);
  for (const [roomId, eventId] of latest) {
    if (readSent.get(roomId) === eventId) continue;
    readSent.set(roomId, eventId);
    invoke("mark_read", { roomId, eventId, public: reading.mode === "public" }).then(() => {
      const room = rooms.find((r) => r.id === roomId);
      if (room?.unread) { room.unread = 0; render(); }
    }, () => readSent.delete(roomId));
  }
}

// Dos preguntas separadas, como en las demás apps de mensajería.
function readingSettings() {
  const save = (mode) => { reading.mode = mode; store("reading", reading); };
  const receipts = switchControl(reading.mode === "public", "Confirmaciones de lectura", (v) => save(v ? "public" : "private"));
  receipts.disabled = reading.mode === "off";
  return [
    settingRow("Marcar como leído al abrir un chat", "Desaparece el contador de no leídos",
      switchControl(reading.mode !== "off", "Marcar como leído al abrir un chat", (v) => {
        save(v ? (receipts.checked ? "public" : "private") : "off");
        receipts.disabled = !v;
      })),
    settingRow("Confirmaciones de lectura", "Los demás ven que has leído sus mensajes (el doble check azul)", receipts),
  ];
}

// --- Solicitudes e invitaciones ---
let invites = [];

const pendingCount = () => invites.length + rooms.filter((r) => r.request).length;

async function loadInvites() {
  invites = await invoke("invites");
  const count = pendingCount();
  $("requests-only").hidden = !count && !requestsOnly;
  $("requests-only").textContent = `Solicitudes (${count})`;
}

function inviteRows() {
  return invites.map((invite) => {
    const item = el("li", "invite card");
    item.append(el("strong", "", invite.name), el("small", "", invite.inviter ? `Te invita ${invite.inviter}` : "Invitación"));
    const buttons = el("div", "card-buttons");
    const answer = (accept) => async () => {
      try { await invoke("answer_invite", { roomId: invite.id, accept }); await loadInvites(); await refresh(); }
      catch (error) { status(`No se pudo: ${error}`); }
    };
    buttons.append(smallButton("Aceptar", "primary", answer(true)), smallButton("Rechazar", "", answer(false)));
    item.append(buttons);
    return item;
  });
}

function renderRequestBar() {
  const room = rooms.find((r) => r.id === selected);
  $("request-bar").hidden = !room?.request && !room?.blocked;
  if ($("request-bar").hidden) return;
  const act = (label, className, run) => smallButton(label, className, () => run().then(refresh).catch(status));
  $("request-bar").replaceChildren(...(room.blocked
    ? [el("span", "", "Contacto bloqueado"), act("Desbloquear", "primary", () => invoke("block", { roomId: room.id, block: false }))]
    : [el("span", "", "Solicitud de mensaje pendiente"),
      act("Aceptar", "primary", async () => { await invoke("accept_request", { roomId: room.id }); room.request = false; }),
      act("Rechazar", "", async () => { if (confirm("¿Rechazar y borrar esta solicitud?")) await invoke("delete_chat", { roomId: room.id, request: true }); }),
      act("Bloquear", "", async () => { if (confirm(`¿Bloquear a ${room.name}?`)) await invoke("block", { roomId: room.id, block: true }); })]));
}

// --- Acciones de chat en el menú contextual ---
function chatExtras(room) {
  const run = (action, then) => async () => {
    try { await action(); then?.(); render(); } catch (error) { status(`No se pudo: ${error}`); }
  };
  return [
    ["🗄", room.archived ? "Desarchivar" : "Archivar",
      run(() => invoke("set_archived", { roomId: room.id, archived: !room.archived }), () => { room.archived = !room.archived; })],
    ...(room.kind === "channel" || room.group ? [] : [["⛔", room.blocked ? "Desbloquear" : "Bloquear", run(async () => {
      if (!room.blocked && !confirm(`¿Bloquear a ${room.name} en ${room.network.name}?`)) return;
      await invoke("block", { roomId: room.id, block: !room.blocked });
      room.blocked = !room.blocked;
    })]]),
    ["🚪", room.group ? "Salir del grupo" : "Borrar chat", run(async () => {
      const text = room.group ? `¿Salir de "${room.name}"?` : `¿Borrar el chat con ${room.name}? No se puede deshacer.`;
      if (!confirm(text)) return;
      await invoke(room.group ? "leave" : "delete_chat", room.group ? { roomId: room.id } : { roomId: room.id, request: false });
      status("Hecho; desaparecerá tras sincronizar");
    })],
  ];
}

// --- Ficha: mensajes temporales y gestión de miembros ---
const TIMERS = [[0, "Desactivados"], [3600e3, "1 hora"], [86400e3, "1 día"], [604800e3, "1 semana"], [7776000e3, "90 días"]];

function timerLabel(ms) {
  return TIMERS.find(([value]) => value === ms)?.[1] ?? `${Math.round(ms / 3600e3)} horas`;
}

async function chatSettingsCard(room) {
  const card = el("div", "card");
  const features = await invoke("room_features", { roomId: room.id }).catch(() => null);
  const offered = features?.disappearing_timer?.timers;
  if (offered?.length) {
    const select = el("select");
    select.setAttribute("aria-label", "Mensajes temporales");
    select.append(...[["", "Cambiar…"], [0, "Desactivados"], ...offered.map((ms) => [ms, timerLabel(ms)])].map(([value, label]) => {
      const option = el("option", "", label);
      option.value = value;
      return option;
    }));
    select.onchange = async () => {
      if (select.value === "") return;
      try { await invoke("set_disappearing", { roomId: room.id, millis: Number(select.value) }); status("Mensajes temporales actualizados"); }
      catch (error) { status(error); }
    };
    card.append(settingRow("⏱ Mensajes temporales", "Se borran para todos pasado ese tiempo", select));
  }
  return card.childElementCount ? card : null;
}

function memberTools(room) {
  if (!room.group) return [];
  const run = (action) => async () => {
    try { await action(); memberCache.delete(room.id); status("Hecho; se verá tras sincronizar"); }
    catch (error) { status(`No se pudo: ${error}`); }
  };
  const invite = el("form", "inline-form");
  const input = el("input");
  input.placeholder = "@usuario:servidor";
  input.setAttribute("aria-label", "Usuario que invitar");
  input.required = true;
  invite.append(input, el("button", "", "Invitar"));
  invite.onsubmit = (e) => { e.preventDefault(); run(() => invoke("member_action", { roomId: room.id, userId: input.value, action: "invite" }))(); };
  return [invite, smallButton("Cambiar el nombre del grupo", "", async () => {
    const name = await askText("Nombre del grupo", room.name);
    if (name) await run(() => invoke("rename", { roomId: room.id, name }))();
  })];
}

function kickButton(room, member) {
  return smallButton("Expulsar", "kick", async () => {
    if (!confirm(`¿Expulsar a ${member.name}?`)) return;
    try { await invoke("member_action", { roomId: room.id, userId: member.id, action: "kick" }); memberCache.delete(room.id); status("Expulsión enviada"); }
    catch (error) { status(`No se pudo: ${error}`); }
  });
}

// --- Chat nuevo ---
async function openNewChat() {
  const accounts = (await invoke("accounts")).filter((a) => a.logins.some((l) => l.ok));
  $("new-network").replaceChildren(...[["", "Matrix (chat o grupo)"], ...accounts.map((a) => [a.bridge, a.name])].map(([value, label]) => {
    const option = el("option", "", label);
    option.value = value;
    return option;
  }));
  $("new-name").value = "";
  $("new-who").value = "";
  $("new-note").textContent = "";
  newNetworkChanged();
  $("new-chat").showModal();
}

function newNetworkChanged() {
  const matrix = !$("new-network").value;
  $("new-name").hidden = !matrix;
  $("new-who").placeholder = matrix ? "@usuario:servidor (varios separados por comas)" : "Teléfono, usuario o identificador en esa red";
  $("new-hint").textContent = matrix
    ? "Con una persona y sin nombre es un chat directo; con nombre o varias, un grupo."
    : "Se pide al bot de la red que abra el chat. Los grupos en redes puenteadas todavía no se pueden crear aquí.";
}

async function submitNewChat() {
  const bridge = $("new-network").value;
  const who = $("new-who").value.trim();
  if (!who) return;
  $("new-note").textContent = "Creando…";
  try {
    if (bridge) {
      const accounts = await invoke("accounts");
      const account = accounts.find((a) => a.bridge === bridge);
      $("new-chat").close();
      openConnect(account);
      $("connect-title").textContent = `Chat nuevo en ${account.name}`;
      await startConnect(`start-chat ${who}`);
    } else {
      const roomId = await invoke("create_chat", { name: $("new-name").value, invites: who.split(",").map((w) => w.trim()).filter(Boolean) });
      $("new-chat").close();
      await refresh();
      const room = rooms.find((r) => r.id === roomId);
      if (room) openRoom(room);
      else status("Chat creado; aparecerá tras sincronizar");
    }
  } catch (error) { $("new-note").textContent = error; }
}

function setupChats() {
  $("messages").addEventListener("click", toggleMarked, true);
  $("selection-cancel").onclick = endSelection;
  $("selection-forward").onclick = () => forwardMessages(markedMessages());
  $("selection-copy").onclick = () => navigator.clipboard.writeText(markedMessages().map((m) => `${m.sender}: ${m.body}`).join("\n"))
    .then(() => { status("Copiado"); endSelection(); }, status);
  $("selection-delete").onclick = async () => {
    const list = markedMessages();
    if (!confirm(`¿Eliminar ${list.length} mensaje(s) para todos?`)) return;
    try { for (const m of list) await invoke("delete_message", { roomId: roomOf(m), eventId: m.id }); endSelection(); await loadMessages(); }
    catch (error) { status(`No se pudo eliminar: ${error}`); }
  };
  $("pinned").onclick = () => {
    const item = pinned[pinnedIndex];
    const target = rendered.get(item.id)?.node;
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "center" });
      target.classList.add("flash");
      setTimeout(() => target.classList.remove("flash"), 1200);
    } else status("El mensaje fijado es anterior a lo cargado");
    pinnedIndex = (pinnedIndex + 1) % pinned.length;
    renderPinned();
  };
  window.addEventListener("focus", markOpenChat);
  $("new-button").onclick = () => openNewChat().catch(status);
  $("new-network").onchange = newNetworkChanged;
  $("new-form").onsubmit = (e) => { e.preventDefault(); submitNewChat(); };
  $("requests-only").onclick = () => {
    requestsOnly = !requestsOnly;
    $("requests-only").setAttribute("aria-pressed", requestsOnly);
    renderRooms();
  };
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && selecting) endSelection(); });
  for (const id of ["choose", "new-chat"]) closeOnBackdrop($(id));
}
