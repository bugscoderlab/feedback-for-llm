#!/usr/bin/env node
/**
 * Structural check for the Chrome (MV3) bundle.
 *
 * There is no Chromium binary on the release runner and `--load-extension` is
 * Chromium-only, so nothing catches a malformed MV3 manifest or a dangling
 * file reference before the Chrome Web Store rejects the upload late. This
 * pins what can be pinned without a browser:
 *
 *   1. the manifest is MV3 with the keys Chrome requires, and carries no
 *      Firefox-only leftovers (browser_specific_settings, browser_action, …)
 *   2. every file the manifest references exists in the bundle
 *      (service worker, icons, content scripts)
 *   3. declared permissions are real MV3 permission names
 *   4. every .js file in the bundle parses
 *
 * Usage:  node check-chrome.mjs --dir dist/feedback-for-llm-chrome
 */
import { readFile, readdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const dirFlag = process.argv.indexOf("--dir");
const target = resolve(here, dirFlag !== -1 ? process.argv[dirFlag + 1] : "dist/feedback-for-llm-chrome");

const problems = [];
const ok = (name) => console.log(`  ok   ${name}`);
const fail = (name, detail) => problems.push(`${name}: ${detail}`);
const exists = async (rel) => {
  try {
    return (await stat(join(target, rel))).isFile();
  } catch {
    return false;
  }
};

/* ---------------- manifest ---------------- */

let manifest;
try {
  manifest = JSON.parse(await readFile(join(target, "manifest.json"), "utf8"));
  ok("manifest.json parses");
} catch (e) {
  fail("manifest", `unreadable or invalid JSON — ${e.message}`);
  report();
}

if (manifest.manifest_version !== 3) fail("manifest_version", `expected 3, got ${manifest.manifest_version}`);
else ok("manifest_version is 3");
for (const key of ["name", "version", "description"]) {
  if (typeof manifest[key] !== "string" || !manifest[key]) fail(key, "missing or empty");
}
if (!/^\d+\.\d+\.\d+/.test(manifest.version ?? "")) fail("version", `not a dotted version: ${manifest.version}`);
else ok(`version ${manifest.version}`);

// Firefox-only keys must not leak into the Chrome bundle.
for (const stray of ["browser_specific_settings", "applications", "browser_action"]) {
  if (stray in manifest) fail(stray, "Firefox-only manifest key shipped in the Chrome bundle");
}

/* ---------------- MV3 permission names ---------------- */

// The permission vocabulary Chrome's MV3 accepts (subset relevant here; the
// check fails on anything not in Chrome's documented list).
const MV3_PERMISSIONS = new Set([
  "activeTab", "alarms", "background", "bookmarks", "browsingData", "clipboardRead",
  "clipboardWrite", "commands", "contentSettings", "contextMenus", "cookies",
  "debugger", "declarativeContent", "declarativeNetRequest", "declarativeNetRequestFeedback",
  "declarativeNetRequestWithHostAccess", "desktopCapture", "downloads", "fontSettings",
  "gcm", "geolocation", "history", "identity", "idle", "loginState", "management",
  "nativeMessaging", "notifications", "offscreen", "pageCapture", "platformKeys",
  "privacy", "processes", "proxy", "readingList", "runtime", "scripting", "search",
  "sessions", "sidePanel", "storage", "system.cpu", "system.display", "system.memory",
  "system.storage", "tabCapture", "tabGroups", "tabs", "topSites", "tts", "vpnProvider",
  "wallpaper", "webAuthenticationProxy", "webNavigation", "webRequest",
  "webRequestAuthProvider", "webRequestBlocking",
]);
for (const perm of manifest.permissions ?? []) {
  if (!MV3_PERMISSIONS.has(perm)) fail("permission", `"${perm}" is not a known MV3 permission`);
}
if ((manifest.permissions ?? []).includes("scripting")) ok("scripting declared (on-demand injection)");
else fail("permission", "scripting missing — the toolbar click cannot inject content.js into a loading tab");

/* ---------------- referenced files exist ---------------- */

const iconRefs = [
  ...Object.values(manifest.icons ?? {}),
  ...Object.values(manifest.action?.default_icon ?? {}),
];
for (const icon of iconRefs) {
  if (await exists(icon)) ok(`${icon} exists`);
  else fail("icon", `${icon} missing from the bundle`);
}

const sw = manifest.background?.service_worker;
if (!sw) fail("background", "no service_worker declared");
else if (await exists(sw)) ok(`${sw} exists (service worker)`);
else fail("background", `service worker ${sw} missing from the bundle`);

for (const cs of manifest.content_scripts ?? []) {
  for (const f of [...(cs.js ?? []), ...(cs.css ?? [])]) {
    if (await exists(f)) ok(`${f} exists (content script)`);
    else fail("content_scripts", `${f} missing from the bundle`);
  }
  if (!(cs.matches ?? []).length) fail("content_scripts", "a content script declares no matches");
}

/* ---------------- every .js parses ---------------- */

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(p);
    else if (entry.name.endsWith(".js")) yield p;
  }
}
for await (const js of walk(target)) {
  try {
    execFileSync(process.execPath, ["--check", js], { stdio: "pipe" });
    ok(`${js.slice(target.length + 1)} parses`);
  } catch (e) {
    fail("syntax", `${js.slice(target.length + 1)} does not parse — ${e.stderr?.toString().trim().split("\n")[0]}`);
  }
}

function report() {
  if (problems.length) {
    console.error(`\ncheck-chrome: ${problems.length} problem(s) in ${target}`);
    for (const p of problems) console.error(`  FAIL ${p}`);
    process.exit(1);
  }
  console.log(`\ncheck-chrome: OK (${target})`);
  process.exit(0);
}
report();
