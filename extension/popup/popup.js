"use strict";

const COLORS = ["#3b82f6", "#8b5cf6", "#db2777", "#dc2626", "#ea580c", "#b45309", "#16a34a", "#0d9488", "#6b7280"];
const ICONS = ["🏠", "💼", "💻", "📚", "🎓", "🧪", "🎨", "🎮", "🎵", "🛒", "✈️", "💬", "💰", "⭐"];
const PATHS = {
  edit: "M11.3 2.7l2 2L6 12l-2.8.8L4 10z",
  move: "M2.5 8h8M7.5 5l3 3-3 3M13.5 3v10",
  up: "M4 10l4-4 4 4",
  down: "M4 6l4 4 4-4",
  settings: "M2 5h6M12 5h2M2 11h2M8 11h6M12 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM8 11a2 2 0 1 1-4 0 2 2 0 0 1 4 0z",
};

const list = document.getElementById("list");
const search = document.getElementById("search");
const footer = document.getElementById("footer");
const syncBox = document.getElementById("sync");
const form = document.getElementById("new");
const newName = document.getElementById("new-name");
const gear = document.getElementById("gear");
const settingsPanel = document.getElementById("settings");
const tint = document.getElementById("tint");
const unload = document.getElementById("unload");
const hint = document.getElementById("hint");

let windowId;
let state = { active: null, workspaces: [], containers: [], settings: {} };
let shortcuts = {}; // command name -> shortcut as shown to the user
let editing = null; // id of the workspace being edited
let allTabs = null; // every tab in the window, loaded when a search starts
let results = []; // tabs matching the search
let selected = 0; // index of the highlighted search result

const send = (type, data = {}) => browser.runtime.sendMessage({ type, windowId, ...data });

// The same page serves as the toolbar popup and, inside a frame on a web page,
// as the Spotlight-style panel. Framed, it only works with a one-time token
// from the background script, so a web page cannot embed a working copy.
const overlayToken = new URLSearchParams(location.hash.slice(1)).get("overlay");
const framed = window.top !== window;
const overlay = framed && Boolean(overlayToken);
if (framed) document.documentElement.classList.add("framed");
const closeSelf = () => (overlay ? send("closeOverlay") : window.close());

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", PATHS[name]);
  svg.append(path);
  return svg;
}

function iconButton(name, title, onClick) {
  const b = el("button", { type: "button", title }, icon(name));
  b.addEventListener("click", onClick);
  return b;
}

async function refresh() {
  state = await send("state");
  const active = state.workspaces.find((w) => w.id === state.active);
  document.body.style.setProperty("--accent", active?.color ?? COLORS[0]);
  tint.checked = Boolean(state.settings.tint);
  syncBox.checked = state.settings.sync !== false;
  unload.value = String(state.settings.unloadMinutes);
  draw();
}

// Tabs whose title or address contains every word typed, most recent first.
function matches() {
  const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length || !allTabs) return null;
  const spaces = state.workspaces
    .filter((ws) => words.every((w) => ws.name.toLowerCase().includes(w)))
    .map((ws) => ({ ws }));
  const tabs = allTabs
    .filter((t) => {
      const text = `${t.title} ${t.url}`.toLowerCase();
      return words.every((w) => text.includes(w));
    })
    .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))
    .slice(0, 30)
    .map((tab) => ({ tab }));
  return [...spaces, ...tabs];
}

// A workspace whose name matches the search: Enter switches to it.
function spaceResult(ws, index) {
  const main = el(
    "button",
    { className: "main", type: "button" },
    chip(ws),
    el("span", { className: "text" },
      el("span", { className: "name", textContent: ws.name }),
      el("span", {
        className: "sub",
        textContent: ws.id === state.active ? "Current workspace" : "Switch to workspace",
      })
    )
  );
  main.addEventListener("click", () => switchTo(ws.id));
  const node = el("li", { className: index === selected ? "row result selected" : "row result" }, main);
  node.style.setProperty("--c", ws.color);
  return node;
}

function result(tab, index) {
  const ws = state.workspaces.find((w) => w.id === tab.ws);
  let host = "";
  try {
    host = new URL(tab.url).host;
  } catch {}
  const title = tab.title || tab.url;
  const box = el("span", { className: "favbox", textContent: (Array.from(title)[0] ?? "").toUpperCase() });
  if (tab.favIconUrl) {
    const img = el("img", { src: tab.favIconUrl, alt: "" });
    img.addEventListener("load", () => box.replaceChildren(img));
  }
  const main = el(
    "button",
    { className: "main", type: "button", title: tab.url },
    box,
    el("span", { className: "text" },
      el("span", { className: "name", textContent: title }),
      el("span", { className: "sub", textContent: host || tab.url })
    )
  );
  main.addEventListener("click", () => goTo(tab.id));
  const tag = el("span", { className: "tag" }, el("span", { textContent: ws ? ws.name : "Pinned" }));
  const node = el("li", { className: index === selected ? "row result selected" : "row result" }, main, tag);
  if (ws) node.style.setProperty("--c", ws.color);
  return node;
}

function draw() {
  const found = matches();
  footer.hidden = Boolean(found);
  if (found) {
    settingsPanel.hidden = true;
    gear.classList.remove("open");
    results = found;
    selected = Math.min(selected, Math.max(0, found.length - 1));
    list.replaceChildren(
      ...(found.length
        ? found.map((item, i) => (item.ws ? spaceResult(item.ws, i) : result(item.tab, i)))
        : [el("li", { className: "empty", textContent: "Nothing matches" })])
    );
    list.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
    return;
  }
  results = [];
  list.replaceChildren(
    ...state.workspaces.map((ws, i) => (ws.id === editing ? editor(ws, i) : row(ws, i)))
  );
}

function chip(ws) {
  return el("span", {
    className: ws.icon ? "chip emoji" : "chip",
    textContent: ws.icon || (Array.from(ws.name)[0] ?? "").toUpperCase(),
  });
}

function subtitle(ws) {
  const parts = [ws.count ? `${ws.count} tab${ws.count === 1 ? "" : "s"}` : "No tabs"];
  const container = state.containers.find((c) => c.id === ws.containerId);
  if (container) parts.push(`${container.name} logins`);
  return parts.join(" · ");
}

function row(ws, index) {
  const isActive = ws.id === state.active;
  const main = el(
    "button",
    { className: "main", type: "button" },
    chip(ws),
    el("span", { className: "text" },
      el("span", { className: "name", textContent: ws.name }),
      el("span", { className: "sub", textContent: subtitle(ws) })
    )
  );
  main.addEventListener("click", () => switchTo(ws.id));

  const node = el("li", { className: isActive ? "row active" : "row" }, main);
  node.style.setProperty("--c", ws.color);
  const key = shortcuts[`workspace-${index + 1}`];
  if (key) node.append(el("span", { className: "key", textContent: key }));

  const actions = el("div", { className: "actions" });
  if (!isActive) {
    actions.append(
      iconButton("move", "Move current tab here", async () => {
        await send("moveTabs", { id: ws.id });
        await refresh();
      })
    );
  }
  actions.append(
    iconButton("edit", "Edit workspace", () => {
      editing = ws.id;
      draw();
    })
  );
  node.append(actions);
  return node;
}

function editor(ws, index) {
  const name = el("input", { type: "text", value: ws.name, maxLength: 40 });
  const rename = async () => {
    if (name.value.trim() && name.value.trim() !== ws.name) {
      await send("update", { id: ws.id, name: name.value });
    }
  };
  // Saves a pending rename together with the change, then redraws.
  const apply = async (type, data) => {
    await rename();
    await send(type, { id: ws.id, ...data });
    await refresh();
  };
  const done = async () => {
    await rename();
    editing = null;
    await refresh();
  };
  name.addEventListener("keydown", (e) => {
    if (e.key === "Enter") done();
  });

  const icons = el("div", { className: "icons" });
  const letter = el("button", {
    type: "button",
    className: ws.icon ? "letter" : "letter selected",
    textContent: (Array.from(ws.name)[0] ?? "A").toUpperCase(),
    title: "Use the first letter",
  });
  letter.addEventListener("click", () => apply("update", { icon: "" }));
  icons.append(letter);
  for (const emoji of ICONS) {
    const b = el("button", { type: "button", className: emoji === ws.icon ? "selected" : "", textContent: emoji });
    b.addEventListener("click", () => apply("update", { icon: emoji }));
    icons.append(b);
  }

  const swatches = el("div", { className: "swatches" });
  for (const color of COLORS) {
    const b = el("button", { type: "button", className: color === ws.color ? "selected" : "", title: color });
    b.style.background = color;
    b.addEventListener("click", () => apply("update", { color }));
    swatches.append(b);
  }

  // Which logins (cookies) the workspace's new tabs use.
  const logins = el("select", { title: "New tabs in this workspace open with these logins" });
  logins.append(el("option", { value: "none", textContent: "Shared logins (Firefox default)" }));
  for (const c of state.containers) {
    logins.append(el("option", { value: c.id, textContent: `Own logins: ${c.name}` }));
  }
  logins.append(el("option", { value: "new", textContent: "Own logins: new container…" }));
  logins.value = state.containers.some((c) => c.id === ws.containerId) ? ws.containerId : "none";
  logins.addEventListener("change", () => apply("update", { container: logins.value }));

  const del = el("button", { type: "button", className: "delete", textContent: "Delete" });
  if (state.workspaces.length < 2) del.hidden = true;
  let armed = false;
  del.addEventListener("click", async () => {
    if (!armed) {
      armed = true;
      const fallback = state.workspaces[index === 0 ? 1 : index - 1];
      del.textContent = ws.count
        ? `Move ${ws.count} tab${ws.count === 1 ? "" : "s"} to ${fallback.name} and delete?`
        : "Really delete?";
      return;
    }
    await send("remove", { id: ws.id });
    editing = null;
    await refresh();
  });

  const up = iconButton("up", "Move up", () => apply("reorder", { by: -1 }));
  const down = iconButton("down", "Move down", () => apply("reorder", { by: 1 }));
  up.className = down.className = "order";
  up.disabled = index === 0;
  down.disabled = index === state.workspaces.length - 1;
  const ok = el("button", { type: "button", className: "done", textContent: "Done" });
  ok.addEventListener("click", done);

  const node = el(
    "li",
    { className: "editor" },
    el("div", { className: "top" }, chip(ws), name),
    icons,
    swatches,
    logins,
    el("div", { className: "buttons" }, del, el("span", { className: "spacer" }), up, down, ok)
  );
  node.style.setProperty("--c", ws.color);
  queueMicrotask(() => name.select());
  return node;
}

async function goTo(tabId) {
  await send("goto", { tabId });
  closeSelf();
}

search.addEventListener("input", async () => {
  if (!allTabs) allTabs = await send("tabs");
  selected = 0;
  draw();
});
search.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    if (!results.length) {
      // Nothing typed: the arrows walk the workspace list instead.
      const rows = [...list.querySelectorAll(".row .main")];
      const current = list.querySelector(".row.active .main");
      const target = e.key === "ArrowDown" ? current ?? rows[0] : rows[rows.length - 1];
      target?.focus();
      e.preventDefault();
      return;
    }
    selected = (selected + (e.key === "ArrowDown" ? 1 : results.length - 1)) % results.length;
    draw();
    e.preventDefault();
  } else if (e.key === "Enter" && results[selected]) {
    const item = results[selected];
    if (item.ws) switchTo(item.ws.id);
    else goTo(item.tab.id);
  } else if (e.key === "Escape" && search.value) {
    search.value = "";
    draw();
    e.preventDefault();
  }
});

async function switchTo(id) {
  if (id !== state.active) await send("switch", { id });
  closeSelf();
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = newName.value.trim();
  if (!name) return;
  const used = new Set(state.workspaces.map((w) => w.color));
  const color = COLORS.find((c) => !used.has(c)) ?? COLORS[state.workspaces.length % COLORS.length];
  await send("create", { name, color });
  closeSelf();
});

gear.append(icon("settings"));
gear.addEventListener("click", () => {
  settingsPanel.hidden = !settingsPanel.hidden;
  gear.classList.toggle("open", !settingsPanel.hidden);
});
tint.addEventListener("change", () => send("setSettings", { settings: { tint: tint.checked } }));
syncBox.addEventListener("change", () => send("setSettings", { settings: { sync: syncBox.checked } }));
unload.addEventListener("change", () =>
  send("setSettings", { settings: { unloadMinutes: Number(unload.value) } })
);

// In the panel, Esc backs out of an edit first and then closes; clicking the
// dimmed page around the panel closes it too.
document.addEventListener("keydown", (e) => {
  if (!overlay || e.key !== "Escape" || e.defaultPrevented) return;
  if (editing) {
    editing = null;
    draw();
  } else {
    closeSelf();
  }
});
document.documentElement.addEventListener("click", (e) => {
  if (overlay && e.target === document.documentElement) closeSelf();
});

document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement;
  // Number keys switch workspaces while no field has focus.
  if (!typing && state.workspaces[Number(e.key) - 1]) {
    switchTo(state.workspaces[Number(e.key) - 1].id);
    return;
  }
  // Typing anything else starts a tab search.
  if (!typing && e.key.length === 1 && e.key !== " ") {
    search.focus();
    if (e.key === "/") e.preventDefault();
    return;
  }
  // Arrow keys walk the list.
  if (!typing && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
    const rows = [...list.querySelectorAll(".row .main")];
    if (!rows.length) return;
    const at = rows.indexOf(document.activeElement);
    const next = e.key === "ArrowDown" ? at + 1 : at <= 0 ? rows.length - 1 : at - 1;
    rows[next % rows.length].focus();
    e.preventDefault();
  }
});

async function loadShortcuts() {
  const mac = navigator.platform.startsWith("Mac");
  const symbols = { MacCtrl: "⌃", Ctrl: "⌘", Command: "⌘", Alt: "⌥", Shift: "⇧", Left: "←", Right: "→", Up: "↑", Down: "↓" };
  for (const c of await send("commands")) {
    if (!c.shortcut) continue;
    shortcuts[c.name] = mac ? c.shortcut.split("+").map((k) => symbols[k] ?? k).join("") : c.shortcut;
  }
  if (shortcuts["prev-workspace"] && shortcuts["next-workspace"]) {
    hint.textContent = `${shortcuts["prev-workspace"]} and ${shortcuts["next-workspace"]} cycle through workspaces.`;
  }
}

(async () => {
  if (framed && !overlay) return;
  if (overlay) {
    const accepted = await send("overlayHello", { token: overlayToken });
    if (!accepted) return;
    windowId = accepted.windowId;
    document.documentElement.classList.add("overlay");
  } else {
    windowId = (await browser.windows.getCurrent()).id;
  }
  await loadShortcuts();
  await refresh();
  if (overlay) search.focus();
})();
