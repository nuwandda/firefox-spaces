# Spaces

[![Latest release](https://img.shields.io/github/v/release/nuwandda/firefox-spaces?label=latest%20release)](https://github.com/nuwandda/firefox-spaces/releases/latest)

**Arc-style workspaces for stock Firefox.** Keep Personal, Work and side projects in separate sets of tabs, each with its own colour, its own logins, and a keyboard shortcut. No fork, no new browser, no custom CSS.

<p align="center">
  <img src="docs/switcher.png" width="320" alt="The Spaces switcher showing three workspaces: Personal, Work and Side project" />
</p>

<p align="center">
  <img src="docs/window-personal.png" alt="Firefox tinted blue for the Personal workspace" /><br />
  <img src="docs/window-work.png" alt="Firefox tinted green for the Work workspace" /><br />
  <img src="docs/window-side.png" alt="Firefox tinted purple for the Side project workspace" />
</p>

<p align="center">
  <img src="docs/panel.png" width="720" alt="The switcher opened as a centred panel over a web page" />
</p>

## Why

Arc and Zen make it easy to split your browsing into spaces. Firefox doesn't, but it is the browser that syncs with Firefox on your phone. Spaces brings the workspace model to the Firefox you already use, as a regular extension.

## Features

- **Separate tab sets.** Only the current workspace's tabs are in the tab bar. The rest are hidden, not closed.
- **Separate logins per workspace.** Tie a workspace to a Firefox container and its new tabs use that container's cookies: your personal account in Personal, your company account in Work, on the same sites.
- **The window changes colour.** Tab bar, toolbar and new-tab page take a quiet shade of the workspace's colour, in light and dark mode, so you always know where you are.
- **Fast switching.** `⌃1`–`⌃9` jump straight to a workspace, `⌃⇧←` / `⌃⇧→` cycle, `⌃⇧W` opens the switcher.
- **A Spotlight-style switcher.** `⌃⇧W` opens a panel in the middle of the page. Type to find any tab or workspace and press Enter to jump there.
- **Synced setup.** Workspace names, colours, icons and order follow your Firefox account to your other desktops.
- **Open links elsewhere.** Right-click a link → *Open Link in Workspace* to send it to another workspace, with that workspace's logins, without leaving the page you're on.
- **Light on memory.** Workspaces you haven't used for a while are unloaded and come back when you return. Tabs playing audio or using the camera or microphone are left alone.
- **Nothing gets lost.** Workspaces survive restarts. Deleting a workspace moves its tabs to the neighbouring one. Disabling the extension simply shows all your tabs again.

<p align="center">
  <img src="docs/search.png" width="320" alt="Searching for a tab across all workspaces" />
</p>

## Install

1. In Firefox, open **[Install the latest version](https://github.com/nuwandda/firefox-spaces/releases/latest/download/spaces.xpi)**. Older versions and release notes are on the [Releases page](https://github.com/nuwandda/firefox-spaces/releases).
2. Firefox asks whether to add the extension. Confirm.
3. The first time tabs are hidden, Firefox may ask whether to keep them hidden. Say yes.

The extension is signed by Mozilla and updates itself from this repository. Desktop Firefox only; developed and tested on Firefox 161.

## Using it

| Action | How |
| --- | --- |
| Open the switcher | `⌃⇧W` for the centred panel, or the toolbar button |
| Switch workspace | `⌃1`–`⌃9`, or click a workspace, or press its number in the switcher |
| Next / previous workspace | `⌃⇧→` / `⌃⇧←` |
| New workspace | Type a name in the switcher and press Enter |
| Rename, icon, colour, logins, order, delete | Hover a workspace and click the pencil |
| Move a tab to another workspace | Right-click the tab → *Move to Workspace* |
| Open a link in another workspace | Right-click the link → *Open Link in Workspace* |
| Find a tab anywhere | Type in the switcher, then Enter |

### Separate logins

Edit a workspace and pick **Own logins** to give it a container (a new one, or one you already have). From then on:

- New tabs, bookmarks and links from other apps opened in that workspace use its container.
- A link opened from a tab stays in that tab's container.
- Tabs that were already open, and tabs you move between workspaces, keep the logins they had.

## Good to know

- **Desktop only.** Firefox for Android cannot hide tabs, so the extension does nothing there. Your phone still sees all synced tabs as one list.
- **The centred panel needs a normal web page.** On Firefox's own pages (new tab, settings, add-ons) the shortcut opens the toolbar popup instead, because extensions cannot draw over those pages.
- **Pinned tabs are shared.** Firefox cannot hide pinned tabs, so they stay visible in every workspace.
- **The tint replaces your theme** while it is on. Turn it off in the switcher's settings to get your own theme back.
- **Sync covers the setup, not the tabs.** Open tabs and logins stay on each computer; on a second machine you sign in to each workspace's sites once. Sync needs Firefox Sync with "Add-ons" enabled, and can be turned off in the switcher's settings.

## Privacy

Spaces collects nothing and sends nothing anywhere. Workspace names and settings are stored in Firefox, and synced through your own Firefox account if you use Firefox Sync. It asks for access to all websites for one reason: to catch a new tab's first page load and reopen it in the workspace's container before the request goes out with the wrong logins.

## Development

```sh
npm install
npm start        # run in a temporary Firefox profile
npm test         # build, then run the end-to-end test in headless Firefox
npm run lint
```

The extension lives in `extension/` and has no build step or runtime dependencies. `test/e2e.mjs` drives a real Firefox through the same messages the switcher sends.

Pushing a tag such as `v1.3.0` (matching the version in `extension/manifest.json`) runs the release workflow: Mozilla signs the build, the `.xpi` is attached to a GitHub release, and `updates.json` is updated so installed copies pick it up.

## License

[MIT](LICENSE)

## Not affiliated

Spaces is an independent project. It is not affiliated with Mozilla, The Browser Company or Zen.
