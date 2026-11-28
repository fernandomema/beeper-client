// Carpetas (espacios de Matrix) e hilos.

// --- Carpetas ---
let spaceList = [];

async function loadSpaces() {
  spaceList = await invoke("spaces");
}

const spaceOf = (id) => (id.startsWith("space:") ? spaceList.find((s) => s.id === id.slice(6)) : null);

function folderButtons() {
  return spaceList.map((space) => {
    const id = `space:${space.id}`;
    const button = el("button", "network");
    button.type = "button";
    button.title = `Carpeta ${space.name}`;
    button.setAttribute("aria-current", network === id);
    const unread = rooms.filter((r) => space.rooms.includes(r.id) && r.unread && !r.muted && !r.archived).length;
    button.append(el("span", "icon folder-icon", "📁"), el("span", "label", space.name));
    if (unread) button.append(badge(unread));
    button.onclick = () => { network = id; server = "dm"; render(); $("rooms").scrollTop = 0; };
    const item = el("li");
    item.append(button);
    return item;
  });
}

async function afterSpaceChange(message) {
  status(message);
  // El cambio vuelve con el siguiente sync.
  setTimeout(async () => { await loadSpaces().catch(status); render(); renderFolders(); }, 2000);
}

function renderFolders() {
  const room = rooms.find((r) => r.id === $("folders").dataset.room);
  $("folders-title").textContent = room ? `Carpetas de "${room.name}"` : "Carpetas";
  $("folders-list").replaceChildren(...(spaceList.length ? spaceList.map((space) => {
    const item = el("li");
    if (room) {
      item.append(settingRow(space.name, `${space.rooms.length} chats`, switchControl(space.rooms.includes(room.id), space.name, (add) => {
        invoke("set_space_child", { space: space.id, roomId: room.id, add }).then(() => {
          space.rooms = add ? [...space.rooms, room.id] : space.rooms.filter((r) => r !== room.id);
          afterSpaceChange("Carpeta actualizada");
        }, status);
      })));
    } else {
      item.append(settingRow(space.name, `${space.rooms.length} chats`, smallButton("Eliminar", "", async () => {
        if (!confirm(`¿Eliminar la carpeta "${space.name}"? Los chats no se borran.`)) return;
        try { await invoke("delete_space", { space: space.id }); if (network === `space:${space.id}`) network = "all"; await afterSpaceChange("Carpeta eliminada"); }
        catch (error) { status(error); }
      })));
    }
    return item;
  }) : [el("p", "hint", "Todavía no tienes carpetas")]));
}

function openFolders(room) {
  $("folders").dataset.room = room?.id ?? "";
  $("folder-create-name").value = "";
  $("join-form").hidden = !!room;
  renderFolders();
  $("folders").showModal();
}

// --- Hilos ---
let threadRoot = null; // id del mensaje que abre el hilo visible

const threadReplies = (id) => messages.filter((m) => m.thread_root === id);

// En la conversación principal las respuestas quedan dentro de su hilo.
function mainTimeline(list) {
  const loaded = new Set(list.map((m) => m.id));
  return list.filter((m) => !m.thread_root || !loaded.has(m.thread_root));
}

function threadsAllowed(message) {
  return !!message.thread_root || threadReplies(message.id).length > 0 || !features || features.thread > 0;
}

function threadLink(message) {
  const replies = threadReplies(message.id);
  if (!replies.length && !message.thread_root) return null;
  const root = message.thread_root ?? message.id;
  const button = el("button", "thread-link", message.thread_root
    ? "💬 En un hilo cuyo inicio no está cargado"
    : `💬 ${replies.length} ${replies.length === 1 ? "respuesta" : "respuestas"} · última ${hour(replies.at(-1).timestamp)}`);
  button.type = "button";
  button.onclick = () => openThread(root);
  return button;
}

function renderThread() {
  if (!$("thread").open || !threadRoot) return;
  const root = messages.find((m) => m.id === threadRoot);
  const list = [...(root ? [root] : []), ...threadReplies(threadRoot)];
  const box = $("thread-messages");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  box.replaceChildren(...list.map((m) => {
    const node = messageNode({ ...m, thread_root: null }, true, false);
    // Dentro del panel no se vuelve a ofrecer abrir el hilo.
    node.querySelector(".thread-link")?.remove();
    node.querySelector(".toolbar")?.remove();
    return node;
  }));
  if (atBottom) box.scrollTop = box.scrollHeight;
}

function openThread(root) {
  threadRoot = root;
  $("thread-text").value = "";
  $("thread").showModal();
  renderThread();
  $("thread-messages").scrollTop = $("thread-messages").scrollHeight;
  $("thread-text").focus();
}

async function sendThread() {
  const text = $("thread-text").value.trim();
  const root = messages.find((m) => m.id === threadRoot);
  if (!text || !root) return;
  const last = threadReplies(threadRoot).at(-1) ?? root;
  $("thread-text").value = "";
  try {
    await invoke("send_thread", { roomId: roomOf(root), text, root: threadRoot, last: last.id });
    await loadMessages();
  } catch (error) {
    $("thread-text").value = text;
    status(`No se pudo enviar al hilo: ${error}`);
  }
}

function setupSpaces() {
  $("folders-button").onclick = () => openFolders();
  $("folder-create").onsubmit = async (e) => {
    e.preventDefault();
    const name = $("folder-create-name").value.trim();
    if (!name) return;
    try {
      const space = await invoke("create_space", { name });
      const room = $("folders").dataset.room;
      if (room) await invoke("set_space_child", { space, roomId: room, add: true });
      $("folder-create-name").value = "";
      await afterSpaceChange("Carpeta creada; aparecerá en unos segundos");
    } catch (error) { status(`No se pudo crear la carpeta: ${error}`); }
  };
  $("join-form").onsubmit = async (e) => {
    e.preventDefault();
    const address = $("join-address").value.trim();
    if (!address) return;
    try { await invoke("join_address", { address }); $("join-address").value = ""; await afterSpaceChange("Te has unido"); }
    catch (error) { status(`No se pudo entrar: ${error}`); }
  };
  $("thread-form").onsubmit = (e) => { e.preventDefault(); sendThread(); };
  $("thread").addEventListener("close", () => { threadRoot = null; });
  for (const id of ["folders", "thread"]) closeOnBackdrop($(id));
}
