// Marketplace: plugins, temas y estilos de mensaje.

let market = stored("market", { url: "", themes: {}, styles: {}, theme: "" });
let catalog = null;
let marketTab = "plugins";

const THEME_VARS = ["--bg", "--panel", "--rail", "--text", "--muted", "--line", "--hover", "--accent", "--bubble"];
const validColor = (value) => typeof value === "string" && /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value);

// Un tema son solo colores de una lista fija; cualquier otra cosa se descarta.
function cleanTheme(entry) {
  const vars = Object.fromEntries(Object.entries(entry.vars ?? {}).filter(([name, value]) => THEME_VARS.includes(name) && validColor(value)));
  return { id: String(entry.id), name: String(entry.name).slice(0, 40), scheme: entry.scheme === "light" ? "light" : "dark", vars };
}

function cleanStyle(entry) {
  const parts = { ...BASE_PARTS };
  if (["round", "soft", "pill", "square"].includes(entry.parts?.shape)) parts.shape = entry.parts.shape;
  if (["solid", "outline", "gradient", "card", "none"].includes(entry.parts?.fill)) parts.fill = entry.parts.fill;
  for (const flag of ["tail", "bar", "shadow"]) parts[flag] = entry.parts?.[flag] === true;
  return { id: String(entry.id), name: String(entry.name).slice(0, 40), parts };
}

const marketStyles = () => Object.values(market.styles).map((s) => [s.name, s.parts]);

function applyMarketTheme() {
  const root = document.documentElement;
  for (const name of THEME_VARS) root.style.removeProperty(name);
  root.style.removeProperty("color-scheme");
  const theme = market.themes[market.theme];
  if (!theme) { if (look.accent) root.style.setProperty("--accent", look.accent); return; }
  root.style.setProperty("color-scheme", theme.scheme);
  for (const [name, value] of Object.entries(theme.vars)) root.style.setProperty(name, value);
}

function saveMarket() {
  store("market", market);
  applyMarketTheme();
}

function themePreview(theme) {
  const box = el("div", "theme-preview");
  box.style.background = theme.vars["--bg"];
  box.append(...["--panel", "--bubble", "--accent", "--text"].map((name) => {
    const chip = el("i");
    chip.style.background = theme.vars[name] ?? "transparent";
    return chip;
  }));
  return box;
}

const matches = (entry) => strip(`${entry.name} ${entry.description ?? ""} ${entry.source_name ?? ""}`).includes(strip($("market-search").value.trim()));

function marketCard(title, description, preview, actions, source, installed) {
  const card = el("article", installed ? "card market-card installed" : "card market-card");
  const head = el("div", "market-card-head");
  head.append(el("strong", "", title));
  if (installed) head.append(el("span", "badge-main", "✓ En uso"));
  const buttons = el("div", "card-buttons");
  buttons.append(...actions);
  const origin = el("span", "source-chip", source ?? "Oficial");
  card.append(...(preview ? [preview] : []), head, el("p", "hint", description), origin, buttons);
  return card;
}

// --- Plugins en lenguaje normal ---
const KIND_NAMES = { text: "mensajes de texto", audio: "audios", video: "vídeos", image: "fotos", file: "documentos" };
const KIND_ICONS = { text: "💬", audio: "🎵", video: "🎬", image: "🖼", file: "📄" };

function appliesText(plugin) {
  if (plugin.extensions?.length) return `Para archivos ${plugin.extensions.slice(0, 3).map((e) => `.${e}`).join(", ")}${plugin.extensions.length > 3 ? "…" : ""}`;
  const names = (plugin.applies_to ?? []).map((k) => KIND_NAMES[k]).filter(Boolean);
  return `Para ${names.join(" y ")}`;
}

// La orden la genera la app, nunca el catálogo: es para copiar y pegar.
function installCommand(requirement) {
  const name = String(requirement.package || requirement.bin);
  if (requirement.bin === "songrec") return "sudo apt-add-repository ppa:marin-m/songrec -y -u && sudo apt install songrec";
  if (requirement.bin === "ollama") return null; // tiene su propio instalador
  if (!/^[a-z0-9][a-z0-9+.-]*$/.test(name)) return null;
  return /Mac/.test(navigator.platform) ? `brew install ${name}` : `sudo apt install ${name}`;
}

async function missingPrograms(plugin) {
  const required = (plugin.requires ?? []).filter((r) => typeof r.bin === "string");
  if (!required.length) return [];
  const found = await invoke("programs_available", { names: required.map((r) => r.bin) });
  return required.filter((_, i) => !found[i]);
}

function requirementHelp(requirement) {
  const row = el("div", "need");
  row.append(el("strong", "", requirement.bin));
  const command = installCommand(requirement);
  if (command) {
    const copy = smallButton("Copiar", "", () => navigator.clipboard.writeText(command).then(() => status("Orden copiada: pégala en una terminal"), status));
    row.append(el("code", "command", command), copy);
  } else if (requirement.bin === "ollama") {
    row.append(smallButton("Abrir la web de Ollama", "", () => invoke("open_url", { url: "https://ollama.com/download" }).catch(status)));
  } else row.append(el("span", "hint", "Instálalo desde tu gestor de software"));
  return row;
}

// Se rellena aparte: la comprobación es asíncrona.
function readiness(plugin) {
  const box = el("div", "readiness", "Comprobando requisitos…");
  missingPrograms(plugin).then((missing) => {
    if (!missing.length) return box.replaceChildren(el("span", "ready", "✓ Listo para usar"));
    const details = el("details");
    details.append(el("summary", "", "Cómo instalarlo"),
      el("p", "hint", "Copia cada orden en una terminal y después pulsa «Comprobar otra vez»."),
      ...missing.map(requirementHelp),
      smallButton("Comprobar otra vez", "", renderMarket));
    box.replaceChildren(el("span", "not-ready", `⚠ Falta instalar: ${missing.map((r) => r.bin).join(", ")}`), details);
  }, (error) => { box.textContent = String(error); });
  return box;
}

function privacyChip(plugin) {
  const chip = plugin.privacy === "local" ? el("span", "chip-local", "🔒 Todo en tu equipo")
    : plugin.privacy === "internet" ? el("span", "chip-net", "🌐 Usa internet")
      : el("span", "chip-net", "❔ No indica qué envía");
  // En catálogos ajenos es lo que dice quien lo publica.
  if (plugin.source) chip.title = "Según su autor";
  return chip;
}

function pluginCards() {
  const installed = new Set(plugins.map((p) => p.id));
  return (catalog.plugins ?? []).filter(matches).map((plugin) => {
    const has = installed.has(plugin.id);
    const button = smallButton(has ? "Desinstalar" : "Instalar", has ? "" : "primary", async () => {
      try {
        if (has) {
          if (!confirm(`¿Desinstalar "${plugin.name}"?`)) return;
          await invoke("market_remove", { id: plugin.id });
        } else if (!(await invoke("market_install", { url: market.url || null, source: plugin.source, id: plugin.id }))) return;
        await loadPlugins();
        renderMarket();
        if (!has) $("market-note").textContent = `«${plugin.name}» instalado. Úsalo con clic derecho sobre un mensaje.`;
      } catch (error) { $("market-note").textContent = error; }
    });
    const card = el("article", has ? "card market-card installed" : "card market-card");
    const head = el("div", "market-card-head");
    head.append(el("span", "plugin-icon", KIND_ICONS[plugin.applies_to?.[0]] ?? "🧩"), el("strong", "", String(plugin.name)));
    if (has) head.append(el("span", "badge-main", "✓ Instalado"));
    const chips = el("div", "chips-row");
    chips.append(privacyChip(plugin), el("span", "source-chip", plugin.source_name ?? "Oficial"));
    const technical = el("details", "technical");
    technical.append(el("summary", "", "Detalles técnicos"), el("code", "command", (plugin.command ?? []).join(" ")));
    const buttons = el("div", "card-buttons");
    buttons.append(button);
    card.append(head, el("p", "description", String(plugin.description ?? "")), el("p", "hint", `${appliesText(plugin)} · clic derecho sobre el mensaje`),
      ...(plugin.example ? [el("blockquote", "example", String(plugin.example))] : []),
      chips, readiness(plugin), technical, buttons);
    return card;
  });
}

function themeCards() {
  return (catalog.themes ?? []).filter(matches).map((entry) => {
    const theme = cleanTheme(entry);
    const active = market.theme === theme.id;
    return marketCard(theme.name, theme.scheme === "dark" ? "Tema oscuro" : "Tema claro", themePreview(theme), [
      smallButton(active ? "Quitar" : "Usar", active ? "" : "primary", () => {
        market.themes = active ? market.themes : { ...market.themes, [theme.id]: theme };
        market.theme = active ? "" : theme.id;
        saveMarket();
        renderMarket();
      }),
    ], entry.source_name, active);
  });
}

function styleCards() {
  return (catalog.styles ?? []).filter(matches).map((entry) => {
    const style = cleanStyle(entry);
    const has = !!market.styles[style.id];
    return marketCard(style.name, has ? "Disponible en Apariencia" : "Estilo de burbuja", sample(style.parts, style.parts, false), [
      smallButton(has ? "Quitar" : "Añadir", has ? "" : "primary", () => {
        if (has) delete market.styles[style.id];
        else market.styles[style.id] = style;
        saveMarket();
        renderMarket();
        renderAppearance();
      }),
    ], entry.source_name, has);
  });
}

const ORIGINS = {
  github: "Catálogo oficial, desde GitHub",
  bundled: "No se pudo contactar con GitHub: se muestra la copia incluida en la app",
  newer: "Catálogo incluido en la app, más reciente que el publicado en GitHub",
  custom: "Catálogo personalizado",
};
const LABELS = { plugins: "🧩 Plugins", themes: "🎨 Temas", styles: "💬 Mensajes" };

function renderMarket() {
  for (const button of $("market-tabs").children) {
    const { kind } = button.dataset;
    button.setAttribute("aria-selected", kind === marketTab);
    button.textContent = catalog ? `${LABELS[kind]} (${(catalog[kind] ?? []).length})` : LABELS[kind];
  }
  if (!catalog) return;
  $("market-origin").textContent = ORIGINS[catalog.origin] ?? "";
  const cards = { plugins: pluginCards, themes: themeCards, styles: styleCards }[marketTab]();
  $("market-list").replaceChildren(...(cards.length ? cards : [el("p", "hint", "Nada que coincida")]));
}

async function loadMarket() {
  $("market-note").textContent = "Cargando catálogo…";
  try {
    await loadPlugins();
    catalog = await invoke("market_catalog", { url: market.url || null });
    $("market-note").textContent = catalog.failed?.length ? `No se pudieron cargar: ${catalog.failed.join(", ")}` : "";
    renderMarket();
  } catch (error) { $("market-note").textContent = String(error); }
}

function openMarket() {
  if ($("settings").open) $("settings").close();
  $("market").showModal();
  renderMarket();
  // Se vuelve a pedir cada vez: así aparecen las novedades.
  loadMarket();
}

function setupMarket() {
  for (const button of $("market-tabs").children) button.onclick = () => { marketTab = button.dataset.kind; renderMarket(); };
  $("market-url").value = market.url;
  $("market-source").onsubmit = (e) => {
    e.preventDefault();
    market.url = $("market-url").value.trim();
    store("market", market);
    loadMarket();
  };
  $("market-search").oninput = renderMarket;
  $("market-button").onclick = openMarket;
  $("open-market").onclick = openMarket;
  $("market-repo").onclick = () => invoke("open_url", { url: "https://github.com/fernandomema/beeper-client/tree/main/marketplace" }).catch(status);
  closeOnBackdrop($("market"));
  // Elegir un tema propio deja de usar el del marketplace.
  $("theme-options").addEventListener("change", () => { market.theme = ""; saveMarket(); });
  applyMarketTheme();
}
