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

function marketCard(title, description, preview, actions) {
  const card = el("div", "card market-card");
  const buttons = el("div", "card-buttons");
  buttons.append(...actions);
  card.append(...(preview ? [preview] : []), el("strong", "", title), el("p", "hint", description), buttons);
  return card;
}

function pluginCards() {
  const installed = new Set(plugins.map((p) => p.id));
  return (catalog.plugins ?? []).map((plugin) => {
    const has = installed.has(plugin.id);
    const button = smallButton(has ? "Quitar" : "Instalar", has ? "" : "primary", async () => {
      try {
        if (has) {
          if (!confirm(`¿Quitar "${plugin.name}"?`)) return;
          await invoke("market_remove", { id: plugin.id });
        } else if (!(await invoke("market_install", { url: market.url || null, id: plugin.id }))) return;
        await loadPlugins();
        renderMarket();
      } catch (error) { $("market-note").textContent = error; }
    });
    const card = marketCard(String(plugin.name), String(plugin.description ?? ""), null, [button]);
    // El comando completo, siempre a la vista antes de instalar.
    card.insertBefore(el("code", "command", (plugin.command ?? []).join(" ")), card.lastChild);
    return card;
  });
}

function themeCards() {
  return (catalog.themes ?? []).map(cleanTheme).map((theme) => {
    const active = market.theme === theme.id;
    return marketCard(theme.name, theme.scheme === "dark" ? "Oscuro" : "Claro", themePreview(theme), [
      smallButton(active ? "Quitar" : "Usar", active ? "" : "primary", () => {
        market.themes = active ? market.themes : { ...market.themes, [theme.id]: theme };
        market.theme = active ? "" : theme.id;
        saveMarket();
        renderMarket();
      }),
    ]);
  });
}

function styleCards() {
  return (catalog.styles ?? []).map(cleanStyle).map((style) => {
    const has = !!market.styles[style.id];
    return marketCard(style.name, has ? "Disponible en Apariencia" : "", sample(style.parts, style.parts, false), [
      smallButton(has ? "Quitar" : "Añadir", has ? "" : "primary", () => {
        if (has) delete market.styles[style.id];
        else market.styles[style.id] = style;
        saveMarket();
        renderMarket();
        renderAppearance();
      }),
    ]);
  });
}

function renderMarket() {
  for (const button of $("market-tabs").children) button.setAttribute("aria-selected", button.dataset.kind === marketTab);
  if (!catalog) return;
  const cards = { plugins: pluginCards, themes: themeCards, styles: styleCards }[marketTab]();
  $("market-list").replaceChildren(...(cards.length ? cards : [el("p", "hint", "El catálogo no tiene nada de este tipo")]));
}

async function loadMarket() {
  $("market-note").textContent = "Cargando catálogo…";
  try {
    await loadPlugins();
    catalog = await invoke("market_catalog", { url: market.url || null });
    $("market-note").textContent = "";
    renderMarket();
  } catch (error) { $("market-note").textContent = String(error); }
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
  $("settings-nav").querySelector('[data-tab="market"]').addEventListener("click", () => { if (!catalog) loadMarket(); });
  // Elegir un tema propio deja de usar el del marketplace.
  $("theme-options").addEventListener("change", () => { market.theme = ""; saveMarket(); });
  applyMarketTheme();
}
