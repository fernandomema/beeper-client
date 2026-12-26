// Conversación: burbujas, adjuntos, estado de los mensajes y menú de adjuntar.
// Comparte ámbito con main.js (estado: selected, messages, pending).

const blobs = new Map(); // id de evento -> Promise<blob URL>

function blobUrl(message) {
  if (!blobs.has(message.id)) {
    const promise = invoke("attachment", { eventId: message.id })
      .then((data) => URL.createObjectURL(new Blob([data], { type: message.media.mime })));
    promise.catch(() => blobs.delete(message.id));
    blobs.set(message.id, promise);
  }
  return blobs.get(message.id);
}

const imageObserver = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    imageObserver.unobserve(target);
    target.load();
  }
});

const fileSize = (bytes) => !bytes ? "" : bytes < 1e6 ? `${Math.ceil(bytes / 1e3)} kB` : `${(bytes / 1e6).toFixed(1)} MB`;

function saveButton(message) {
  const button = el("button", "save", "Descargar");
  button.type = "button";
  button.onclick = async () => {
    button.disabled = true;
    try { status(`Guardado en ${await invoke("save_attachment", { eventId: message.id })}`); }
    catch (error) { status(error); }
    button.disabled = false;
  };
  return button;
}

// --- Audio: onda, avance y velocidad. Se descarga al pulsar reproducir. ---
const SPEEDS = [1, 1.5, 2];
let speed = 1;
let playing = null; // solo suena un audio a la vez

const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

// Reduce o genera las barras de la onda a una altura entre 0 y 1.
function bars(waveform, count = 40) {
  if (!waveform?.length) return Array(count).fill(0.25);
  const max = Math.max(...waveform, 1);
  return Array.from({ length: count }, (_, i) => {
    const slice = waveform.slice(Math.floor((i * waveform.length) / count), Math.floor(((i + 1) * waveform.length) / count) || undefined);
    return Math.max(0.12, Math.max(...(slice.length ? slice : [0])) / max);
  });
}

function audioPlayer(message) {
  const { media } = message;
  const audio = new Audio();
  let loaded = false;
  const total = () => (Number.isFinite(audio.duration) ? audio.duration : media.duration / 1000);

  const play = el("button", "play", "▶");
  play.type = "button";
  play.setAttribute("aria-label", "Reproducir audio");
  const wave = el("div", "wave");
  wave.append(...bars(media.waveform).map((height) => {
    const bar = el("i");
    bar.style.height = `${Math.round(height * 100)}%`;
    return bar;
  }));
  // El control deslizante va encima de la onda y sirve también con teclado.
  const seek = el("input", "seek");
  seek.type = "range";
  seek.min = 0;
  seek.max = 1000;
  seek.value = 0;
  seek.setAttribute("aria-label", "Posición del audio");
  const track = el("div", "track");
  track.append(wave, seek);
  const time = el("span", "audio-time", clock(total()));
  const rate = el("button", "rate", `${speed}×`);
  rate.type = "button";
  rate.title = "Velocidad";

  const paint = () => {
    const progress = total() ? audio.currentTime / total() : 0;
    seek.value = Math.round(progress * 1000);
    [...wave.children].forEach((bar, i) => bar.classList.toggle("played", i / wave.children.length < progress));
    time.textContent = clock(audio.currentTime || total());
  };
  const load = async () => {
    if (loaded) return;
    play.textContent = "…";
    audio.src = await blobUrl(message);
    loaded = true;
  };
  const start = async () => {
    try {
      await load();
      if (playing && playing !== audio) playing.pause();
      playing = audio;
      audio.playbackRate = speed;
      await audio.play();
    } catch (error) {
      play.textContent = "▶";
      status(`No se pudo reproducir: ${error}`);
    }
  };
  play.onclick = () => (audio.paused ? start() : audio.pause());
  seek.oninput = async () => {
    const position = seek.value / 1000;
    await load().catch(status);
    if (total()) audio.currentTime = position * total();
    if (audio.paused) play.textContent = "▶";
    paint();
  };
  rate.onclick = () => {
    speed = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length];
    audio.playbackRate = speed;
    rate.textContent = `${speed}×`;
  };
  audio.onplay = () => { play.textContent = "❚❚"; play.setAttribute("aria-label", "Pausar audio"); };
  audio.onpause = () => { play.textContent = "▶"; play.setAttribute("aria-label", "Reproducir audio"); };
  audio.ontimeupdate = paint;
  audio.onended = () => { audio.currentTime = 0; paint(); };

  const player = el("div", "audio-player");
  player.append(play, track, time, rate);
  return player;
}

// --- Vídeo ---
// La portada es una imagen fija sacada del propio vídeo: dejar un decodificador
// abierto por cada vídeo visible los agota y acaban fallando.
const AUTO_VIDEO = 8e6; // los más grandes se descargan al pulsarlos
const posters = new Map(); // id -> { image, width, height, duration }
const videoQueue = [];
let videoLoading = false;
let activePlayer = null; // solo hay un vídeo cargado a la vez

function releaseVideo(video) {
  video.pause();
  video.removeAttribute("src");
  video.load(); // libera el decodificador
}

function grabPoster(url) {
  return new Promise((resolve, reject) => {
    const video = el("video");
    video.muted = true;
    video.preload = "auto";
    const done = (result, error) => {
      clearTimeout(timer);
      video.onseeked = video.onloadeddata = video.onerror = null;
      releaseVideo(video);
      error ? reject(error) : resolve(result);
    };
    const timer = setTimeout(() => done(null, new Error("sin portada")), 8000);
    video.onerror = () => done(null, new Error("no se pudo leer"));
    video.onloadeddata = () => { video.currentTime = Math.min(0.1, video.duration || 0.1); };
    video.onseeked = () => {
      const scale = Math.min(1, 480 / Math.max(video.videoWidth, video.videoHeight, 1));
      const canvas = el("canvas");
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
      done({ image: canvas.toDataURL("image/jpeg", 0.8), width: video.videoWidth, height: video.videoHeight, duration: video.duration });
    };
    video.src = url;
  });
}

function pumpVideos() {
  if (videoLoading || !videoQueue.length) return;
  videoLoading = true;
  videoQueue.shift()().finally(() => { videoLoading = false; pumpVideos(); });
}

const videoObserver = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    videoObserver.unobserve(target);
    videoQueue.push(target.prepare);
  }
  pumpVideos();
});

function videoPlayer(message) {
  const { media } = message;
  const frame = el("div", "video-frame");
  const shape = (width, height) => { if (width && height) frame.style.aspectRatio = `${width} / ${height}`; };
  shape(media.width, media.height);
  const describe = (seconds) => [seconds && Number.isFinite(seconds) ? clock(seconds) : "", fileSize(media.size)].filter(Boolean).join(" · ");

  // Estado de reposo: portada, botón y datos.
  const rest = () => {
    const poster = posters.get(message.id);
    const play = el("button", "video-play");
    play.type = "button";
    play.setAttribute("aria-label", "Reproducir vídeo");
    play.onclick = () => start(0);
    const nodes = [play, el("span", "video-info", describe(poster?.duration ?? media.duration / 1000))];
    if (poster) {
      const image = el("img");
      image.src = poster.image;
      image.alt = "";
      nodes.unshift(image);
      shape(poster.width, poster.height);
    }
    frame.classList.remove("playing", "loading");
    frame.replaceChildren(...nodes);
  };

  const fail = (at, reason) => {
    activePlayer = null;
    const retry = el("button", "", "Reintentar");
    const external = el("button", "", "Abrir con otro reproductor");
    retry.type = external.type = "button";
    // Se vuelve a pedir el archivo y se continúa donde estaba.
    retry.onclick = () => { blobs.delete(message.id); start(at); };
    external.onclick = () => invoke("open_video", { eventId: message.id }).catch(status);
    const box = el("div", "video-error");
    box.append(el("span", "", `No se pudo reproducir (${reason})`), retry, external);
    frame.classList.remove("playing", "loading");
    frame.replaceChildren(box);
  };

  const start = async (at) => {
    activePlayer?.stop();
    frame.classList.add("loading");
    let url;
    try { url = await blobUrl(message); }
    catch (error) { return fail(at, error); }
    const video = el("video");
    video.controls = true;
    video.playsInline = true;
    video.onerror = () => {
      const position = video.currentTime || at;
      const code = video.error?.code;
      video.onerror = null;
      releaseVideo(video);
      fail(position, `error ${code ?? "desconocido"}`);
    };
    video.onloadedmetadata = () => {
      shape(video.videoWidth, video.videoHeight);
      if (at) video.currentTime = at;
    };
    activePlayer = { stop: () => { video.onerror = null; releaseVideo(video); rest(); } };
    video.src = url;
    frame.classList.remove("loading");
    frame.classList.add("playing");
    frame.replaceChildren(video);
    video.play().catch(() => {});
  };

  frame.prepare = async () => {
    try {
      const poster = await grabPoster(await blobUrl(message));
      posters.set(message.id, poster);
      if (!frame.classList.contains("playing")) rest();
    } catch {}
  };
  rest();
  if (!posters.has(message.id) && media.size && media.size <= AUTO_VIDEO) videoObserver.observe(frame);

  const box = el("div", "video-box");
  box.append(frame);
  return box;
}

function attachmentNode(message) {
  const { kind, media } = message;
  const box = el("div", `attachment ${kind}`);
  const label = `${media.filename} ${fileSize(media.size)}`;
  const fail = (error) => {
    const retry = el("button", "", "Reintentar");
    retry.type = "button";
    retry.onclick = () => { blobs.delete(message.id); box.replaceWith(attachmentNode(message)); };
    box.replaceChildren(el("span", "", friendlyError(error)), retry);
  };

  if (kind === "image" || kind === "sticker") {
    const img = el("img");
    img.alt = media.filename;
    // Con el tamaño reservado la conversación no salta al cargar.
    if (media.width && media.height) {
      const side = kind === "sticker" ? 150 : 320;
      const scale = Math.min(1, side / Math.max(media.width, media.height));
      img.style.width = `${Math.max(80, Math.round(media.width * scale))}px`;
      img.style.aspectRatio = `${media.width} / ${media.height}`;
    }
    img.load = () => blobUrl(message).then((url) => {
      img.src = url;
      box.classList.add("ready");
      if (kind === "image") img.onclick = () => openViewer(message);
    }, fail);
    imageObserver.observe(img);
    box.append(img);
  } else if (kind === "audio") {
    box.append(audioPlayer(message));
  } else if (kind === "video") {
    box.append(videoPlayer(message));
  } else {
    box.append(el("span", "", `📄 ${label}`), saveButton(message));
  }
  return box;
}

// --- Texto de las fotos: capa transparente seleccionable sobre la imagen ---
const imageTexts = new Map(); // id -> Promise<{ width, height, words }>

function imageText(message) {
  if (!imageTexts.has(message.id)) {
    const promise = invoke("image_text", { eventId: message.id });
    promise.catch(() => imageTexts.delete(message.id));
    imageTexts.set(message.id, promise);
  }
  return imageTexts.get(message.id);
}

// Une las palabras respetando las líneas.
function plainText(words) {
  return words.reduce((text, word, i) => text + (i === 0 ? "" : word.line === words[i - 1].line ? " " : "\n") + word.text, "");
}

// WebKit no pinta el fondo de selección sobre texto transparente: se marca aparte.
document.addEventListener("selectionchange", () => {
  const selection = getSelection();
  for (const span of document.querySelectorAll("#viewer-words span")) {
    span.classList.toggle("selected", !selection.isCollapsed && selection.containsNode(span, true));
  }
});

async function copyImageText(message) {
  status("Leyendo la imagen…");
  try {
    const text = plainText((await imageText(message)).words);
    if (!text) return status("No se encontró texto");
    await navigator.clipboard.writeText(text);
    status("Texto copiado");
  } catch (error) { status(String(error)); }
}

// El tamaño se calcula aquí para que la capa de texto coincida con la imagen.
function fitPhoto() {
  const image = $("viewer-image");
  const stage = document.querySelector(".viewer-scroll");
  if (!image.naturalWidth) return;
  const scale = image.classList.contains("zoomed") ? 1 : Math.min(1, stage.clientWidth / image.naturalWidth, stage.clientHeight / image.naturalHeight);
  image.style.width = `${Math.floor(image.naturalWidth * scale)}px`;
  image.style.height = `${Math.floor(image.naturalHeight * scale)}px`;
  fitWords();
}

function fitWords() {
  const layer = $("viewer-words");
  const height = layer.clientHeight, width = layer.clientWidth;
  for (const span of layer.querySelectorAll("span")) {
    span.style.fontSize = `${Number(span.dataset.height) * height}px`;
    span.style.transform = "none";
    // Se estira cada palabra hasta el ancho que ocupa en la foto.
    const wanted = Number(span.dataset.width) * width;
    if (span.offsetWidth) span.style.transform = `scaleX(${wanted / span.offsetWidth})`;
  }
}

async function readPhoto() {
  const message = viewing.list[viewing.index];
  let read;
  try { read = await imageText(message); }
  catch { return; } // sin Tesseract la foto se ve igual
  if (viewing.list[viewing.index] !== message || !read.width) return;
  const nodes = [];
  read.words.forEach((word, i) => {
    const span = el("span", "", word.text);
    span.style.left = `${(word.x / read.width) * 100}%`;
    span.style.top = `${(word.y / read.height) * 100}%`;
    span.dataset.width = word.width / read.width;
    span.dataset.height = word.height / read.height;
    // El salto o el espacio entre palabras se copia con la selección.
    const next = read.words[i + 1];
    nodes.push(span, document.createTextNode(next && next.line !== word.line ? "\n" : " "));
  });
  $("viewer-words").replaceChildren(...nodes);
  fitWords();
}

// --- Visor: recorre las fotos del chat con las flechas ---
let viewing = { list: [], index: 0 };

function showPhoto() {
  const message = viewing.list[viewing.index];
  $("viewer-image").removeAttribute("src");
  $("viewer-words").replaceChildren();
  $("viewer-image").classList.remove("zoomed");
  $("viewer-caption").textContent = `${message.sender} · ${new Date(message.timestamp).toLocaleString()}${message.body ? ` — ${message.body}` : ""}`;
  $("viewer-count").textContent = `${viewing.index + 1} / ${viewing.list.length}`;
  $("viewer-prev").disabled = viewing.index === 0;
  $("viewer-next").disabled = viewing.index === viewing.list.length - 1;
  blobUrl(message).then((url) => {
    if (viewing.list[viewing.index] === message) $("viewer-image").src = url;
  }, status);
}

function openViewer(message) {
  const list = messages.filter((m) => m.kind === "image");
  const index = list.findIndex((m) => m.id === message.id);
  viewing = index < 0 ? { list: [message], index: 0 } : { list, index };
  showPhoto();
  $("viewer").showModal();
}

function movePhoto(step) {
  const next = viewing.index + step;
  if (next < 0 || next >= viewing.list.length) return;
  viewing.index = next;
  showPhoto();
}

const TICKS = { sent: ["✓", "Enviado"], delivered: ["✓✓", "Entregado"], read: ["✓✓", "Leído"], failed: ["!", "No se pudo entregar"] };
const hour = (timestamp) => new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

// --- Enlaces: [texto](url) de los puentes y direcciones sueltas ---
const LINK = /\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)|((?:https?:\/\/|www\.)[^\s<>"]+)/g;

function linkNode(label, url) {
  const anchor = el("a", "", label);
  anchor.href = url;
  anchor.title = url;
  // Se abre en el navegador del sistema; la ventana de la app nunca navega.
  anchor.onclick = (e) => { e.preventDefault();
    // wa.me / t.me de un contacto con el que ya hay chat: se abre aquí, no en el navegador.
    const room = findChatLink(parseChatLink(url));
    if (room) openRoom(room); else invoke("open_url", { url }).catch(status); };
  anchor.onauxclick = (e) => e.preventDefault();
  return anchor;
}

function richText(text) {
  const body = el("span", "body");
  let last = 0;
  for (const match of text.matchAll(LINK)) {
    const [whole, label, target, bare] = match;
    body.append(text.slice(last, match.index));
    last = match.index + whole.length;
    if (target) {
      // El texto lo elige quien escribe: se muestra a dónde lleva de verdad.
      let host = "";
      try { host = new URL(target).host; } catch {}
      body.append(linkNode(label, target), host && !label.includes(host) ? ` (${host})` : "");
    } else {
      // La puntuación final no forma parte de la dirección.
      let url = bare.replace(/[.,;:!?'»]+$/, "");
      while (url.endsWith(")") && url.split("(").length < url.split(")").length) url = url.slice(0, -1);
      body.append(linkNode(url, url.startsWith("www.") ? `https://${url}` : url), bare.slice(url.length));
    }
  }
  body.append(text.slice(last));
  return body;
}

// WhatsApp no entrega ciertos códigos a dispositivos vinculados, como el puente.
const OTP_NOTICE = /^You received a one-time passcode\..*primary device/s;
const HISTORY_NOTICE = /^(.+) sent message history to (.+) \((\d+) messages?\), starting (.+?)\.?$/s;

function noticeText(body) {
  if (OTP_NOTICE.test(body)) return "🔐 Código de un solo uso: míralo en tu teléfono principal";
  const history = body.match(HISTORY_NOTICE);
  if (!history) return body.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  const [, who, to, count, since] = history;
  // La fecha llega en inglés; si no se entiende, se deja como está.
  const date = new Date(since.replace(" at ", " "));
  const when = Number.isNaN(date.getTime()) ? since : date.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  return `🕘 ${who} compartió el historial con ${to} (${count} ${count === "1" ? "mensaje" : "mensajes"}, desde ${when})`;
}

function noticeNode(m) {
  const node = el("div", "state-message");
  node.append(noticeText(m.body), ` · ${hour(m.timestamp)}`);
  if (OTP_NOTICE.test(m.body)) {
    node.append(" · ", linkNode("Más información", "https://faq.whatsapp.com/372839278914311"));
  }
  return node;
}

function messageNode(m, first, seen) {
  const node = el("div", "msg");
  node.classList.toggle("deleted", m.kind === "deleted");
  node.classList.toggle("mentions-me", !!m.mentions_me);
  node.classList.toggle("photo", m.kind === "image" || m.kind === "video");
  node.classList.toggle("bare", m.kind === "sticker");
  node.classList.toggle("captioned", !!m.body);
  node.oncontextmenu = (e) => messageMenu(e, m);
  const network = rooms.find((r) => r.id === (m.via ?? selected))?.network.id;
  node.style.setProperty("--net", COLORS[network] ?? "#77778a");
  node.classList.toggle("own", m.own);
  node.classList.toggle("pending", !!m.roomId);
  node.classList.toggle("first", first);
  if (first) {
    // El nombre propio solo se ve en el estilo sin burbujas.
    const name = el("span", m.own ? "sender self" : "sender", m.own ? "Tú" : m.sender);
    name.style.setProperty("--hue", hue(m.sender));
    node.append(name);
  }
  if (m.via && m.networkName) node.append(el("span", "via", m.networkName));
  if (m.reply_to) node.append(quoteNode(m));
  if (m.poll) node.append(pollNode(m));
  else if (m.kind === "location") node.append(locationNode(m));
  else {
    if (m.media) node.append(attachmentNode(m));
    if (m.body) node.append(applyCustomEmojis(messageBody(m), m.emojis));
    if (extensions.linkPreviews) node.append(...(m.previews ?? []).map(previewCard));
  }
  const meta = el("time", "", `${m.edited ? "editado · " : ""}${hour(m.timestamp)}`);
  if (m.status) {
    const [symbol, label] = TICKS[m.status];
    const tick = el("span", `tick ${m.status}`, ` ${symbol}`);
    tick.title = label;
    tick.setAttribute("aria-label", label);
    meta.append(tick);
  }
  node.append(meta);
  if (typeof messageActions === "function") messageActions(node, m);

  const wrapper = el("div", m.own ? "row own" : "row");
  wrapper.append(node);
  if (!m.roomId && m.kind !== "deleted") {
    wrapper.append(messageToolbar(m));
    node.ondblclick = (e) => { if (!e.target.closest("a, button, input, img, video")) setReply(m); };
  }
  const thread = threadLink(m);
  if (thread) wrapper.append(thread);
  if (m.reactions?.length) wrapper.append(reactionBar(m));
  const group = rooms.find((r) => r.id === (m.via ?? selected))?.group;
  if (m.own && group && m.readers?.length) {
    const names = m.readers.slice(0, 3).map((n) => n.split(" ")[0]).join(", ");
    const readers = el("small", "readers", `👁 ${names}${m.readers.length > 3 ? ` y ${m.readers.length - 3} más` : ""}`);
    readers.title = m.readers.join("\n");
    wrapper.append(readers);
  } else if (seen) wrapper.append(el("small", "seen", m.read_at ? `Visto a las ${hour(m.read_at)}` : "Visto"));
  return wrapper;
}

// Se reutilizan los nodos sin cambios, para no cortar un audio o vídeo en curso.
const rendered = new Map(); // clave -> { signature, node }

function reconcile(box, items) {
  const keys = new Set(items.map((i) => i.key));
  for (const [key, entry] of rendered) {
    if (!keys.has(key)) { entry.node.remove(); rendered.delete(key); }
  }
  let cursor = box.firstChild;
  for (const { key, signature, build } of items) {
    let entry = rendered.get(key);
    if (entry?.signature !== signature || entry.node.parentNode !== box) {
      const node = build();
      if (entry?.node === cursor) cursor = cursor.nextSibling;
      entry?.node.remove();
      entry = { signature, node };
      rendered.set(key, entry);
    }
    if (entry.node === cursor) cursor = cursor.nextSibling;
    else box.insertBefore(entry.node, cursor);
  }
  while (cursor) { const next = cursor.nextSibling; cursor.remove(); cursor = next; }
}

function placeholder(text) {
  rendered.clear();
  $("messages").replaceChildren(el("p", "placeholder", text));
}

function renderMessages(forceBottom = false) {
  // Tras repintar se vuelve a marcar lo encontrado.
  if (!$("chat-search").hidden) queueMicrotask(() => { for (const [key, { node }] of rendered) { node.classList.toggle("found", found.includes(key)); node.classList.toggle("current-found", key === found[foundIndex]); } });
  const box = $("messages");
  const stick = forceBottom || box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  const members = new Set(chatMembers(selected).map((r) => r.id));
  const all = [...mainTimeline(messages), ...pending.filter((p) => members.has(p.roomId))];
  if (!all.length) return placeholder("No hay mensajes recientes");
  const lastRead = messages.findLast((m) => m.status === "read")?.id;
  const items = [];
  let day = "", sender = "";
  for (const m of all) {
    const date = new Date(m.timestamp);
    if (date.toDateString() !== day) {
      day = date.toDateString();
      sender = "";
      items.push({ key: day, signature: day, build: () => el("div", "day", date.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" })) });
    }
    const first = m.sender !== sender;
    const seen = m.id === lastRead;
    // Tras un aviso se vuelve a mostrar quién escribe.
    sender = m.kind === "notice" ? "" : m.sender;
    items.push({
      key: m.id,
      signature: JSON.stringify([threadReplies(m.id).length, m.body, m.kind, m.status, m.edited, m.sender, first, seen, m.read_at, m.via, m.reactions, m.poll, m.reply_to, m.readers, plugins.length]),
      build: () => (m.kind === "notice" ? noticeNode(m) : messageNode(m, first, seen)),
    });
  }
  reconcile(box, items);
  if (stick) box.scrollTop = box.scrollHeight;
}

// --- Adjuntar: las opciones dependen de lo que admite la red del chat ---
// Trazos de los iconos del menú.
const ICONS = {
  "m.image": "M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 9h.01",
  "m.video": "M4 6h11v12H4zM15 10l5-3v10l-5-3",
  "fi.mau.gif": "M4 5h16v14H4zM10 10H8v4h2v-2M13 10v4M16 14v-4h2M16 12h1.5",
  "m.audio": "M9 18V6l10-2v12M9 18a3 2.5 0 11-6 0 3 2.5 0 016 0zM19 16a3 2.5 0 11-6 0 3 2.5 0 016 0z",
  "m.file": "M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h6",
};
const ICON_COLORS = { "m.image": "#3b82f6", "m.video": "#e0457b", "fi.mau.gif": "#14a38b", "m.audio": "#f08c2e", "m.file": "#7c5ce0" };

function svgIcon(path) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const line = document.createElementNS(ns, "path");
  line.setAttribute("d", path);
  svg.append(line);
  return svg;
}

const ATTACH = [
  ["m.image", "Foto", "image/*"],
  ["m.video", "Vídeo", "video/*"],
  ["fi.mau.gif", "GIF", "image/gif"],
  ["m.audio", "Audio", "audio/*"],
  ["m.file", "Documento", ""],
];
let features = null;

function attachOptions() {
  // Sin datos de la red (Matrix normal) se ofrece todo.
  if (!features?.file) return ATTACH.filter(([key]) => key !== "fi.mau.gif").map(([key, label, accept]) => ({ key, label, accept }));
  return ATTACH.flatMap(([key, label, fallback]) => {
    const entry = features.file[key];
    const mimes = Object.entries(entry?.mime_types ?? {}).filter(([, level]) => level > 0).map(([mime]) => mime);
    if (!mimes.length) return [];
    const accept = mimes.includes("*/*") ? "" : (mimes.join(",") || fallback);
    return [{ key, label, accept, maxSize: entry.max_size }];
  });
}

// Opciones que no son un archivo.
function extraOptions() {
  return [
    ...(!features || features.poll > 0 ? [["Encuesta", "Pregunta con opciones", "#14a38b", "M5 20V10M12 20V4M19 20v-7", openPoll]] : []),
    ...(!features || features.location_message > 0 ? [["Ubicación", "Coordenadas o enlace de mapa", "#e5484d", "M12 21s7-6 7-12a7 7 0 10-14 0c0 6 7 12 7 12zM12 11.5a2.5 2.5 0 100-5 2.5 2.5 0 000 5z", openLocation]] : []),
  ];
}

function closeAttach() {
  $("attach-menu").hidden = true;
  $("attach-button").setAttribute("aria-expanded", "false");
}

async function loadFeatures(roomId) {
  features = null;
  closeAttach();
  $("attach-button").disabled = true;
  const result = await invoke("room_features", { roomId });
  if (roomId !== sendTarget) return;
  features = result;
  $("attach-button").disabled = !attachOptions().length && !extraOptions().length;
  $("voice-button").disabled = !voiceAllowed();
  $("voice-button").title = voiceAllowed() ? "Grabar nota de voz" : "Esta red no admite notas de voz";
}

async function sendFile(file, option) {
  const roomId = sendTarget;
  if (option.maxSize && file.size > option.maxSize) return status(`Demasiado grande para esta red (máx. ${fileSize(option.maxSize)})`);
  if (!confirm(`¿Enviar "${file.name}" (${fileSize(file.size)}) a "${$("title").textContent}" por ${rooms.find((r) => r.id === roomId)?.network.name}?`)) return;
  status(`Enviando ${file.name}…`);
  try {
    const encode = encodeURIComponent;
    await invoke("send_file", new Uint8Array(await file.arrayBuffer()), {
      headers: { room: encode(roomId), filename: encode(file.name), mime: encode(file.type || "application/octet-stream") },
    });
    status("Archivo enviado");
    await loadMessages();
  } catch (error) { status(`No se pudo enviar: ${error}`); }
}

function setupComposerExtras() {
  $("attach-button").onclick = () => {
    if (!$("attach-menu").hidden) return closeAttach();
    $("attach-menu").replaceChildren(...attachOptions().map((option) => {
      const button = el("button");
      button.type = "button";
      const circle = el("span", "attach-icon");
      circle.style.setProperty("--color", ICON_COLORS[option.key]);
      circle.append(svgIcon(ICONS[option.key]));
      const text = el("span");
      text.append(el("strong", "", option.label),
        el("small", "", option.maxSize ? `Hasta ${fileSize(option.maxSize)}` : "Desde tu equipo"));
      button.append(circle, text);
      button.onclick = () => {
        closeAttach();
        $("file").accept = option.accept;
        $("file").value = "";
        $("file").onchange = () => { const [file] = $("file").files; if (file) sendFile(file, option); };
        $("file").click();
      };
      return button;
    }), ...extraOptions().map(([label, hint, color, path, run]) => {
      const button = el("button");
      button.type = "button";
      const circle = el("span", "attach-icon");
      circle.style.setProperty("--color", color);
      circle.append(svgIcon(path));
      const text = el("span");
      text.append(el("strong", "", label), el("small", "", hint));
      button.append(circle, text);
      button.onclick = () => { closeAttach(); run(); };
      return button;
    }));
    $("attach-menu").hidden = false;
    $("attach-button").setAttribute("aria-expanded", "true");
  };
  document.addEventListener("click", (e) => { if (!$("attach").contains(e.target)) closeAttach(); });
  $("viewer-prev").onclick = () => movePhoto(-1);
  $("viewer-next").onclick = () => movePhoto(1);
  $("viewer-image").onclick = () => { $("viewer-image").classList.toggle("zoomed"); fitPhoto(); };
  $("viewer-image").onload = () => { fitPhoto(); readPhoto(); };
  new ResizeObserver(() => $("viewer").open && fitPhoto()).observe(document.querySelector(".viewer-scroll"));
  $("viewer-save").onclick = () => invoke("save_attachment", { eventId: viewing.list[viewing.index].id })
    .then((path) => { $("viewer-caption").textContent = `Guardada en ${path}`; }, status);
  $("viewer").addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft") movePhoto(-1);
    if (e.key === "ArrowRight") movePhoto(1);
  });
}
