#!/usr/bin/env node
/**
 * Assemble release-ready bundles of the "Feedback for LLM" extension.
 *
 *   Firefox (MV2, dist/<artifactBase>/):
 *     1. copy src/ into dist/<artifactBase>/
 *     2. overlay the browser_specific_settings a signed, self-updating build needs
 *        (gecko.id, update_url, data_collection_permissions) — the source manifest
 *        in src/ stays clean for local `about:debugging` testing
 *     3. zip dist/<artifactBase>/ for manual install / AMO upload
 *
 *   Chrome (MV3, dist/<artifactBase>-chrome/):
 *     4. copy src/ into dist/<artifactBase>-chrome/, with src/manifest-chrome.json
 *        as its manifest.json (version stamped from the Firefox manifest — the
 *        single source of truth)
 *     5. zip it for the Chrome Web Store upload / unpacked sideloading
 *
 *   Both bundles pass the same guards before zipping:
 *     - check-hidden.mjs — refuses to ship a "hidden" class that no CSS rule
 *       actually hides (the v1.0.1 bug)
 *     - check-toggle.mjs — fails if the toolbar click can be dropped on the
 *       floor (loading tab), in both API flavors (MV2 browserAction /
 *       MV3 action + scripting)
 *
 *   6. write dist/build-info.json so CI can read the version and names
 *
 * Run from anywhere:  node build.mjs
 */
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(await readFile(join(here, "release.config.json"), { encoding: "utf8" }));

const sourceDir = resolve(here, cfg.sourceDir);
const distDir = join(here, "dist");

// Never ship VCS metadata, installed deps, prior build output, or the other
// browser's manifest in a bundle.
const IGNORE = new Set([
  ".git",
  ".DS_Store",
  "node_modules",
  "dist",
  "web-ext-artifacts",
]);

/** Copy src/ into dist/<name>/ (minus IGNORE and <extraExcludes>), write its manifest, guard, zip. */
async function bundle(name, writeManifest, extraExcludes, zipName = `${name}.zip`) {
  const outDir = join(distDir, name);
  await mkdir(outDir, { recursive: true });
  await cp(sourceDir, outDir, {
    recursive: true,
    filter: (src) => !IGNORE.has(basename(src)) && !extraExcludes.includes(basename(src)),
  });
  await writeManifest(outDir);

  // Guards run against the BUILT bundle (not src/) so they validate exactly
  // what ships.
  execFileSync("node", [join(here, "check-hidden.mjs"), "--dir", outDir], { stdio: "inherit" });
  execFileSync("node", [join(here, "check-toggle.mjs"), "--dir", outDir], { stdio: "inherit" });

  if (name.endsWith("-chrome")) {
    // Structural MV3 validation (no Chromium on the runner to load it in).
    execFileSync("node", [join(here, "check-chrome.mjs"), "--dir", outDir], { stdio: "inherit" });
  }

  const entries = await readdir(outDir);
  execFileSync("zip", ["-r", "-q", join(distDir, zipName), ...entries], { cwd: outDir });
  return zipName;
}

await rm(distDir, { recursive: true, force: true });

// --- firefox (MV2) -------------------------------------------------------------
const firefoxName = cfg.artifactBase;
const firefoxManifest = JSON.parse(await readFile(join(sourceDir, "manifest.json"), "utf8"));

async function writeFirefoxManifest(outDir) {
  const manifest = JSON.parse(JSON.stringify(firefoxManifest));
  manifest.browser_specific_settings ??= {};
  manifest.browser_specific_settings.gecko ??= {};
  const gecko = manifest.browser_specific_settings.gecko;

  gecko.id = cfg.addonId;
  // Required by AMO for new extensions (Firefox 140+ honours it; older Firefox
  // simply ignores the key). Declares "this add-on transmits nothing".
  gecko.data_collection_permissions = { required: ["none"] };
  if (cfg.strictMinVersion) {
    gecko.strict_min_version = cfg.strictMinVersion;
  }

  if (cfg.channel === "listed") {
    // addons.mozilla.org owns updates for listed add-ons; update_url is rejected.
    delete gecko.update_url;
  } else {
    gecko.update_url = cfg.updateUrl;
  }

  await writeFile(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
}

const firefoxZip = await bundle(firefoxName, writeFirefoxManifest, ["manifest-chrome.json"]);

// --- chrome (MV3) --------------------------------------------------------------
const chromeName = `${cfg.artifactBase}-chrome`;
const chromeManifest = JSON.parse(await readFile(join(sourceDir, "manifest-chrome.json"), "utf8"));

async function writeChromeManifest(outDir) {
  // The Firefox manifest is the single source of truth for the version.
  chromeManifest.version = firefoxManifest.version;
  await writeFile(join(outDir, "manifest.json"), JSON.stringify(chromeManifest, null, 2) + "\n");
}

// Versioned filename: the release workflow attaches <artifactBase>-chrome-<version>.zip.
const chromeZip = await bundle(
  chromeName,
  writeChromeManifest,
  ["manifest.json", "manifest-chrome.json"],
  `${chromeName}-${firefoxManifest.version}.zip`,
);

// --- build info for CI -------------------------------------------------------
const info = {
  version: firefoxManifest.version,
  artifactBase: cfg.artifactBase,
  addonId: cfg.addonId,
  channel: cfg.channel,
  updateUrl: cfg.channel === "listed" ? null : cfg.updateUrl,
  zip: firefoxZip,
  chromeZip,
};
await writeFile(
  join(distDir, "build-info.json"),
  JSON.stringify(info, null, 2) + "\n",
);

console.log(`built ${firefoxName} ${info.version} → dist/${firefoxZip}`);
console.log(`  addon id:   ${info.addonId}`);
console.log(`  channel:    ${info.channel}`);
console.log(`  update url: ${info.updateUrl ?? "(AMO-managed)"}`);
console.log(`built ${chromeName} ${info.version} → dist/${chromeZip}`);
console.log("  unsigned — upload to the Chrome Web Store, or load unpacked from dist/");
