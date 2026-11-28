// Responder, notas de voz, encuestas y ubicación. Comparte ámbito con main.js.

// --- Responder ---
let replyTo = null; // { id, sender, senderId, text, chat }

function replySnippet(message) {
  return KINDS[message.kind] ?? (message.body.slice(0, 140) || "Mensaje");
}

function setReply(message) {
  replyTo = message && {
    id: message.id, senderId: message.sender_id, chat: selected,
    sender: message.own ? "ti" : message.sender, text: replySnippet(message),
  };
  // En un chat juntado se responde por la red del mensaje citado.
  if (message?.via) setTarget(message.via);
  renderReply();
  if (message) $("text").focus();
}

function renderReply() {
  $("reply-bar").hidden = !replyTo;
  if (!replyTo) return;
  $("reply-who").textContent = `Respondiendo a ${replyTo.sender}`;
  $("reply-text").textContent = replyTo.text;
}

function quoteNode(message) {
  const { reply_to: reply } = message;
  const button = el("button", "quote");
  button.type = "button";
  button.append(el("strong", "", reply.sender || "Mensaje anterior"), el("span", "", reply.text || "No está entre los cargados"));
  button.onclick = () => {
    const target = rendered.get(reply.id)?.node;
    if (!target) return status("El mensaje original no está cargado");
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    target.classList.add("flash");
    setTimeout(() => target.classList.remove("flash"), 1200);
  };
  return button;
}

// Barra que aparece al pasar por encima (o al enfocar) un mensaje.
function messageToolbar(message) {
  const bar = el("div", "toolbar");
  const action = (icon, label, run) => {
    const button = el("button", "", icon);
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.onclick = (e) => { e.stopPropagation(); run(e); };
    return button;
  };
  bar.append(
    ...QUICK.slice(0, 3).map((emoji) => action(emoji, `Reaccionar ${emoji}`, () => toggleReaction(message, emoji))),
    action("😀", "Otra reacción", (e) => openPicker(e.currentTarget, (emoji) => { closePicker(); toggleReaction(message, emoji); })),
    action("↩", "Responder", () => setReply(message)),
    action("⋯", "Más opciones", (e) => messageMenu(e, message)));
  return bar;
}

// --- Encuestas ---
async function vote(message, option) {
  const { poll } = message;
  const mine = new Set(poll.options.filter((o) => o.mine).map((o) => o.id));
  if (mine.has(option.id)) mine.delete(option.id);
  else {
    if (!poll.multiple) mine.clear();
    mine.add(option.id);
  }
  try {
    await invoke("vote_poll", { roomId: message.via ?? selected, pollId: message.id, answers: [...mine] });
    await loadMessages();
  } catch (error) { status(`No se pudo votar: ${error}`); }
}

function pollNode(message) {
  const { poll } = message;
  const total = poll.options.reduce((sum, o) => sum + o.votes, 0);
  const box = el("div", "poll");
  box.append(el("strong", "", `📊 ${poll.question}`),
    el("small", "", poll.multiple ? "Puedes elegir varias" : "Elige una"),
    ...poll.options.map((option) => {
      const button = el("button", "poll-option");
      button.type = "button";
      button.setAttribute("aria-pressed", option.mine);
      button.style.setProperty("--share", `${total ? Math.round((option.votes / total) * 100) : 0}%`);
      button.append(el("span", "", `${option.mine ? "✓ " : ""}${option.text}`), el("span", "", String(option.votes)));
      button.onclick = () => vote(message, option);
      return button;
    }),
    el("small", "", `${total} ${total === 1 ? "voto" : "votos"}`));
  return box;
}

// --- Ubicación ---
function parseCoordinates(text) {
  // Admite "40.41, -3.70", geo: y enlaces de mapas con @lat,lon o q=lat,lon.
  const match = text.match(/(?:@|q=|ll=|geo:|mlat=)?\s*(-?\d{1,2}\.\d+)\s*(?:,|&mlon=)\s*(-?\d{1,3}\.\d+)/);
  if (!match) return null;
  const [latitude, longitude] = [Number(match[1]), Number(match[2])];
  return Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 ? { latitude, longitude } : null;
}

function locationNode(message) {
  const box = el("div", "location");
  const at = parseCoordinates(message.geo ?? "");
  box.append(el("span", "pin", "📍"));
  const text = el("span");
  text.append(el("strong", "", "Ubicación"), el("small", "", at ? `${at.latitude.toFixed(5)}, ${at.longitude.toFixed(5)}` : message.body));
  if (at) text.append(linkNode("Abrir en el mapa", `https://www.openstreetmap.org/?mlat=${at.latitude}&mlon=${at.longitude}#map=16/${at.latitude}/${at.longitude}`));
  box.append(text);
  return box;
}

// Mapa para elegir el punto sin saber coordenadas.
let map = null;
let marker = null;
let picked = null;

function placeMarker(latitude, longitude, zoom) {
  picked = { latitude, longitude };
  const at = [latitude, longitude];
  marker ??= L.marker(at, { draggable: true, keyboard: true }).addTo(map)
    .on("dragend", () => { const p = marker.getLatLng().wrap(); placeMarker(p.lat, p.lng); });
  marker.setLatLng(at);
  if (zoom) map.setView(at, zoom);
  $("location-send").disabled = false;
}

function openLocation() {
  picked = null;
  $("location-send").disabled = true;
  $("location-query").value = "";
  $("location-results").replaceChildren();
  $("location-note").textContent = "";
  $("location-dialog").showModal();
  if (!map) {
    L.Icon.Default.imagePath = "vendor/images/";
    map = L.map("map").setView([40.2, -3.7], 5);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19, attribution: "© OpenStreetMap", referrerPolicy: "origin",
    }).on("tileerror", () => { $("location-note").textContent = "No se pudo cargar el mapa; puedes pegar un enlace o coordenadas en la búsqueda"; }).addTo(map);
    // Los enlaces del mapa no deben navegar la ventana de la app.
    map.attributionControl.setPrefix(false);
    map.on("click", (e) => { const p = e.latlng.wrap(); placeMarker(p.lat, p.lng); });
  }
  marker?.remove();
  marker = null;
  setTimeout(() => map.invalidateSize(), 50);
}

async function searchPlace(query) {
  // Un enlace de mapa o unas coordenadas no necesitan buscarse fuera.
  const direct = parseCoordinates(query);
  if (direct) return placeMarker(direct.latitude, direct.longitude, 16);
  $("location-note").textContent = "Buscando…";
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=5&accept-language=es&q=${encodeURIComponent(query)}`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`el servicio respondió ${response.status}`);
    const places = await response.json();
    $("location-note").textContent = places.length ? "" : "No encontré ese lugar";
    $("location-results").replaceChildren(...places.map((place) => {
      const button = el("button", "", place.display_name);
      button.type = "button";
      button.onclick = () => { placeMarker(Number(place.lat), Number(place.lon), 16); $("location-results").replaceChildren(); };
      const item = el("li");
      item.append(button);
      return item;
    }));
  } catch (error) { $("location-note").textContent = `No se pudo buscar: ${error.message ?? error}`; }
}

function openPoll() {
  $("poll-form").reset();
  $("poll-answers").replaceChildren();
  addAnswer();
  addAnswer();
  $("poll-note").textContent = "";
  $("poll-dialog").showModal();
}

function addAnswer() {
  if ($("poll-answers").children.length >= 12) return;
  const input = el("input");
  input.placeholder = `Opción ${$("poll-answers").children.length + 1}`;
  input.setAttribute("aria-label", input.placeholder);
  // Al escribir en la última aparece otra.
  input.oninput = () => { if (input === $("poll-answers").lastChild && input.value) addAnswer(); };
  $("poll-answers").append(input);
}

// --- Notas de voz ---
const VOICE_TYPE = "audio/ogg;codecs=opus";
let recording = null;

function voiceAllowed() {
  return !features?.file || Object.values(features.file["org.matrix.msc3245.voice"]?.mime_types ?? {}).some((level) => level > 0);
}

async function startRecording() {
  if (recording) return;
  if (!voiceAllowed()) return status("Esta red no admite notas de voz");
  const room = sendTarget;
  try {
    if (!window.MediaRecorder?.isTypeSupported(VOICE_TYPE)) throw new Error("este sistema no graba en Ogg/Opus");
    // Sin límite, un permiso que nunca contesta dejaría la interfaz esperando.
    let late = false;
    const request = navigator.mediaDevices.getUserMedia({ audio: micConstraints() });
    request.then((s) => { if (late) s.getTracks().forEach((t) => t.stop()); }, () => {});
    const stream = await Promise.race([request, new Promise((_, reject) => setTimeout(() => { late = true; reject(new Error("el micrófono no responde")); }, 8000))]);

    const recorder = new MediaRecorder(stream, { mimeType: VOICE_TYPE });
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    context.createMediaStreamSource(stream).connect(analyser);
    const samples = new Uint8Array(analyser.fftSize);

    recording = { recorder, stream, context, room, parts: [], levels: [], started: Date.now(), send: false };
    const current = recording;
    recorder.ondataavailable = (e) => current.parts.push(e.data);
    recorder.onstop = () => finishRecording(current);
    current.timer = setInterval(() => {
      analyser.getByteTimeDomainData(samples);
      const peak = samples.reduce((max, v) => Math.max(max, Math.abs(v - 128)), 0) / 128;
      current.levels.push(Math.min(1, peak * 1.5));
      const seconds = (Date.now() - current.started) / 1000;
      $("record-time").textContent = clock(seconds);
      $("record-wave").replaceChildren(...current.levels.slice(-60).map((level) => {
        const bar = el("i");
        bar.style.height = `${Math.max(8, Math.round(level * 100))}%`;
        return bar;
      }));
      if (seconds >= 300) stopRecording(true);
    }, 100);
    recorder.start(250);
    $("composer").hidden = true;
    $("recorder").hidden = false;
    $("record-time").textContent = "0:00";
    $("record-send").focus();
  } catch (error) {
    status(`No se pudo grabar: ${error.message ?? error}`);
  }
}

function stopRecording(send) {
  if (!recording || recording.recorder.state === "inactive") return;
  recording.send = send;
  recording.recorder.stop();
}

async function finishRecording(current) {
  clearInterval(current.timer);
  current.stream.getTracks().forEach((track) => track.stop());
  current.context.close();
  recording = null;
  $("recorder").hidden = true;
  $("composer").hidden = !selected;
  const duration = Date.now() - current.started;
  if (!current.send) return;
  if (duration < 700) return status("La grabación era demasiado corta");
  status("Enviando nota de voz…");
  try {
    const blob = new Blob(current.parts, { type: VOICE_TYPE });
    const waveform = bars(current.levels, 60).map((v) => v.toFixed(2)).join(",");
    await invoke("send_voice", new Uint8Array(await blob.arrayBuffer()), {
      headers: { room: encodeURIComponent(current.room), duration: String(duration), waveform },
    });
    status("Nota de voz enviada");
    await loadMessages();
  } catch (error) { status(`No se pudo enviar: ${error}`); }
}

function setupCompose() {
  $("reply-cancel").onclick = () => (editing ? stopEdit() : setReply(null));
  $("voice-button").onclick = startRecording;
  $("record-cancel").onclick = () => stopRecording(false);
  $("record-send").onclick = () => stopRecording(true);

  $("poll-form").onsubmit = async (e) => {
    e.preventDefault();
    const answers = [...$("poll-answers").children].map((i) => i.value.trim()).filter(Boolean);
    if (answers.length < 2) return ($("poll-note").textContent = "Escribe al menos dos opciones");
    try {
      await invoke("send_poll", { roomId: sendTarget, question: $("poll-question").value, answers, multiple: $("poll-multiple").checked });
      $("poll-dialog").close();
      await loadMessages(true);
    } catch (error) { $("poll-note").textContent = error; }
  };

  $("location-search").onsubmit = (e) => {
    e.preventDefault();
    const query = $("location-query").value.trim();
    if (query) searchPlace(query);
  };
  $("location-form").onsubmit = async (e) => {
    e.preventDefault();
    if (!picked) return;
    try {
      await invoke("send_location", { roomId: sendTarget, ...picked });
      $("location-dialog").close();
      await loadMessages(true);
    } catch (error) { $("location-note").textContent = error; }
  };
  $("location-here").onclick = () => {
    $("location-note").textContent = "Buscando tu posición…";
    if (!navigator.geolocation) return ($("location-note").textContent = "Este equipo no ofrece geolocalización");
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => { placeMarker(coords.latitude, coords.longitude, 16); $("location-note").textContent = ""; },
      () => { $("location-note").textContent = "No se pudo obtener tu posición; búscala o márcala en el mapa"; },
      { timeout: 8000 });
  };
  for (const id of ["poll-dialog", "location-dialog"]) closeOnBackdrop($(id));
}
