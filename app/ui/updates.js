// Novedades de la versión y actualizaciones desde GitHub Releases.

let about = null;
let available = null; // { version, notes }

// Markdown mínimo de las notas: títulos y listas; todo como texto.
function renderNotes(text) {
  const out = [];
  let list = null;
  for (const line of text.split("\n")) {
    const item = line.match(/^\s*[-*]\s+(.*)/);
    if (item) {
      if (!list) out.push((list = el("ul")));
      list.append(el("li", "", item[1]));
      continue;
    }
    list = null;
    const heading = line.match(/^#{2,4}\s+(.*)/);
    if (heading) out.push(el("h3", "", heading[1]));
    else if (line.trim() && !line.startsWith("# ")) out.push(el("p", "", line));
  }
  return out;
}

function openNews(title, notes, canInstall) {
  $("news-title").textContent = title;
  $("news-body").replaceChildren(...renderNotes(notes));
  $("news-install").hidden = !canInstall;
  $("news-install").disabled = false;
  $("update-progress").hidden = true;
  $("news").showModal();
}

async function checkUpdates(manual) {
  try {
    available = await invoke("check_update");
  } catch (error) {
    // Sin ninguna versión publicada todavía, el servidor no tiene nada que decir.
    if (manual) status(`No se pudo comprobar: ${error}`);
    return;
  }
  $("update-banner").hidden = !available;
  if (available) $("update-banner").textContent = `⬇ Versión ${available.version} disponible`;
  else if (manual) status("Tienes la última versión");
}

async function renderAbout() {
  about ??= await invoke("about");
  const check = smallButton("Buscar actualizaciones", "primary", () => checkUpdates(true));
  const news = smallButton("Ver novedades", "", () => openNews("Novedades", about.changelog, false));
  const row = el("div", "card-buttons");
  row.append(check, news);
  $("about-view").replaceChildren(
    settingsCard(`beeper-client ${about.version}`, el("p", "hint", "Cliente no oficial; sin relación con Beeper."), row));
}

async function setupUpdates() {
  about = await invoke("about");
  // Tras actualizar se enseñan una vez las novedades de esa versión.
  let seen = null;
  try { seen = localStorage.getItem("seen-version"); localStorage.setItem("seen-version", about.version); } catch {}
  if (seen && seen !== about.version) {
    const section = about.changelog.split(/^## /m).find((s) => s.startsWith(about.version));
    if (section) openNews(`Novedades de ${about.version}`, section.slice(about.version.length), false);
  }
  $("update-banner").onclick = () => openNews(`Versión ${available.version}`, available.notes || "Sin notas.", true);
  $("news-close").onclick = () => $("news").close();
  $("news-install").onclick = async () => {
    $("news-install").disabled = true;
    $("update-progress").hidden = false;
    try { await invoke("install_update"); }
    catch (error) { $("news-install").disabled = false; status(`No se pudo actualizar: ${error}`); }
  };
  await listen("update-progress", ({ payload }) => {
    if (payload == null) $("update-progress").removeAttribute("value");
    else $("update-progress").value = payload;
  });
  setTimeout(() => checkUpdates(false), 5000);
  setInterval(() => checkUpdates(false), 6 * 3600e3);
}
