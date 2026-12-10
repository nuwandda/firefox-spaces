// End-to-end test: loads the built extension into a headless Firefox with a
// throwaway profile and drives it through the same messages the popup sends.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { Builder } from "selenium-webdriver";
import firefox from "selenium-webdriver/firefox.js";

const ID = "spaces@browser-improvements.local";
const UUID = "5b1c7f0e-8f5a-4c1e-9d55-2f6f1f1d9a01";
const dist = resolve(import.meta.dirname, "../dist");
const zip = resolve(dist, readdirSync(dist).find((f) => f.endsWith(".zip")));

const options = new firefox.Options()
  .addArguments("-headless")
  .setPreference("extensions.webextensions.uuids", JSON.stringify({ [ID]: UUID }));
// Firefox only lets WebDriver open moz-extension:// pages with system access.
const service = new firefox.ServiceBuilder().addArguments("--allow-system-access");
const driver = await new Builder()
  .forBrowser("firefox")
  .setFirefoxOptions(options)
  .setFirefoxService(service)
  .build();

// Runs an async function inside the extension's popup page.
async function page(fn, ...args) {
  const res = await driver.executeAsyncScript(
    `const done = arguments[arguments.length - 1];
     const args = Array.from(arguments).slice(0, -1);
     (${fn})(...args).then((ok) => done({ ok }), (e) => done({ err: String(e) }));`,
    ...args
  );
  if (res.err) throw new Error(res.err);
  return res.ok;
}
const send = (type, data = {}) =>
  page(async (type, data) => {
    const windowId = (await browser.windows.getCurrent()).id;
    return browser.runtime.sendMessage({ type, windowId, ...data });
  }, type, data);
const tabs = () =>
  page(async () => {
    const all = await browser.tabs.query({ currentWindow: true });
    return Promise.all(
      all.map(async (t) => ({
        id: t.id,
        hidden: t.hidden,
        store: t.cookieStoreId,
        discarded: t.discarded,
        url: t.url,
        active: t.active,
        ws: await browser.sessions.getTabValue(t.id, "workspace"),
      }))
    );
  });
// A local site, so the test needs no network.
const server = createServer((req, res) => res.end("<title>site</title>hello")).listen(0);
const site = `http://localhost:${server.address().port}/page`;

const settle = () => new Promise((r) => setTimeout(r, 400));
const step = (name) => console.log(`ok - ${name}`);

try {
  await driver.installAddon(zip, true);
  await driver.get(`moz-extension://${UUID}/popup/popup.html`);
  await settle();

  let state = await send("state");
  assert.equal(state.workspaces.length, 1);
  assert.equal(state.workspaces[0].name, "Personal");
  const personal = state.workspaces[0].id;
  assert.equal(state.active, personal);
  step("starts with one default workspace");

  const commands = await page(() => browser.commands.getAll());
  assert.equal(commands.length, 12);
  for (const c of commands) assert.ok(c.shortcut, `no shortcut for ${c.name}`);
  step(`all 12 shortcuts registered (${commands.find((c) => c.name === "workspace-1").shortcut}, ...)`);

  await page(async () => {
    await browser.tabs.create({ url: "about:blank", active: false });
    await browser.tabs.create({ url: "about:blank", active: false });
  });
  await settle();
  let all = await tabs();
  const personalTabs = all.map((t) => t.id);
  assert.equal(all.length, 3);
  assert.ok(all.every((t) => t.ws === personal && !t.hidden));
  step("new tabs join the active workspace");

  const work = (await send("create", { name: "Work", color: "#16a34a" })).id;
  await settle();
  state = await send("state");
  assert.equal(state.active, work);
  all = await tabs();
  assert.equal(all.length, 4);
  for (const t of all) {
    if (personalTabs.includes(t.id)) assert.ok(t.hidden && t.ws === personal, "old tab should be hidden");
    else assert.ok(!t.hidden && t.active && t.ws === work, "new workspace gets a fresh active tab");
  }
  const workTab = all.find((t) => t.ws === work).id;
  step("creating a workspace switches to it and hides the other tabs");

  await send("switch", { id: personal });
  await settle();
  all = await tabs();
  assert.ok(all.find((t) => t.id === workTab).hidden);
  assert.ok(all.filter((t) => t.ws === personal).every((t) => !t.hidden));
  assert.ok(personalTabs.includes(all.find((t) => t.active).id));
  step("switching back restores the first workspace's tabs");

  // Selecting a hidden tab (as the address bar's "switch to tab" does)
  // makes the window follow it to its workspace.
  await page((id) => browser.tabs.update(id, { active: true }), workTab);
  await settle();
  state = await send("state");
  assert.equal(state.active, work);
  all = await tabs();
  assert.ok(all.filter((t) => t.ws === personal).every((t) => t.hidden));
  step("activating a tab from another workspace follows it there");

  // Move the only (active) Work tab to Personal: Work must get a replacement.
  await send("moveTabs", { id: personal, tabIds: [workTab] });
  await settle();
  state = await send("state");
  all = await tabs();
  assert.equal(state.active, work);
  assert.equal(all.find((t) => t.id === workTab).ws, personal);
  assert.ok(all.find((t) => t.id === workTab).hidden);
  const replacement = all.find((t) => t.active);
  assert.equal(replacement.ws, work);
  assert.notEqual(replacement.id, workTab);
  assert.equal(state.workspaces.find((w) => w.id === personal).count, 4);
  const countBeforeContainers = all.length;
  step("moving the active tab away leaves the workspace with a fresh tab");

  // Give Work its own container: fresh tabs there must open inside it.
  await send("update", { id: work, container: "new" });
  state = await send("state");
  const store = state.workspaces.find((w) => w.id === work).containerId;
  assert.ok(store && store !== "firefox-default");
  assert.ok(state.containers.some((c) => c.id === store && c.name === "Work"));
  step("a workspace can get its own container");

  let before = (await tabs()).length;
  await page(() => browser.tabs.create({}));
  await settle();
  all = await tabs();
  assert.equal(all.length, before + 1, "the default-container tab is replaced, not duplicated");
  let fresh = all.find((t) => t.active);
  assert.equal(fresh.store, store);
  assert.equal(fresh.ws, work);
  step("a new tab in that workspace opens in its container");

  await page((url) => browser.tabs.create({ url }), site);
  await settle();
  await settle();
  all = await tabs();
  assert.equal(all.length, before + 2);
  fresh = all.find((t) => t.active);
  assert.equal(fresh.url, site);
  assert.equal(fresh.store, store);
  assert.equal(fresh.ws, work);
  step("a URL opened in a fresh tab is redirected into the container");

  // Empty Work again, switch away and back: the fresh tab must be contained.
  await send("moveTabs", { id: personal, tabIds: all.filter((t) => t.ws === work).map((t) => t.id) });
  await settle();
  all = await tabs();
  assert.equal(all.find((t) => t.active).store, store);
  assert.ok(all.filter((t) => t.ws === personal).every((t) => t.hidden));
  step("the replacement tab of an emptied workspace is in its container");

  await send("switch", { id: personal });
  await settle();
  before = (await tabs()).length;
  await page(() => browser.tabs.create({}));
  await settle();
  all = await tabs();
  assert.equal(all.length, before + 1);
  assert.equal(all.find((t) => t.active).store, "firefox-default");
  await send("switch", { id: work });
  await settle();
  step("workspaces without a container keep the default logins");

  // Open a link in another workspace without leaving the current one (Work).
  let known = new Set((await tabs()).map((t) => t.id));
  before = known.size;
  await send("open", { id: personal, url: site });
  await settle();
  await settle();
  state = await send("state");
  all = await tabs();
  assert.equal(state.active, work, "stays in the current workspace");
  assert.equal(all.length, before + 1);
  let opened = all.filter((t) => !known.has(t.id));
  assert.equal(opened.length, 1);
  assert.equal(opened[0].url, site);
  assert.equal(opened[0].ws, personal);
  assert.ok(opened[0].hidden && !opened[0].active);
  assert.equal(opened[0].store, "firefox-default");
  step("a link can be opened in another workspace in the background");

  // Tab search: the list covers every workspace, and going to a tab follows it.
  const listed = await send("tabs");
  assert.equal(listed.length, all.length);
  assert.equal(listed.find((t) => t.id === opened[0].id).ws, personal);
  assert.ok(listed.some((t) => t.ws === work));
  await send("goto", { tabId: opened[0].id });
  await settle();
  state = await send("state");
  all = await tabs();
  assert.equal(state.active, personal);
  assert.ok(all.find((t) => t.id === opened[0].id).active);
  assert.ok(all.filter((t) => t.ws === work).every((t) => t.hidden));
  step("going to a tab found by search switches to its workspace");

  known = new Set(all.map((t) => t.id));
  await send("open", { id: work, url: site });
  await settle();
  await settle();
  all = await tabs();
  opened = all.filter((t) => !known.has(t.id));
  assert.equal(opened.length, 1);
  assert.ok(opened[0].url === site && opened[0].ws === work && opened[0].hidden);
  assert.equal(opened[0].store, store, "uses the target workspace's logins");
  assert.equal((await send("state")).active, personal);
  await send("switch", { id: work });
  await settle();
  step("a link opened in a container workspace gets that container");

  // Unloading: after leaving Work, its tabs are discarded; Personal's are not.
  assert.equal((await send("state")).settings.unloadMinutes, 15);
  await page((url) => browser.tabs.create({ url }), site);
  await settle();
  await settle();
  await send("switch", { id: personal });
  await settle();
  await send("sweep");
  all = await tabs();
  assert.ok(all.every((t) => !t.discarded), "nothing is unloaded before the delay has passed");
  await send("setSettings", { settings: { unloadMinutes: 0 } });
  await send("sweep");
  assert.ok((await tabs()).every((t) => !t.discarded), "never unloads when turned off");
  await send("setSettings", { settings: { unloadMinutes: 0.001 } });
  await settle();
  await send("sweep");
  await settle();
  all = await tabs();
  const workTabs = all.filter((t) => t.ws === work);
  assert.ok(workTabs.length >= 2);
  assert.ok(workTabs.every((t) => t.discarded && t.hidden), "tabs of the idle workspace are unloaded");
  assert.ok(all.filter((t) => t.ws === personal).every((t) => !t.discarded), "current workspace untouched");
  await send("setSettings", { settings: { unloadMinutes: 15 } });
  await send("switch", { id: work });
  await settle();
  await settle();
  all = await tabs();
  assert.ok(!all.find((t) => t.active).discarded && all.find((t) => t.active).ws === work);
  assert.equal(all.find((t) => t.active).store, store);
  step("idle workspaces are unloaded and reload when you return");

  await send("update", { id: work, name: "Job", icon: "💼" });
  state = await send("state");
  assert.equal(state.workspaces.find((w) => w.id === work).name, "Job");
  assert.equal(state.workspaces.find((w) => w.id === work).icon, "💼");
  await send("update", { id: work, icon: "" });
  assert.equal((await send("state")).workspaces.find((w) => w.id === work).icon, undefined);
  step("rename and icon");

  await send("reorder", { id: work, by: -1 });
  assert.deepEqual((await send("state")).workspaces.map((w) => w.id), [work, personal]);
  await send("reorder", { id: work, by: -1 });
  await send("reorder", { id: work, by: 1 });
  assert.deepEqual((await send("state")).workspaces.map((w) => w.id), [personal, work]);
  step("reorder");

  // Window tint: on by default, follows the workspace colour, can be turned off.
  const frame = () =>
    page(async () => {
      const win = await browser.windows.getCurrent();
      return (await browser.theme.getCurrent(win.id)).colors?.frame ?? null;
    });
  const workFrame = await frame();
  assert.ok(workFrame, "window is tinted by default");
  await send("update", { id: work, color: "#dc2626" });
  await settle();
  assert.notEqual(await frame(), workFrame, "tint follows the workspace colour");
  await send("setSettings", { settings: { tint: false } });
  await settle();
  assert.equal(await frame(), null, "turning the tint off restores the normal theme");
  await send("setSettings", { settings: { tint: true } });
  await settle();
  assert.ok(await frame());
  step("window tint");

  // Spotlight-style panel: shown over a web page, works only with its token.
  await page((url) => browser.tabs.create({ url }), site);
  await settle();
  await settle();
  const target = (await tabs()).find((t) => t.active);
  assert.equal(target.url, site);
  const hasPanel = () =>
    page(async (id) => {
      const [found] = await browser.tabs.executeScript(id, {
        code: 'Boolean(document.querySelector("[data-spaces-overlay]"))',
      });
      return found;
    }, target.id);
  assert.equal(await send("toggleOverlay", { tabId: target.id }), true);
  await settle();
  await settle();
  assert.equal(await hasPanel(), true);
  assert.equal(await send("overlayState", { tabId: target.id }), true, "the panel loaded and was accepted");
  assert.equal(await send("overlayHello", { token: "made-up" }), false, "a wrong token is refused");
  assert.equal(await send("toggleOverlay", { tabId: target.id }), false);
  await settle();
  assert.equal(await hasPanel(), false);
  step("the switcher opens as a panel over the page and closes again");

  // Sync: local setup is uploaded, and edits from "another device" (written
  // straight into synced storage here) are merged in.
  const synced = () => page(() => browser.storage.sync.get(null));
  const named = (remote, name) => Object.values(remote).find((r) => r && r.name === name);
  let remote = await synced();
  assert.equal(remote.meta.order.length, 2);
  assert.equal(named(remote, "Job").container, "Work");
  assert.ok(named(remote, "Personal"));
  step("workspace setup is uploaded to synced storage");

  const future = Date.now() + 60_000;
  await page((rec) => browser.storage.sync.set({ ["ws:" + rec.sid]: rec }), {
    ...named(remote, "Job"),
    name: "Office",
    updatedAt: future,
    color: "#8b5cf6",
  });
  await settle();
  await settle();
  state = await send("state");
  assert.equal(state.workspaces.find((w) => w.id === work).name, "Office");
  assert.equal(state.workspaces.find((w) => w.id === work).color, "#8b5cf6");
  step("a newer edit from another device is applied");

  remote = await synced();
  await page((meta, when) => browser.storage.sync.set({
    "ws:remote-travel": { sid: "remote-travel", name: "Travel", color: "#ea580c", icon: "✈️", container: "Trips", updatedAt: when },
    meta: { ...meta, order: ["remote-travel", ...meta.order], orderAt: when },
  }), remote.meta, future);
  await settle();
  await settle();
  state = await send("state");
  const travel = state.workspaces[0];
  assert.equal(travel.name, "Travel");
  assert.equal(travel.icon, "✈️");
  assert.equal(state.containers.find((c) => c.id === travel.containerId)?.name, "Trips");
  assert.equal(state.workspaces.length, 3);
  assert.equal(state.active, work, "a synced workspace does not pull you out of yours");
  step("a workspace created on another device appears here, with its container");

  // The same workspace made separately on both devices is joined by name.
  await send("setSettings", { settings: { sync: false } });
  await send("create", { name: "Hobby", color: "#3b82f6" });
  await settle();
  await page((when) => browser.storage.sync.set({
    "ws:remote-hobby": { sid: "remote-hobby", name: "hobby", color: "#0d9488", icon: null, container: null, updatedAt: when },
  }), future);
  await settle();
  assert.equal((await send("state")).workspaces.filter((w) => /^hobby$/i.test(w.name)).length, 1, "sync is off");
  await send("setSettings", { settings: { sync: true } });
  await settle();
  await settle();
  state = await send("state");
  const hobbies = state.workspaces.filter((w) => /^hobby$/i.test(w.name));
  assert.equal(hobbies.length, 1, "joined, not duplicated");
  assert.equal(hobbies[0].color, "#0d9488");
  remote = await synced();
  assert.equal(Object.values(remote).filter((r) => r && /^hobby$/i.test(r.name ?? "")).length, 1);
  step("workspaces with the same name on two devices are joined");

  await send("remove", { id: travel.id });
  await settle();
  remote = await synced();
  assert.equal(remote["ws:remote-travel"], undefined);
  assert.equal(typeof remote.meta.deleted["remote-travel"], "number");
  step("deleting a workspace is recorded for other devices");

  before = (await tabs()).length;
  assert.equal((await send("state")).active, hobbies[0].id);
  await page((meta, when) => browser.storage.sync.set({
    meta: { ...meta, deleted: { ...meta.deleted, "remote-hobby": when } },
  }), remote.meta, future + 60_000);
  await settle();
  await settle();
  state = await send("state");
  assert.equal(state.workspaces.filter((w) => /^hobby$/i.test(w.name)).length, 0);
  assert.equal(state.workspaces.length, 2);
  all = await tabs();
  assert.equal(all.length, before, "its tabs are kept");
  assert.ok(all.every((t) => state.workspaces.some((w) => w.id === t.ws)));
  await send("switch", { id: work });
  await settle();
  step("a workspace deleted on another device is removed here without losing tabs");

  await send("remove", { id: work });
  await settle();
  state = await send("state");
  all = await tabs();
  assert.equal(state.workspaces.length, 1);
  assert.equal(state.active, personal);
  assert.ok(all.every((t) => t.ws === personal && !t.hidden));
  assert.ok(all.length > countBeforeContainers);
  step("deleting a workspace keeps its tabs and shows them in the neighbour");

  await send("remove", { id: personal });
  state = await send("state");
  assert.equal(state.workspaces.length, 1);
  step("the last workspace cannot be deleted");

  console.log("\nall passed");
} finally {
  server.close();
  await driver.quit();
}
