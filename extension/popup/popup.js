"use strict";

const COLORS = ["#3b82f6", "#8b5cf6", "#db2777", "#dc2626", "#ea580c", "#b45309", "#16a34a", "#0d9488", "#6b7280"];

const list = document.getElementById("list");
const form = document.getElementById("new");
const newName = document.getElementById("new-name");
const hint = document.getElementById("hint");
const unload = document.getElementById("unload");

let windowId;
let state = { active: null, workspaces: [], containers: [], settings: {} };
let editing = null; // id of the workspace being edited

const send = (type, data = {}) => browser.runtime.sendMessage({ type, windowId, ...data });

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

async function refresh() {
  state = await send("state");
  unload.value = String(state.settings.unloadMinutes);
  draw();
}

function draw() {
  list.replaceChildren(
    ...state.workspaces.map((ws, i) => (ws.id === editing ? editor(ws) : row(ws, i)))
  );
}

function chip(ws) {
  const node = el("span", { className: "chip", textContent: (Array.from(ws.name)[0] ?? "").toUpperCase() });
  node.style.background = ws.color;
  return node;
}

function row(ws, index) {
  const isActive = ws.id === state.active;
  const main = el(
    "button",
    { className: "main", title: index < 9 ? `Switch (press ${index + 1})` : "Switch" },
    chip(ws),
    el("span", { className: "name", textContent: ws.name }),
    el("span", { className: "count", textContent: ws.count ? String(ws.count) : "" })
  );
  main.addEventListener("click", () => switchTo(ws.id));

  const actions = el("div", { className: "actions" });
  if (!isActive) {
    const move = el("button", { textContent: "→", title: "Move current tab here" });
    move.addEventListener("click", async () => {
      await send("moveTabs", { id: ws.id });
      await refresh();
    });
    actions.append(move);
  }
  const edit = el("button", { textContent: "✎", title: "Rename, recolor or delete" });
  edit.addEventListener("click", () => {
    editing = ws.id;
    draw();
  });
  actions.append(edit);

  return el("li", { className: isActive ? "row active" : "row" }, main, actions);
}

function editor(ws) {
  const name = el("input", { type: "text", value: ws.name, maxLength: 40 });
  const rename = async () => {
    if (name.value.trim() && name.value.trim() !== ws.name) {
      await send("update", { id: ws.id, name: name.value });
    }
  };
  const done = async () => {
    await rename();
    editing = null;
    await refresh();
  };
  name.addEventListener("keydown", (e) => {
    if (e.key === "Enter") done();
  });

  const swatches = el("div", { className: "swatches" });
  for (const color of COLORS) {
    const b = el("button", { className: color === ws.color ? "selected" : "", title: color });
    b.style.background = color;
    b.addEventListener("click", async () => {
      await rename();
      await send("update", { id: ws.id, color });
      await refresh();
    });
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
  logins.addEventListener("change", async () => {
    await rename();
    await send("update", { id: ws.id, container: logins.value });
    await refresh();
  });

  const buttons = el("div", { className: "buttons" });
  const del = el("button", { className: "delete", textContent: "Delete" });
  if (state.workspaces.length < 2) del.hidden = true;
  let armed = false;
  del.addEventListener("click", async () => {
    if (!armed) {
      armed = true;
      const i = state.workspaces.findIndex((w) => w.id === ws.id);
      const fallback = state.workspaces[i === 0 ? 1 : i - 1];
      del.textContent = ws.count
        ? `Move ${ws.count} tab${ws.count === 1 ? "" : "s"} to ${fallback.name} and delete?`
        : "Really delete?";
      return;
    }
    await send("remove", { id: ws.id });
    editing = null;
    await refresh();
  });
  const ok = el("button", { textContent: "Done" });
  ok.addEventListener("click", done);
  buttons.append(del, ok);

  const node = el("li", { className: "editor" }, name, swatches, logins, buttons);
  queueMicrotask(() => name.select());
  return node;
}

async function switchTo(id) {
  if (id !== state.active) await send("switch", { id });
  window.close();
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = newName.value.trim();
  if (!name) return;
  const used = new Set(state.workspaces.map((w) => w.color));
  const color = COLORS.find((c) => !used.has(c)) ?? COLORS[state.workspaces.length % COLORS.length];
  await send("create", { name, color });
  window.close();
});

// Number keys switch workspaces while no text field has focus.
document.addEventListener("keydown", (e) => {
  if (e.target instanceof HTMLInputElement || e.metaKey || e.ctrlKey || e.altKey) return;
  const ws = state.workspaces[Number(e.key) - 1];
  if (ws) switchTo(ws.id);
});

unload.addEventListener("change", () =>
  send("setSettings", { settings: { unloadMinutes: Number(unload.value) } })
);

async function showHint() {
  const commands = await browser.commands.getAll();
  const mac = navigator.platform.startsWith("Mac");
  const symbols = { MacCtrl: "⌃", Ctrl: "⌘", Command: "⌘", Alt: "⌥", Shift: "⇧", Left: "←", Right: "→", Up: "↑", Down: "↓" };
  const key = (name) => {
    const shortcut = commands.find((c) => c.name === name)?.shortcut;
    if (!shortcut || !mac) return shortcut;
    return shortcut.split("+").map((k) => symbols[k] ?? k).join("");
  };
  const parts = [];
  if (key("workspace-1")) parts.push(`${key("workspace-1")}–9 switch`);
  if (key("prev-workspace") && key("next-workspace")) {
    parts.push(`${key("prev-workspace")} / ${key("next-workspace")} cycle`);
  }
  hint.textContent = parts.join(" · ");
}

(async () => {
  windowId = (await browser.windows.getCurrent()).id;
  await refresh();
  showHint();
})();
