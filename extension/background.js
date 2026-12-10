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
const DEFAULT_SETTINGS = { unloadMinutes: 15, tint: true, sync: true }; // unloadMinutes 0 = never
let settings = { ...DEFAULT_SETTINGS };
const startedAt = Date.now();
const leftAt = new Map(); // `${windowId}:${workspaceId}` -> when the window left it // workspace of the most recently used window, inherited by new windows

const exists = (id) => workspaces.some((w) => w.id === id);
const byId = (id) => workspaces.find((w) => w.id === id);
const label = (ws) => (ws.icon ? `${ws.icon} ${ws.name}` : ws.name);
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

// Open a URL in a workspace without leaving the current one. The tab gets the
// target workspace's logins and is waiting there on the next visit.
async function openInWorkspace(windowId, wsId, url) {
  if (!exists(wsId) || !(await ensureWindow(windowId))) return;
  const created = await newTab(windowId, wsId, { url, active: false });
  await assign(created.id, wsId);
  if (winActive.get(windowId) !== wsId) lastTab.set(`${windowId}:${wsId}`, created.id);
  await render(windowId);
}

// ---- sync: workspace setup follows the user's Firefox account ----

// Synced: names, colours, icons, order, which container a
// workspace uses (by name) and the settings. Not synced: tabs and logins.
// Each workspace is one record, and the newest edit of a record wins.
const SYNC_WS = "ws:";
const TOMBSTONE_DAYS = 90;
let syncMeta = { orderAt: 0, settingsAt: 0, deleted: {} }; // deleted: sync id -> when
let remoteCache = {}; // what storage.sync held when last read or written

// JSON with sorted keys, so two equal records always compare equal.
function canon(value) {
  if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canon(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

// Fold what other devices wrote into the local state. Returns true if
// anything changed here.
async function mergeRemote(remote) {
  let changed = false;
  const meta = remote.meta && typeof remote.meta === "object" ? remote.meta : {};

  for (const [sid, at] of Object.entries(meta.deleted ?? {})) {
    if (typeof at === "number" && at > (syncMeta.deleted[sid] ?? 0)) {
      syncMeta.deleted[sid] = at;
      changed = true;
    }
  }

  let containers = null;
  for (const [key, r] of Object.entries(remote)) {
    if (!key.startsWith(SYNC_WS) || !r || typeof r.sid !== "string" || typeof r.name !== "string") continue;
    const at = Number(r.updatedAt) || 0;
    if ((syncMeta.deleted[r.sid] ?? 0) >= at && syncMeta.deleted[r.sid] !== undefined) continue;
    let ws = workspaces.find((w) => w.sid === r.sid);
    if (!ws) {
      // The same workspace set up separately on two devices is joined by name
      // rather than duplicated.
      ws = workspaces.find((w) => !w.sid && w.name.toLowerCase() === r.name.toLowerCase());
      if (ws) {
        ws.sid = r.sid;
      } else {
        ws = { id: crypto.randomUUID(), sid: r.sid, name: cleanName(r.name), color: DEFAULT_COLOR, updatedAt: -1 };
        workspaces.push(ws);
      }
      changed = true;
    }
    if (at <= (ws.updatedAt ?? 0)) continue;
    ws.name = cleanName(r.name);
    if (/^#[0-9a-f]{6}$/i.test(r.color)) ws.color = r.color;
    if (r.icon) ws.icon = Array.from(String(r.icon)).slice(0, 4).join("");
    else delete ws.icon;
    if (r.container) {
      // Containers are per device: use the one with the same name, or make it.
      containers ??= await browser.contextualIdentities.query({}).catch(() => []);
      let c = containers.find((x) => x.name === r.container);
      if (!c) {
        c = await browser.contextualIdentities
          .create({ name: String(r.container).slice(0, 40), color: CONTAINER_COLORS[ws.color] ?? "blue", icon: "circle" })
          .catch(() => null);
        if (c) containers.push(c);
      }
      if (c) ws.containerId = c.cookieStoreId;
    } else {
      delete ws.containerId;
    }
    ws.updatedAt = at;
    changed = true;
  }

  // Workspaces deleted on another device go here too; their tabs are kept.
  for (const ws of [...workspaces]) {
    if (ws.sid && (syncMeta.deleted[ws.sid] ?? -1) > (ws.updatedAt ?? 0) && workspaces.length > 1) {
      await removeWorkspace(ws.id);
      changed = true;
    }
  }

  if ((Number(meta.orderAt) || 0) > syncMeta.orderAt && Array.isArray(meta.order)) {
    const at = (ws) => {
      const i = meta.order.indexOf(ws.sid);
      return i < 0 ? Infinity : i;
    };
    workspaces = workspaces
      .map((ws, i) => ({ ws, i }))
      .sort((a, b) => at(a.ws) - at(b.ws) || a.i - b.i)
      .map((x) => x.ws);
    syncMeta.orderAt = Number(meta.orderAt);
    changed = true;
  }

  if ((Number(meta.settingsAt) || 0) > syncMeta.settingsAt && meta.settings) {
    const minutes = Number(meta.settings.unloadMinutes);
    if (Number.isFinite(minutes) && minutes >= 0) settings.unloadMinutes = minutes;
    if (typeof meta.settings.tint === "boolean") settings.tint = meta.settings.tint;
    syncMeta.settingsAt = Number(meta.settingsAt);
    changed = true;
  }
  return changed;
}

// Upload whatever differs from what storage.sync already holds.
async function pushSync() {
  const containers = await browser.contextualIdentities.query({}).catch(() => []);
  const containerName = new Map(containers.map((c) => [c.cookieStoreId, c.name]));
  const cutoff = Date.now() - TOMBSTONE_DAYS * 86_400_000;
  for (const [sid, at] of Object.entries(syncMeta.deleted)) if (at < cutoff) delete syncMeta.deleted[sid];

  const want = {};
  for (const ws of workspaces) {
    ws.sid ??= crypto.randomUUID();
    want[SYNC_WS + ws.sid] = {
      sid: ws.sid,
      name: ws.name,
      color: ws.color,
      icon: ws.icon ?? null,
      container: containerName.get(ws.containerId) ?? null,
      updatedAt: ws.updatedAt ?? 0,
    };
  }
  want.meta = {
    order: workspaces.map((ws) => ws.sid),
    orderAt: syncMeta.orderAt,
    settings: { unloadMinutes: settings.unloadMinutes, tint: settings.tint },
    settingsAt: syncMeta.settingsAt,
    deleted: syncMeta.deleted,
  };

  const changed = {};
  for (const [key, value] of Object.entries(want)) {
    if (remoteCache[key] !== canon(value)) changed[key] = value;
  }
  const gone = Object.keys(remoteCache).filter(
    (key) => key.startsWith(SYNC_WS) && !(key in want) && syncMeta.deleted[key.slice(SYNC_WS.length)] !== undefined
  );
  if (Object.keys(changed).length) await browser.storage.sync.set(changed);
  if (gone.length) await browser.storage.sync.remove(gone);
  for (const [key, value] of Object.entries(changed)) remoteCache[key] = canon(value);
  for (const key of gone) delete remoteCache[key];
}

// One round: read what other devices wrote, merge it, upload what is newer here.
async function syncCycle() {
  if (!settings.sync) return;
  try {
    const remote = await browser.storage.sync.get(null);
    remoteCache = Object.fromEntries(Object.entries(remote).map(([k, v]) => [k, canon(v)]));
    if (await mergeRemote(remote)) {
      await saveLocal();
      for (const windowId of winActive.keys()) await render(windowId);
    }
    await pushSync();
    await browser.storage.local.set({ workspaces, syncMeta });
  } catch (e) {
    console.error("[spaces] sync", e);
  }
}

browser.storage.onChanged.addListener((_changes, area) => {
  if (area === "sync") enqueue(syncCycle);
});

async function removeWorkspace(id) {
  const i = workspaces.findIndex((w) => w.id === id);
  if (i < 0 || workspaces.length < 2) return false;
  const fallback = workspaces[i === 0 ? 1 : i - 1].id;
  workspaces.splice(i, 1);
  for (const [tabId, ws] of [...tabWs]) if (ws === id) await assign(tabId, fallback);
  for (const [windowId, ws] of [...winActive]) {
    if (ws === id) await setActive(windowId, fallback);
    await render(windowId);
  }
  if (lastActiveWs === id) lastActiveWs = fallback;
  return true;
}

// ---- the switcher as a Spotlight-style panel over the page ----

// A page can find out the panel's address once it has been shown there, so the
// panel only works when it presents the one-time token issued for that tab.
const overlayTokens = new Map(); // tabId -> token not yet used
const overlayReady = new Set(); // tabs whose panel has loaded

// Firefox refuses extension scripts on its own pages and on these sites.
const RESTRICTED_HOSTS = new Set([
  "accounts-static.cdn.mozilla.net", "accounts.firefox.com", "addons.cdn.mozilla.net",
  "addons.mozilla.org", "api.accounts.firefox.com", "content.cdn.mozilla.net",
  "discovery.addons.mozilla.org", "oauth.accounts.firefox.com", "profile.accounts.firefox.com",
  "support.mozilla.org", "sync.services.mozilla.com",
]);

function injectable(url) {
  try {
    const u = new URL(url);
    return /^(https?|file):$/.test(u.protocol) && !RESTRICTED_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

// Show the panel in a tab, or hide it if it is already there.
async function toggleOverlay(tabId) {
  await browser.tabs.executeScript(tabId, { file: "/overlay.js", runAt: "document_start" });
  const token = crypto.randomUUID();
  overlayTokens.set(tabId, token);
  overlayReady.delete(tabId);
  const res = await browser.tabs.sendMessage(tabId, {
    type: "spaces-overlay-toggle",
    url: browser.runtime.getURL(`popup/popup.html#overlay=${token}`),
  });
  if (!res?.open) overlayTokens.delete(tabId);
  return Boolean(res?.open);
}

// The toolbar popup can only be opened while the key press is being handled,
// so where the panel cannot be shown that has to be decided without waiting.
function openSwitcher(tab) {
  const popup = () => browser.browserAction.openPopup().catch(() => {});
  if (!tab || !injectable(tab.url)) return popup();
  return toggleOverlay(tab.id).catch(popup);
}

// ---- toolbar button, window title, context menus ----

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
  ctx.font = ws.icon ? "34px system-ui, sans-serif" : "bold 38px system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(ws.icon || (Array.from(ws.name)[0] ?? "").toUpperCase(), size / 2, size / 2 + 3);
  return ctx.getImageData(0, 0, size, size);
}

// ---- window tint: the browser window takes on the workspace's colour ----

const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");

function hexToHsl(hex) {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (!d) return [0, 0, l * 100];
  const s = d / (1 - Math.abs(2 * l - 1));
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  return [h < 0 ? h + 360 : h, s * 100, l * 100];
}

function hslToHex(h, s, l) {
  s /= 100;
  l /= 100;
  const a = s * Math.min(l, 1 - l);
  const channel = (n) => {
    const k = (n + h / 30) % 12;
    const v = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(v * 255).toString(16).padStart(2, "0");
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}

// A quiet theme in the workspace's hue: the colour identifies the workspace
// without competing with page content. Grey workspaces stay neutral.
function themeFor(ws, dark) {
  const [h, sat] = hexToHsl(ws.color || DEFAULT_COLOR);
  const k = Math.min(1, sat / 60);
  const c = (s, l) => hslToHex(h, s * k, l);
  const colors = dark
    ? {
        frame: c(42, 11),
        frame_inactive: c(30, 13),
        tab_background_text: "#f4f4f7",
        tab_selected: c(38, 22),
        tab_line: c(75, 62),
        toolbar: c(38, 19),
        toolbar_text: "#f7f7fa",
        icons: c(45, 86),
        toolbar_field: c(40, 12),
        toolbar_field_text: "#fbfbfe",
        toolbar_field_border: c(35, 27),
        toolbar_field_focus: c(40, 9),
        toolbar_bottom_separator: c(35, 24),
        popup: c(28, 17),
        popup_text: "#fbfbfe",
        popup_border: c(30, 29),
        sidebar: c(40, 13),
        sidebar_text: "#f4f4f7",
        sidebar_border: c(32, 21),
        ntp_background: c(38, 10),
        ntp_text: "#f4f4f7",
      }
    : {
        frame: c(62, 87),
        frame_inactive: c(40, 90),
        tab_background_text: "#1c1b22",
        tab_selected: c(70, 97),
        tab_line: c(75, 50),
        toolbar: c(70, 96),
        toolbar_text: "#1c1b22",
        icons: c(45, 28),
        toolbar_field: "#ffffff",
        toolbar_field_text: "#15141a",
        toolbar_field_border: c(50, 80),
        toolbar_field_focus: "#ffffff",
        toolbar_bottom_separator: c(50, 84),
        popup: "#ffffff",
        popup_text: "#15141a",
        popup_border: c(40, 82),
        sidebar: c(60, 92),
        sidebar_text: "#1c1b22",
        sidebar_border: c(45, 84),
        ntp_background: c(65, 95),
        ntp_text: "#1c1b22",
      };
  // "system" keeps light/dark following the OS rather than this theme, so
  // darkQuery above stays a reliable signal.
  return { colors, properties: { color_scheme: "system", content_color_scheme: "system" } };
}

function applyTheme(windowId) {
  const ws = byId(winActive.get(windowId));
  const done = settings.tint && ws
    ? browser.theme.update(windowId, themeFor(ws, darkQuery.matches))
    : browser.theme.reset(windowId);
  return Promise.resolve(done).catch((e) => console.error("[spaces] theme", e));
}

darkQuery.addEventListener("change", () => {
  for (const windowId of winActive.keys()) applyTheme(windowId);
});

function updateChrome(windowId) {
  const ws = byId(winActive.get(windowId));
  if (!ws) return;
  const quiet = () => {};
  browser.browserAction.setIcon({ windowId, imageData: { 64: iconFor(ws) } }).catch(quiet);
  browser.browserAction.setTitle({ windowId, title: `Workspace: ${ws.name}` }).catch(quiet);
  browser.windows.update(windowId, { titlePreface: `${ws.name} — ` }).catch(quiet);
  applyTheme(windowId);
}

async function rebuildMenus() {
  await browser.menus.removeAll();
  browser.menus.create({ id: "move", title: "Move to Workspace", contexts: ["tab"] });
  for (const ws of workspaces) {
    browser.menus.create({ id: `ws:${ws.id}`, parentId: "move", title: label(ws), contexts: ["tab"] });
  }
  browser.menus.create({ id: "open", title: "Open Link in Workspace", contexts: ["link"] });
  for (const ws of workspaces) {
    browser.menus.create({ id: `open:${ws.id}`, parentId: "open", title: label(ws), contexts: ["link"] });
  }
}

async function saveLocal() {
  await browser.storage.local.set({ workspaces, settings, syncMeta });
  await rebuildMenus();
  for (const windowId of winActive.keys()) updateChrome(windowId);
}

async function save() {
  await saveLocal();
  await syncCycle();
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

  toggleOverlay: ({ tabId }) => toggleOverlay(tabId),

  overlayState: ({ tabId }) => overlayReady.has(tabId),

  overlayHello({ token }, sender) {
    const tabId = sender.tab?.id;
    if (tabId == null || !token || overlayTokens.get(tabId) !== token) return false;
    overlayTokens.delete(tabId);
    overlayReady.add(tabId);
    // Framed in a web page the panel cannot ask Firefox which window it is in.
    return { windowId: sender.tab.windowId };
  },

  commands: () => browser.commands.getAll(),

  async closeOverlay(_msg, sender) {
    if (sender.tab?.id == null) return;
    overlayReady.delete(sender.tab.id);
    await browser.tabs.sendMessage(sender.tab.id, { type: "spaces-overlay-close" }).catch(() => {});
  },

  open: ({ windowId, id, url }) => openInWorkspace(windowId, id, url),

  // Every tab of the window, whatever workspace it is in, for the tab search.
  async tabs({ windowId }) {
    await ensureWindow(windowId);
    const tabs = await browser.tabs.query({ windowId });
    return tabs.map((t) => ({
      id: t.id,
      title: t.title,
      url: t.url,
      favIconUrl: t.favIconUrl,
      pinned: t.pinned,
      active: t.active,
      lastAccessed: t.lastAccessed,
      ws: t.pinned ? null : tabWs.get(t.id),
    }));
  },

  // Select a tab; the window follows it into its workspace.
  async goto({ windowId, tabId }) {
    await browser.tabs.update(tabId, { active: true });
    await reconcile(windowId);
    await render(windowId);
  },

  async setSettings({ settings: changes }) {
    const minutes = Number(changes?.unloadMinutes);
    if (Number.isFinite(minutes) && minutes >= 0) settings.unloadMinutes = minutes;
    if (typeof changes?.tint === "boolean") settings.tint = changes.tint;
    if (changes?.unloadMinutes !== undefined || changes?.tint !== undefined) syncMeta.settingsAt = Date.now();
    if (typeof changes?.sync === "boolean") settings.sync = changes.sync;
    await save();
    await Promise.all([...winActive.keys()].map(applyTheme));
  },

  sweep,

  moveTabs: ({ windowId, id, tabIds }) => moveTabs(windowId, id, tabIds),

  async create({ windowId, name, color }) {
    const ws = {
      id: crypto.randomUUID(),
      name: cleanName(name),
      color: color || DEFAULT_COLOR,
      updatedAt: Date.now(),
    };
    workspaces.push(ws);
    syncMeta.orderAt = Date.now();
    await save();
    await switchTo(windowId, ws.id);
    return ws;
  },

  // container: "none" shares the default logins, "new" creates a container
  // named after the workspace, anything else is an existing container's id.
  // icon: an emoji shown instead of the workspace's initial; "" clears it.
  async update({ id, name, color, icon, container }) {
    const ws = byId(id);
    if (!ws) return;
    if (name !== undefined) ws.name = cleanName(name);
    if (color) ws.color = color;
    if (icon !== undefined) {
      if (icon) ws.icon = Array.from(String(icon)).slice(0, 4).join("");
      else delete ws.icon;
    }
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
    ws.updatedAt = Date.now();
    await save();
  },

  // The order decides which number shortcut reaches which workspace.
  async reorder({ id, by }) {
    const from = workspaces.findIndex((w) => w.id === id);
    const to = from + by;
    if (from < 0 || to < 0 || to >= workspaces.length) return;
    workspaces.splice(to, 0, ...workspaces.splice(from, 1));
    syncMeta.orderAt = Date.now();
    await save();
  },

  // Deleting a workspace never closes tabs: they move to the neighbouring one.
  async remove({ id }) {
    const ws = byId(id);
    if (!ws || !(await removeWorkspace(id))) return;
    // Remembered so other devices delete it too instead of bringing it back.
    // Dated after the workspace's last edit even if another device's clock
    // runs ahead, or that edit would bring the workspace back.
    if (ws.sid) syncMeta.deleted[ws.sid] = Math.max(Date.now(), (ws.updatedAt ?? 0) + 1);
    syncMeta.orderAt = Date.now();
    await save();
  },
};

browser.runtime.onMessage.addListener((msg, sender) => {
  if (msg && api[msg.type]) return enqueue(() => api[msg.type](msg, sender));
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
    overlayTokens.delete(tabId);
    overlayReady.delete(tabId);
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
    const item = String(info.menuItemId);
    if (!tab) return;
    if (item.startsWith("open:") && info.linkUrl) {
      await openInWorkspace(tab.windowId, item.slice(5), info.linkUrl);
      return;
    }
    if (!item.startsWith("ws:")) return;
    const wsId = item.slice(3);
    // Right-clicking inside a multi-selection moves the whole selection.
    let tabIds = [tab.id];
    if (tab.highlighted) {
      const selected = await browser.tabs.query({ windowId: tab.windowId, highlighted: true });
      tabIds = selected.map((t) => t.id);
    }
    await moveTabs(tab.windowId, wsId, tabIds);
  })
);

browser.commands.onCommand.addListener((command, tab) => {
  if (command === "open-switcher") return void openSwitcher(tab);
  return enqueue(async () => {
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
  });
});

// ---- startup ----

enqueue(async () => {
  const stored = await browser.storage.local.get(["workspaces", "settings", "syncMeta"]);
  settings = { ...DEFAULT_SETTINGS, ...stored.settings };
  syncMeta = { ...syncMeta, ...stored.syncMeta };
  syncMeta.deleted = { ...syncMeta.deleted };
  workspaces = Array.isArray(stored.workspaces) ? stored.workspaces : [];
  for (const ws of workspaces) delete ws.pins; // left over from a removed feature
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
  await syncCycle();
});
