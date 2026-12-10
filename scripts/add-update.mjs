// Adds a released version to updates.json, the file Firefox polls for updates.
// Usage: node scripts/add-update.mjs <version> <xpi url> <sha256 of the xpi>
import { readFileSync, writeFileSync } from "node:fs";

const [version, link, sha256] = process.argv.slice(2);
if (!version || !link || !sha256) throw new Error("usage: add-update.mjs <version> <url> <sha256>");

const file = new URL("../updates.json", import.meta.url);
const manifest = JSON.parse(readFileSync(file, "utf8"));
const { id } = JSON.parse(
  readFileSync(new URL("../extension/manifest.json", import.meta.url), "utf8")
).browser_specific_settings.gecko;

const entry = (manifest.addons[id] ??= { updates: [] });
entry.updates = entry.updates.filter((u) => u.version !== version);
entry.updates.push({ version, update_link: link, update_hash: `sha256:${sha256}` });
writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
