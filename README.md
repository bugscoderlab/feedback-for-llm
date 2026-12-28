# Feedback for LLM — Firefox & Chrome extension

Pick any element on any web page, attach a remark, and export a markdown brief
for your LLM coding agent. A self-distributed, **auto-updating** Firefox add-on:
install the signed `.xpi` once, and Firefox keeps it current from this repo's
GitHub Releases. A Chrome (MV3) build ships alongside every release as an
unsigned zip — load it unpacked, or upload it to the Chrome Web Store.

![Feedback for LLM in action: the pill, the remark popover, and the drawer on an invoice-scanner workbench](screenshot.png)

- **🎯 Pick element** — hover highlights, click opens the remark popover with a
  generated label, page context, and the element's CSS selector. **Tab** or
  **`]`** walk the highlight up through everything stacked under the cursor —
  nested parents *and* overlapping siblings — Shift+Tab/`[` back down, so the
  exact layer you mean is reachable without hovering bare padding; **Esc**
  cancels. Works inside **iframes** too (same- or cross-origin): a thin relay
  in each subframe mirrors the crosshair and forwards the pick to the popover.
  On **React / Next.js** pages the popover also names the component chain
  (⚛ `InvoiceCard > Row`) and, in dev builds, the source file (📄
  `components/InvoiceCard.tsx:42`) — read off the fiber React pins on each
  node, the same internals React DevTools uses. Production builds minify
  names away; apps that opt in with a `data-component` /
  `data-inspector-*` Babel plugin are read too.
- **🎯 Pick several** — one remark that applies to a whole group: the same
  picker, but each click collects the element (duplicates skipped, the run
  counted on the pill) and the picker stays armed. A **picked-so-far chip**
  (top right) keeps the live count — click it to see the full list of labels
  and selectors and ✕ a mispick out, click its header to fold it back; kept
  collapsed by default so it never covers page content you may still want to
  pick. **Esc** opens the remark popover once, and the single note lands on
  every picked element as its own numbered remark — so each still gets its
  own marker, edit, and export entry.
- **🚫 Remove element** — the same picker aimed at deletion: picks skip the popover
  and drop straight into a removal basket (red ✕ markers), one after another, until
  you press Esc.
- **🧭 Record steps** — the run that led to the problem: click element after element
  and each pick appends the next step, in order, the picker staying armed so the whole
  walkthrough is one motion. Esc ends it and opens the drawer to write your **Review**.
  Stop mid-run and resume whenever — steps and review persist per page.
- **📷 Screenshot region** — drag a rectangle over any part of the page; the visible
  tab is captured (by the background — content scripts cannot read pixels) and the
  rectangle cropped out of it at devicePixelRatio sharpness. The shot lands in the
  drawer as a thumbnail (click to enlarge) with its own note field, persists per
  page, and travels with the record: **the image lands on your clipboard when a
  shot is saved** (capture, editor Save, or the per-shot 📋 button) — paste it
  straight into the chat and the agent sees it. **Save → 📷 png** also writes
  the annotated files for attaching, and **Load** (paste JSON) restores
  everything.
  **Click a thumbnail to draw on it** — pen, arrow, rectangle, and text labels
  in three colors and three widths, with undo, plus a **blur/redaction** tool
  that pixelates a dragged region (names, emails, amounts stay private when
  the record is pasted to an agent). Drawings persist as **editable marks**
  over the pristine capture: click a text label to change its words — even in
  a later session — and the composited image is what the agent sees in the
  brief and the JSON.
- **💾 Save remarks** — numbered markers pin to elements (click one to reopen
  and edit its comment), persist **per site** in `browser.storage.local`
  (every page under the same origin shares one record, so a review collected
  across the pages of one app travels with you — a remark picked on another
  page shows in the drawer but paints no badge or outline away from its page).
  Each picked element also wears a **persistent outline**,
  and both indicators **track the live element on every paint** — scrolling
  (the page or an inner container), zoom, and layout shifts all keep them
  glued to it. When the element no longer exists (drawer closed, row removed),
  they fall back to the recorded pick spot: page coordinates, or viewport
  coordinates for elements that were inside `position:fixed` drawers/modals.
  Badges and outlines toggle independently from the drawer, and the choices
  persist across pages.
- **Drawer** — locate / resolve / reopen / delete remarks, unmark basketed elements,
  locate or drop individual steps, and accept a raw CSS selector from Firefox Inspect.
- **Unambiguous picks** — every remark, step, and basketed element records the
  element's **fingerprint** (a compact serialization: `<button class="btn ghost"
  type="button">approve</button>`) and its **path crumb** (up to three ancestor
  levels, `main.queue > section.pending > div.q-item:nth-of-type(4) > button.btn.ghost`),
  both in the drawer and in the exported brief — so when siblings share a class,
  the agent knows exactly which one you meant.
- **🗒 Page notes** — comment on the page as a whole without picking anything:
  an always-visible box in the drawer adds timestamped notes (Enter or Add),
  each deletable and stamped with the page it was written on — its H1 (or title)
  and path — so notes from different screens stay attributable; they persist in
  the site record, export as a `## Page notes` section in the brief, and travel
  in the JSON.
- **📋 Copy / ⬇ Save / 📂 Load** — Copy puts the markdown brief on the
  clipboard and, when there are screenshots, **also downloads their PNG files**
  — so pasting the brief into a chat is always followed by attachable files
  (the button reads "✓ Copied + N images"). **Save** swaps in place for a
  choice: **📝 md** (the brief — screenshots are embedded as `![](…)` references to
  the PNG files, which are downloaded in the same motion, so the saved folder
  renders images inline in any markdown viewer) or
  **🧾 json** (the full record — remarks, steps, review, basket, screenshots), or
  **📷 png** (each screenshot as a real annotated file — attach them to the chat
  so the agent can view them; the brief references the exact file names).
  **Load** opens a paste box, so a review can travel through chat or email and
  be pasted straight back with no file picker; loading over existing content
  says so in the box before you confirm. Outcomes confirm on the button itself
  rather than in a dialog.
- **Toolbar button** drops the on-page **📝 Feedback *n* pill** (and shows an
  open-remark badge count); the drawer opens only from that pill, and the toolbar
  button puts the pill — and everything with it — away again. Clicking a number
  badge reopens its remark — and can **🗑 delete** it right there. The pill itself
  carries a **✕ clear-all** whenever there is something to clear, asking ✓/✕ in
  place before the wipe.

## Install

1. Open the [latest release](../../releases/latest).
2. Download `feedback-for-llm-<version>.xpi`.
3. Firefox prompts to add the extension — accept. Updates arrive automatically.

> If Firefox shows the file as text instead of prompting, right-click the link →
> **Save Link As…**, then drag the saved `.xpi` into a Firefox window.

### Chrome

Every release also attaches `feedback-for-llm-chrome-<version>.zip`, the
unsigned MV3 bundle. Two ways to use it:

- **Load unpacked:** `node build.mjs`, then `chrome://extensions` → Developer
  mode → **Load unpacked** → pick `dist/feedback-for-llm-chrome/`. Chrome does
  not auto-update sideloaded extensions — re-load after each release.
- **Chrome Web Store:** upload the zip as a new item; the Store signs, hosts,
  and updates it from then on. (Store publishing is manual for now — the
  workflow only attaches the zip to the GitHub Release.)

On `file://` pages Chrome needs **Allow access to file URLs** enabled for the
extension (`chrome://extensions` → Details); otherwise the toolbar button opens
the same explanation popup as on Firefox.

## How updates work

```
src/                    source of truth (manifest, content.js, css, icons)
   │  node build.mjs    copy + overlay gecko.id / update_url
   ▼
dist/feedback-for-llm/
   │  web-ext sign --channel=unlisted   (AMO signs it)
   ▼
GitHub Release  →  feedback-for-llm-<version>.xpi
   │                                       ▲
   │  gen-updates.mjs                      │ Firefox downloads this
   ▼                                       │
gh-pages/updates.json  ────────────────────┘
   ▲
   └── gecko.update_url, polled by installed copies
```

The same `build.mjs` run also assembles `dist/feedback-for-llm-chrome/` from
`src/manifest-chrome.json` (MV3) and zips it; the release workflow attaches that
zip to the same GitHub Release.

Firefox never reads GitHub directly. It fetches **`updates.json`** from the
HTTPS URL baked into the extension and downloads the **signed `.xpi`** named
there. Both happen to be hosted here.

## Layout

| Path | Role |
| --- | --- |
| `src/` | The extension source (edit this) — one cross-browser `content.js`/`background.js`/`popup.js` for both targets |
| `src/manifest-chrome.json` | The MV3 manifest; built as the Chrome bundle's `manifest.json`, version stamped from `src/manifest.json` |
| `release.config.json` | Repo, add-on id, channel, published `updateUrl` |
| `build.mjs` | Assemble both `dist/` bundles (Firefox overlay + Chrome MV3), guard, zip |
| `check-hidden.mjs` | Fail on a "hidden" class no CSS rule hides |
| `check-behaviour.mjs` | Drive `src/content.js` in headless Chrome and assert the flows |
| `check-toggle.mjs` | Drive `src/background.js` with a stubbed `browser` and assert the toolbar click reaches the pill — ×2 API flavors (MV2 `browserAction`+`tabs.executeScript`, MV3 `action`+`scripting`) |
| `check-chrome.mjs` | Structural MV3 check of the Chrome bundle (manifest keys, referenced files, permissions, JS parses) |
| `gen-updates.mjs` | Rewrite `updates.json`, stage the `gh-pages` payload |
| `updates.json` | Seed manifest (the live copy is on `gh-pages`) |
| `.github/workflows/release-extension.yml` | build → lint → sign → Release (xpi + chrome zip) → Pages |

## Develop

```sh
npx --yes web-ext@10 run --source-dir src
```

Or load `src/manifest.json` via `about:debugging` → **Load Temporary Add-on…**.
For Chrome: `node build.mjs`, then `chrome://extensions` → Developer mode →
**Load unpacked** → `dist/feedback-for-llm-chrome/` (Chrome ignores the MV2
`src/manifest.json`, so the built MV3 directory is the loadable unit).

There are four checks, all run from the repo root:

```sh
node check-hidden.mjs      # every ffab-hidden class is actually hidden
node check-toggle.mjs      # the toolbar click always reaches the pill (or fails quietly), in both API flavors
node check-behaviour.mjs   # picking, steps, persistence, export — needs Chrome
node check-chrome.mjs      # MV3 structure of the built Chrome bundle
```

`check-behaviour.mjs` runs the real content script in a real DOM (headless
Chrome, the shipped CSS linked) with only `storage.local`/`runtime` stubbed, so
it covers what a unit test can't: which click does what, what the markdown brief
actually says, and what survives a re-inject. It is a dev check and is not wired
into the release workflow.

## Release

Versions follow semver in spirit: **patch** for fixes and small tweaks, **minor**
for a genuinely new capability — a quick iteration on a recent feature is a patch,
not a new minor. Then:

1. Bump `version` in [`src/manifest.json`](src/manifest.json).
2. Commit and push to `main`.
3. Tag the version and push — the tag must equal the manifest version:

   ```sh
   git tag v1.1.0 && git push origin v1.1.0
   ```

The workflow signs with AMO, publishes a GitHub Release (`.xpi` **and** the
unsigned Chrome zip), and refreshes `gh-pages/updates.json`. Force an update
check in Firefox via `about:addons` → ⚙️ → **Check for Updates**.

`src/manifest-chrome.json`'s version is stamped from `src/manifest.json` at
build time — one version bump, both bundles.

### Required repo setup

- **Secrets** → Actions: `AMO_JWT_ISSUER`, `AMO_JWT_SECRET`
  ([generate](https://addons.mozilla.org/developers/addon/api/key/)).
- **Pages** → Settings → Pages → Source: Deploy from a branch → `gh-pages` / root.

## Notes & gotchas

- **Screenshots live in `browser.storage.local`** next to the record, inside the
  browser's default few-megabyte quota. A handful of region shots fits
  comfortably; for long visual reviews, **⬇ Save the JSON early** — it carries
  everything, images included, and Load brings it all back.

- **Signing is mandatory.** Unsigned `.xpi`s install only as temporary add-ons
  or in Developer Edition/Nightly; even self-distributed builds go through AMO's
  unlisted channel.
- **`update_url` is sticky.** Installed copies keep polling the URL from the
  version they installed — changing it later only reaches users via an
  already-published version.
- **Pages, not `raw.githubusercontent.com`** — raw serves `text/plain`; Pages
  serves `application/json` at a stable HTTPS URL.
- **`file://` pages can't host the pill — a Firefox platform rule, not a
  permission.** Firefox never lets extension content into `file://` documents:
  a signed permanent install with `file:///*` in both `permissions` and
  `content_scripts.matches` still gets "Missing host permission for the tab"
  (see bug 1253646 — Firefox has no per-extension file-access grant). On such
  tabs the toolbar button opens a popup that explains this and offers the
  http-server workaround; don't re-add `file:///*` to the manifest — it grants
  nothing.
- **Lint locally with `--self-hosted`**, otherwise `addons-linter` errors on
  `update_url`. A few `UNSAFE_VAR_ASSIGNMENT` warnings are known and harmless: the
  drawer's own markup is built with `innerHTML` from `escapeHtml`-ed values.
- **`data_collection_permissions: { required: ["none"] }`** is injected at build
  time (AMO requires it). True here: remarks leave only via clipboard/download.
- **One source, two runtimes.** `content.js`/`background.js`/`popup.js` are
  cross-browser: a `const browser = globalThis.browser ?? globalThis.chrome`
  shim covers the namespace, and `background.js` feature-detects
  `browser.action ?? browser.browserAction` and `scripting` vs
  `tabs.executeScript`. The onMessage reply uses `sendResponse` + `return true`
  (a returned Promise is Chrome 122+ only). The one thing needing a real
  per-browser mechanism is the React fiber walk: Firefox reads page expandos
  through the Xray handle (`window.wrappedJSObject`); Chrome's isolated content
  world can't see them at all, so the page-world probe answers over a
  synchronous `ffab:react-req`/`ffab:react-res` CustomEvent pair.
- **Chrome (MV3) specifics.** No signing step exists (the zip ships unsigned);
  the background is a service worker, so the badge-flash `setTimeout` survives
  only while the worker lives — fine for the 5s flash. `scripting` (not
  `activeTab`) is declared, so the toolbar click can inject `content.js` into
  already-loaded tabs exactly like on Firefox.
- **Chrome `file://` is opt-in, unlike Firefox.** With "Allow access to file
  URLs" enabled the pill works on local files; without it the toolbar button
  shows the explanation popup, driven by the same `syncPopup` swap.
