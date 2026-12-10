"use strict";

// Workspaces are a list in storage.local. Which workspace a tab belongs to, and
// which workspace a window is showing, are stored as session values so they
// survive restarts and "reopen closed tab/window". Pinned tabs belong to every
// workspace and are never hidden.

const TAB_KEY = "workspace";
const WIN_KEY = "activeWorkspace";
const DEFAULT_COLOR = "#3b82f6";
const DEFAULT_STORE = "firefox-default";
// Firefox containers only come in these colours; map our palette onto them.
const CONTAINER_COLORS = {
  "#3b82f6": "blue", "#8b5cf6": "purple", "#db2777": "pink", "#dc2626": "red", "#ea580c": "orange",
  "#b45309": "yellow", "#16a34a": "green", "#0d9488": "turquoise", "#6b7280": "toolbar",
};

let workspaces = [];
const tabWs = new Map(); // tabId -> workspace id
const winActive = new Map(); // windowId -> workspace id
const lastTab = new Map(); // `${windowId}:${workspaceId}` -> tabId last active there
// New tabs in a workspace with its own container that Firefox opened in the
// default container; their first page load is redirected into the container.
const pending = new Set();
// Tabs that were just created and not yet classified by the queue; a page load
// can start before that happens, so the request handler waits for it.
const undecided = new Set();
let lastActiveWs;

// Memory saving: tabs of workspaces you have been away from are unloaded.
const DEFAULT_SETTINGS = { unloadMinutes: 15 }; // 0 = never
let settings = { ...DEFAULT_SETTINGS };
const startedAt = Date.now();
const leftAt = new Map(); // `${windowId}:${workspaceId}` -> when the window left it // workspace of the most recently used window, inherited by new windows

const exists = (id) => workspaces.some((w) => w.id === id);
const byId = (id) => workspaces.find((w) => w.id === id);
const cleanName = (name) => String(name ?? "").trim().slice(0, 40) || "Untitled";

// Every event and message runs through one queue so handlers never interleave.
let queue = Promise.resolve();
function enqueue(fn) {
  const run = queue.then(fn);
  queue = run.catch((e) => console.error("[spaces]", e));
  return run;
}

async function assign(tabId, wsId) {
  tabWs.set(tabId, wsId);
  await browser.sessions.setTabValue(tabId, TAB_KEY, wsId).catch(() => {});
}

async function setActive(windowId, wsId) {
  const prev = winActive.get(windowId);
  if (prev && prev !== wsId) leftAt.set(`${windowId}:${prev}`, Date.now());
  leftAt.delete(`${windowId}:${wsId}`);
  winActive.set(windowId, wsId);
  lastActiveWs = wsId;
  await browser.sessions.setWindowValue(windowId, WIN_KEY, wsId).catch(() => {});
}

// Start tracking a window if we are not already. Returns false for windows we
// do not manage (popups, devtools, windows that are already gone).
async function ensureWindow(windowId) {
  if (winActive.has(windowId)) return true;
  let win;
  try {
    win = await browser.windows.get(windowId, { populate: true });
  } catch {
    return false;
  }
  if (win.type !== "normal") return false;

  const saved = await Promise.all(
    win.tabs.map((t) => browser.sessions.getTabValue(t.id, TAB_KEY).catch(() => undefined))
  );
  let active = await browser.sessions.getWindowValue(windowId, WIN_KEY).catch(() => undefined);
  if (!exists(active)) {
    const i = win.tabs.findIndex((t) => t.active);
    if (i >= 0 && !win.tabs[i].pinned && exists(saved[i])) active = saved[i];
    else active = exists(lastActiveWs) ? lastActiveWs : workspaces[0].id;
  }
  await setActive(windowId, active);
  for (let i = 0; i < win.tabs.length; i++) {
    if (exists(saved[i])) {
      tabWs.set(win.tabs[i].id, saved[i]);
    } else {
      await assign(win.tabs[i].id, active);
      await maybeContain(win.tabs[i]);
    }
  }
  await render(windowId);
  await reconcile(windowId);
  return true;
}

// Show the active workspace's tabs, hide everything else.
async function render(windowId) {
  const active = winActive.get(windowId);
  let tabs;
  try {
    tabs = await browser.tabs.query({ windowId });
  } catch {
    return;
  }
  const show = [];
  const hide = [];
  for (const t of tabs) {
    const mine = t.pinned || !tabWs.has(t.id) || tabWs.get(t.id) === active;
    if (mine && t.hidden) show.push(t.id);
    if (!mine && !t.hidden && !t.active) hide.push(t.id);
  }
  if (show.length) await browser.tabs.show(show).catch(() => {});
  if (hide.length) await browser.tabs.hide(hide).catch(() => {});
  updateChrome(windowId);
}

// If the selected tab belongs to another workspace (address-bar "switch to
// tab", reopened tab, ...), the window follows it there.
async function reconcile(windowId) {
  if (!winActive.has(windowId)) return;
  const [cur] = await browser.tabs.query({ windowId, active: true }).catch(() => []);
  if (!cur || cur.pinned) return;
  const ws = tabWs.get(cur.id);
  if (!ws) return;
  if (ws !== winActive.get(windowId)) {
    await setActive(windowId, ws);
    await render(windowId);
  }
  lastTab.set(`${windowId}:${ws}`, cur.id);
}

// ---- unloading tabs of workspaces that are not in use ----

// Unloaded tabs stay where they are and reload when selected. A tab is left
// alone while it plays audio or uses the camera, microphone or screen, and
// until both its workspace and the tab itself have been idle long enough.
async function sweep() {
  if (!(settings.unloadMinutes > 0)) return;
  const cutoff = Date.now() - settings.unloadMinutes * 60_000;
  for (const [windowId, active] of [...winActive]) {
    const tabs = await browser.tabs.query({ windowId, discarded: false }).catch(() => []);
    const ids = tabs
      .filter((t) => {
        const ws = tabWs.get(t.id);
        if (!ws || ws === active || t.pinned || t.active || t.audible) return false;
        const sharing = t.sharingState;
        if (sharing && (sharing.camera || sharing.microphone || sharing.screen)) return false;
        const idleSince = Math.max(leftAt.get(`${windowId}:${ws}`) ?? startedAt, t.lastAccessed ?? 0);
        return idleSince <= cutoff;
      })
      .map((t) => t.id);
    if (ids.length) await browser.tabs.discard(ids).catch(() => {});
  }
}
setInterval(() => enqueue(sweep), 60_000);

// ---- containers: a workspace can keep its own logins ----

function newTab(windowId, wsId, extra = {}) {
  const cookieStoreId = byId(wsId)?.containerId;
  return browser.tabs
    .create({ windowId, active: true, ...extra, ...(cookieStoreId ? { cookieStoreId } : {}) })
    .catch(() => browser.tabs.create({ windowId, active: true, ...extra }));
}

// Only tabs the user opened fresh (Cmd+T, a bookmark, a link from another app)
// are moved into the container. Tabs opened from another tab already inherit
// that tab's container, and restored or moved tabs keep the one they had.
async function maybeContain(tab) {
  const ws = byId(tabWs.get(tab.id));
  if (!ws?.containerId || tab.cookieStoreId !== DEFAULT_STORE) return;
  if (tab.openerTabId != null || tab.pinned || tab.incognito) return;
  if (tab.url === "about:newtab" || tab.url === "about:home") await replaceTab(tab.id, ws);
  else pending.add(tab.id);
}

// Reopen a tab inside the workspace's container. Returns false if that failed.
async function replaceTab(tabId, ws, url) {
  pending.delete(tabId);
  try {
    const old = await browser.tabs.get(tabId);
    const created = await browser.tabs.create({
      windowId: old.windowId,
      index: old.index,
      active: old.active,
      cookieStoreId: ws.containerId,
      ...(url ? { url } : {}),
    });
    await assign(created.id, ws.id);
    await browser.tabs.remove(tabId);
    return true;
  } catch (e) {
    console.error("[spaces] could not open tab in container", e);
    return false;
  }
}

// Stop a fresh tab's first page load before anything is sent with the default
// logins, and reopen it in the container instead.
browser.webRequest.onBeforeRequest.addListener(
  async (details) => {
    const id = details.tabId;
    if (!pending.has(id) && !undecided.has(id)) return {};
    // Queued behind the tab's onCreated handler, so by now it is classified.
    const moved = await enqueue(async () => {
      if (!pending.delete(id)) return false;
      const ws = byId(tabWs.get(id));
      if (details.method !== "GET" || !ws?.containerId) return false;
      return replaceTab(id, ws, details.url);
    }).catch(() => false);
    return moved ? { cancel: true } : {};
  },
  { urls: ["<all_urls>"], types: ["main_frame"] },
  ["blocking"]
);

browser.contextualIdentities.onRemoved.addListener(({ contextualIdentity }) =>
  enqueue(async () => {
    const affected = workspaces.filter((w) => w.containerId === contextualIdentity.cookieStoreId);
    if (!affected.length) return;
    for (const ws of affected) delete ws.containerId;
    await save();
  })
);

const byRecent = (a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0);

async function switchTo(windowId, wsId) {
  if (!exists(wsId) || !(await ensureWindow(windowId))) return;
  if (winActive.get(windowId) === wsId) return;
  const tabs = await browser.tabs.query({ windowId });
  const cur = tabs.find((t) => t.active);
  await setActive(windowId, wsId);
  // A pinned tab is part of every workspace, so it can stay selected.
  if (cur && !cur.pinned) {
    const mine = tabs.filter((t) => !t.pinned && tabWs.get(t.id) === wsId);
    const target =
      mine.find((t) => t.id === lastTab.get(`${windowId}:${wsId}`)) ?? mine.sort(byRecent)[0];
    if (target) {
      if (target.hidden) await browser.tabs.show(target.id);
      await browser.tabs.update(target.id, { active: true });
    } else {
      const created = await newTab(windowId, wsId);
      await assign(created.id, wsId);
    }
  }
  await render(windowId);
}

async function moveTabs(windowId, wsId, tabIds) {
  if (!exists(wsId) || !(await ensureWindow(windowId))) return;
  const active = winActive.get(windowId);
  const tabs = await browser.tabs.query({ windowId });
  const ids = new Set(tabIds ?? tabs.filter((t) => t.highlighted).map((t) => t.id));
  const moving = tabs.filter((t) => ids.has(t.id) && !t.pinned);
  for (const t of moving) await assign(t.id, wsId);

  const movedActive = moving.find((t) => t.active);
  if (movedActive && wsId !== active) {
    lastTab.set(`${windowId}:${wsId}`, movedActive.id);
    const rest = tabs
      .filter((t) => !t.pinned && !ids.has(t.id) && tabWs.get(t.id) === active)
      .sort(byRecent);
    if (rest[0]) {
      await browser.tabs.update(rest[0].id, { active: true });
    } else {
      const created = await newTab(windowId, active);
      await assign(created.id, active);
    }
  }
  await render(windowId);
}

// ---- toolbar button, window title, tab context menu ----

function iconFor(ws) {
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = ws.color || DEFAULT_COLOR;
  ctx.beginPath();
  ctx.roundRect(4, 4, size - 8, size - 8, 16);
  ctx.fill();
  ctx.fillStyle = "#fff";
  ctx.font = "bold 38px system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText((Array.from(ws.name)[0] ?? "").toUpperCase(), size / 2, size / 2 + 3);
  return ctx.getImageData(0, 0, size, size);
}

function updateChrome(windowId) {
  const ws = byId(winActive.get(windowId));
  if (!ws) return;
  const quiet = () => {};
  browser.browserAction.setIcon({ windowId, imageData: { 64: iconFor(ws) } }).catch(quiet);
  browser.browserAction.setTitle({ windowId, title: `Workspace: ${ws.name}` }).catch(quiet);
  browser.windows.update(windowId, { titlePreface: `${ws.name} — ` }).catch(quiet);
}

async function rebuildMenus() {
  await browser.menus.removeAll();
  browser.menus.create({ id: "move", title: "Move to Workspace", contexts: ["tab"] });
  for (const ws of workspaces) {
    browser.menus.create({ id: `ws:${ws.id}`, parentId: "move", title: ws.name, contexts: ["tab"] });
  }
}

async function save() {
  await browser.storage.local.set({ workspaces });
  await rebuildMenus();
  for (const windowId of winActive.keys()) updateChrome(windowId);
}

// ---- messages from the popup ----

const api = {
  async state({ windowId }) {
    await ensureWindow(windowId);
    const counts = {};
    for (const t of await browser.tabs.query({ windowId })) {
      if (t.pinned) continue;
      const ws = tabWs.get(t.id);
      counts[ws] = (counts[ws] || 0) + 1;
    }
    const containers = await browser.contextualIdentities.query({}).catch(() => []);
    return {
      containers: containers.map((c) => ({ id: c.cookieStoreId, name: c.name })),
      settings,
      active: winActive.get(windowId),
      workspaces: workspaces.map((w) => ({ ...w, count: counts[w.id] || 0 })),
    };
  },

  switch: ({ windowId, id }) => switchTo(windowId, id),

  async setSettings({ settings: changes }) {
    const minutes = Number(changes?.unloadMinutes);
    if (Number.isFinite(minutes) && minutes >= 0) settings.unloadMinutes = minutes;
    await browser.storage.local.set({ settings });
  },

  sweep,

  moveTabs: ({ windowId, id, tabIds }) => moveTabs(windowId, id, tabIds),

  async create({ windowId, name, color }) {
    const ws = { id: crypto.randomUUID(), name: cleanName(name), color: color || DEFAULT_COLOR };
    workspaces.push(ws);
    await save();
    await switchTo(windowId, ws.id);
    return ws;
  },

  // container: "none" shares the default logins, "new" creates a container
  // named after the workspace, anything else is an existing container's id.
  async update({ id, name, color, container }) {
    const ws = byId(id);
    if (!ws) return;
    if (name !== undefined) ws.name = cleanName(name);
    if (color) ws.color = color;
    if (container === "none") {
      delete ws.containerId;
    } else if (container === "new") {
      const created = await browser.contextualIdentities.create({
        name: ws.name,
        color: CONTAINER_COLORS[ws.color] ?? "blue",
        icon: "circle",
      });
      ws.containerId = created.cookieStoreId;
    } else if (container) {
      await browser.contextualIdentities.get(container);
      ws.containerId = container;
    }
    await save();
  },

  // Deleting a workspace never closes tabs: they move to the neighbouring one.
  async remove({ id }) {
    const i = workspaces.findIndex((w) => w.id === id);
    if (i < 0 || workspaces.length < 2) return;
    const fallback = workspaces[i === 0 ? 1 : i - 1].id;
    workspaces.splice(i, 1);
    for (const [tabId, ws] of [...tabWs]) if (ws === id) await assign(tabId, fallback);
    for (const [windowId, ws] of [...winActive]) {
      if (ws === id) await setActive(windowId, fallback);
      await render(windowId);
    }
    if (lastActiveWs === id) lastActiveWs = fallback;
    await save();
  },
};

browser.runtime.onMessage.addListener((msg) => {
  if (msg && api[msg.type]) return enqueue(() => api[msg.type](msg));
});

// ---- browser events ----

browser.tabs.onCreated.addListener((tab) => {
  if (tab.cookieStoreId === DEFAULT_STORE) undecided.add(tab.id);
  return enqueue(async () => {
    // A window we were not tracking yet is adopted whole, this tab included.
    const known = winActive.has(tab.windowId);
    if (!(await ensureWindow(tab.windowId))) return;
    if (known && !tabWs.has(tab.id)) {
      // Reopened and session-restored tabs come back with their workspace.
      const saved = await browser.sessions.getTabValue(tab.id, TAB_KEY).catch(() => undefined);
      if (exists(saved)) {
        tabWs.set(tab.id, saved);
      } else {
        await assign(tab.id, winActive.get(tab.windowId));
        await maybeContain(tab);
      }
    }
    await reconcile(tab.windowId);
    await render(tab.windowId);
  }).finally(() => undecided.delete(tab.id));
});

browser.tabs.onActivated.addListener(({ windowId }) => enqueue(() => reconcile(windowId)));

browser.tabs.onRemoved.addListener((tabId) =>
  enqueue(() => {
    tabWs.delete(tabId);
    pending.delete(tabId);
  })
);

// A waiting tab that turns out to be the new-tab page is swapped right away.
browser.tabs.onUpdated.addListener(
  (tabId, change) => {
    if (!pending.has(tabId) || (change.url !== "about:newtab" && change.url !== "about:home")) return;
    enqueue(async () => {
      const ws = byId(tabWs.get(tabId));
      if (pending.has(tabId) && ws?.containerId) await replaceTab(tabId, ws);
    });
  },
  { properties: ["url"] }
);

// A tab dragged into another window joins the workspace that window is showing.
browser.tabs.onAttached.addListener((tabId, { newWindowId }) =>
  enqueue(async () => {
    const known = winActive.has(newWindowId);
    if (!(await ensureWindow(newWindowId))) return;
    if (known) await assign(tabId, winActive.get(newWindowId));
    await render(newWindowId);
  })
);

// An unpinned tab lands in the workspace the user is looking at.
browser.tabs.onUpdated.addListener(
  (tabId, change, tab) =>
    enqueue(async () => {
      if (!(await ensureWindow(tab.windowId))) return;
      if (change.pinned === false) await assign(tabId, winActive.get(tab.windowId));
      await render(tab.windowId);
    }),
  { properties: ["pinned"] }
);

browser.windows.onCreated.addListener((win) => enqueue(() => ensureWindow(win.id)));

browser.windows.onRemoved.addListener((windowId) =>
  enqueue(() => {
    winActive.delete(windowId);
    for (const key of [...lastTab.keys()]) if (key.startsWith(`${windowId}:`)) lastTab.delete(key);
  })
);

browser.windows.onFocusChanged.addListener((windowId) =>
  enqueue(() => {
    if (winActive.has(windowId)) lastActiveWs = winActive.get(windowId);
  })
);

browser.menus.onClicked.addListener((info, tab) =>
  enqueue(async () => {
    if (!tab || !String(info.menuItemId).startsWith("ws:")) return;
    const wsId = String(info.menuItemId).slice(3);
    // Right-clicking inside a multi-selection moves the whole selection.
    let tabIds = [tab.id];
    if (tab.highlighted) {
      const selected = await browser.tabs.query({ windowId: tab.windowId, highlighted: true });
      tabIds = selected.map((t) => t.id);
    }
    await moveTabs(tab.windowId, wsId, tabIds);
  })
);

browser.commands.onCommand.addListener((command) =>
  enqueue(async () => {
    const win = await browser.windows.getLastFocused();
    if (!(await ensureWindow(win.id))) return;
    const n = workspaces.length;
    const i = workspaces.findIndex((w) => w.id === winActive.get(win.id));
    let target;
    if (command === "next-workspace") target = workspaces[(i + 1) % n];
    else if (command === "prev-workspace") target = workspaces[(i - 1 + n) % n];
    else {
      const m = /^workspace-(\d)$/.exec(command);
      if (m) target = workspaces[Number(m[1]) - 1];
    }
    if (target) await switchTo(win.id, target.id);
  })
);

// ---- startup ----

enqueue(async () => {
  const stored = await browser.storage.local.get(["workspaces", "settings"]);
  settings = { ...DEFAULT_SETTINGS, ...stored.settings };
  workspaces = Array.isArray(stored.workspaces) ? stored.workspaces : [];
  if (!workspaces.length) {
    workspaces = [{ id: crypto.randomUUID(), name: "Personal", color: DEFAULT_COLOR }];
    await browser.storage.local.set({ workspaces });
  }
  await rebuildMenus();
  const focused = await browser.windows.getLastFocused().catch(() => null);
  const wins = await browser.windows.getAll({ windowTypes: ["normal"] });
  // Adopt the focused window last so new windows inherit its workspace.
  wins.sort((a, b) => (a.id === focused?.id) - (b.id === focused?.id));
  for (const w of wins) await ensureWindow(w.id);
});
