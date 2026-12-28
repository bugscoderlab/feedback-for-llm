#!/usr/bin/env node
/**
 * Behaviour check for the content script.
 *
 * There is no test runner in this repo, and the parts of content.js that break
 * are the parts nothing else can check: which click does what, what the export
 * actually says, and what survives a page reload. So this drives the real
 * src/content.js in a real DOM — headless Chrome, the shipped CSS linked — and
 * asserts the walkthrough flow end to end.
 *
 * Nothing is faked except the two WebExtension APIs the script talks to
 * (storage.local, runtime) and window.alert/clipboard. Picking, persistence,
 * the drawer, the markers and the markdown brief all run for real.
 *
 * Usage:  node check-behaviour.mjs [--chrome <path>] [--verbose] [--keep]
 *   --chrome   Chrome/Chromium binary (default: $CHROME, the macOS app, or PATH)
 *   --verbose  always print the exported brief, not just on failure
 *   --keep     leave the generated harness directory behind
 *
 * On failure it reproduces the document it happened in: the harness dir holds
 * index.html plus the content.js/css it ran against, so you can open that file
 * in a browser and click through it by hand.
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name) => {
  const i = argv.indexOf(name);
  return i === -1 ? null : argv[i + 1];
};

/* ---------------- find a browser ---------------- */

function findChrome() {
  const candidates = [
    opt("--chrome") || process.env.CHROME,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
  ].filter(Boolean);

  for (const c of candidates) {
    try {
      execFileSync(c, ["--version"], { stdio: "ignore" });
      return c;
    } catch {
      /* try the next one */
    }
  }
  return null;
}

/* ---------------- the harness ---------------- */

/* Minimal PNG (solid color) for the captureVisibleTab stub — the crop runs
 * against a real <img>, so the fake needs real dimensions. */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function makePng(width, height) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const o = y * (width * 4 + 1) + 1 + x * 4;
      // a gradient, not a solid: pixel-level assertions (blur!) need values
      // that change from pixel to pixel
      raw[o] = x % 256; raw[o + 1] = y % 256; raw[o + 2] = 128; raw[o + 3] = 255;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// 1280×800 like a real laptop viewport: the crop divides by innerWidth, so
// the fake capture must survive a 100×80 CSS-pixel rectangle.
const FAKE_PNG = "data:image/png;base64," + makePng(1280, 800).toString("base64");

// A stub for storage.local, a driver that plays the reviewer, and the
// assertions. Plain string concatenation inside — this page is embedded in a
// template literal below, so a nested `${` would be interpolated by Node.
const HARNESS_JS = `
  let store = {};
  let msgListener = null;
  window.browser = {
    storage: {
      local: {
        get: async (k) => (k == null ? { ...store } : { [k]: store[k] }),
        set: async (obj) => { Object.assign(store, obj); },
        remove: async (k) => { for (const x of Array.isArray(k) ? k : [k]) delete store[x]; },
      },
    },
    runtime: {
      sendMessage: async (msg) => {
        window.__lastMsg = msg;
        if (msg && msg.type === "ffab:pick-state?") return window.__pickState ?? { active: false };
        if (msg && msg.type === "ffab:capture") return { dataUrl: "${FAKE_PNG}" };
        return {};
      },
      onMessage: {
        addListener: (fn) => { msgListener = fn; },
        removeListener: (fn) => { if (msgListener === fn) msgListener = null; },
      },
      getManifest: () => ({ version: "0.0.0" }),
    },
  };
  window.__store = () => store;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: (t) => { window.__export = t; return Promise.resolve(); },
      write: (items) => {
        window.__clipImages = (window.__clipImages || 0) + items.length;
        const t = items[0].types;
        window.__clipTypes = Array.isArray(t) ? t : Object.keys(t || {});
        if (Array.isArray(t) ? t.indexOf("text/plain") !== -1 : t?.["text/plain"]) {
          items[0].getType("text/plain").then((b) => b.text()).then((t2) => { window.__export = t2; });
        }
        return Promise.resolve();
      },
    },
  });
  window.alert = (m) => { window.__alerts = (window.__alerts || []).concat(m); };
  window.confirm = (m) => { window.__confirms = (window.__confirms || []).concat(m); return true; };
  // Record file downloads instead of letting the anchor navigate.
  window.__downloads = [];
  HTMLAnchorElement.prototype.click = function () { window.__downloads.push(this.download || this.href); };
</script>
<script src="content.js"></script>
<script>
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const click = (el) => el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  const $ = (id) => document.getElementById(id);
  const log = [];
  const rec = () => { const st = window.__store(); return st[Object.keys(st)[0]]; };
  const check = (name, ok, extra) => log.push((ok ? "PASS " : "FAIL ") + name + (extra ? " (" + extra + ")" : ""));

  const REVIEW = "I picked Add user, typed an email, then Save stayed greyed out.";
  const WANT_STEPS = [
    "1. button \\u201cAdd user\\u201d \\u2014 \\\`#add-user\\\`",
    "2. input \\u201cEmail\\u201d \\u2014 \\\`#email\\\`",
    "3. button \\u201cSave\\u201d \\u2014 \\\`#save\\\`",
    "4. button \\u201cAdd user\\u201d \\u2014 \\\`#add-user\\\`",
  ];

  async function run() {
    // 1. the toolbar button drops the pill, and nothing else
    msgListener({ type: "ffab:toggle" });
    check("toolbar button shows the pill", !$("ffab-fab").classList.contains("ffab-hidden"));
    check("toolbar button leaves the drawer closed", $("ffab-drawer").classList.contains("ffab-hidden"));

    // 2. the pill opens the drawer
    click($("ffab-fab"));
    check("pill opens the drawer", !$("ffab-drawer").classList.contains("ffab-hidden"));
    check("the header carries the build version",
      $("ffab-version").textContent === "v0.0.0", $("ffab-version").textContent);

    // 2b. a press outside the panel puts the drawer away, a press on it does not
    const pressEl = (el) => el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    pressEl($("add-user"));
    check("a press outside the drawer closes it", $("ffab-drawer").classList.contains("ffab-hidden"));
    click($("ffab-fab")); // put the drawer back as it was
    pressEl($("ffab-fab"));
    check("a press on the pill does not close the drawer", !$("ffab-drawer").classList.contains("ffab-hidden"));
    pressEl($("ffab-dr-list"));
    check("a press inside the drawer leaves it open", !$("ffab-drawer").classList.contains("ffab-hidden"));

    // 3. arming the walkthrough takes over the page like the other pickers
    click($("ffab-dr-step"));
    check("step mode marks the body", document.body.classList.contains("ffab-stepping"));
    check("step mode hides the drawer", $("ffab-drawer").classList.contains("ffab-hidden"));
    check("step button reads as armed", $("ffab-dr-step").textContent.indexOf("Tab/[") !== -1);

    // 4. a run of picks: each appends a step, the picker stays armed
    click($("add-user"));
    await sleep(30);
    check("pick appends step 1", rec().steps.length === 1);
    check("step 1 carries a selector and a label",
      rec().steps[0].selector === "#add-user" && rec().steps[0].label === "button \\u201cAdd user\\u201d",
      JSON.stringify(rec().steps[0]));
    check("a step carries the element fingerprint and its page position",
      rec().steps[0].html.indexOf("<button") === 0 && rec().steps[0].html.indexOf("Add user") !== -1 &&
        rec().steps[0].path.split(" > ").length >= 2,
      JSON.stringify({ html: rec().steps[0].html, path: rec().steps[0].path }));
    check("picker stays armed after a pick", document.body.classList.contains("ffab-stepping"));
    click($("email"));
    await sleep(30);
    click($("save"));
    await sleep(30);
    check("three picks are three steps", rec().steps.length === 3);
    check("pill counts the run", $("ffab-cnt").textContent === "3" && $("ffab-fab-label").textContent.indexOf("Steps") !== -1,
      $("ffab-fab-label").textContent + " " + $("ffab-cnt").textContent);
    check("steps put no markers on the page", document.querySelectorAll("#ffab-markers .ffab-marker").length === 0);

    // 5. Esc ends the run and puts the writing in front of the reviewer
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await sleep(30);
    check("Esc leaves step mode", !document.body.classList.contains("ffab-stepping"));
    check("Esc opens the drawer", !$("ffab-drawer").classList.contains("ffab-hidden"));
    check("steps section is visible", !$("ffab-dr-steps").classList.contains("ffab-hidden"));
    check("review box is visible", !$("ffab-dr-review").classList.contains("ffab-hidden"));
    check("steps are listed in order",
      [].map.call($("ffab-dr-steps").querySelectorAll(".ffab-bk-label"), (n) => n.textContent).join(" | ") ===
        "button \\u201cAdd user\\u201d | input \\u201cEmail\\u201d | button \\u201cSave\\u201d",
      [].map.call($("ffab-dr-steps").querySelectorAll(".ffab-bk-label"), (n) => n.textContent).join(" | "));

    // 6. write it down, then resume the run — the words must not be lost
    const ta = $("ffab-dr-review-note");
    ta.value = REVIEW;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(400);
    check("review is persisted as it is typed", rec().review === REVIEW);
    click($("ffab-dr-step"));
    click($("add-user"));
    await sleep(30);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await sleep(30);
    check("run resumes to a fourth step", rec().steps.length === 4);
    check("review survives the resume", $("ffab-dr-review-note").value === REVIEW);

    // 7. a remark on top, so the brief carries both halves
    click($("ffab-dr-pick"));
    click($("save"));
    await sleep(30);
    $("ffab-ap-note").value = "make the Save button enabled once the email is valid";
    click($("ffab-ap-save"));
    await sleep(30);
    check("remark is saved", rec().annotations.length === 1);
    check("a remark carries the element fingerprint and its page position",
      rec().annotations[0].html.indexOf("<button") === 0 && rec().annotations[0].html.indexOf("Save") !== -1 &&
        rec().annotations[0].path.split(" > ").length >= 2,
      JSON.stringify({ html: rec().annotations[0].html, path: rec().annotations[0].path }));
    check("review box is untouched by a remark", $("ffab-dr-review-note").value === REVIEW);

    // 7b. a dropdown: the press is swallowed so the menu cannot open, and the
    // pick still lands in the remark popover
    click($("ffab-dr-pick"));
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    $("demo-select").dispatchEvent(press);
    check("picking swallows the mousedown (a dropdown cannot open)", press.defaultPrevented);
    click($("demo-select"));
    await sleep(30);
    check("a pick on a dropdown opens the remark popover", !$("ffab-pop").classList.contains("ffab-hidden"));
    click($("ffab-ap-cancel"));
    await sleep(30);
    click($("ffab-fab")); // put the drawer back as it was
    await sleep(30);

    // 7c. escalation: Tab walks the pick up the ancestor chain, so a container
    // can be picked even when the cursor sits on a child inside it
    click($("ffab-dr-pick"));
    const saveBtn = $("save");
    const sbr = saveBtn.getBoundingClientRect();
    saveBtn.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: sbr.x + sbr.width / 2, clientY: sbr.y + sbr.height / 2 }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    await sleep(30);
    click(saveBtn);
    await sleep(30);
    check("Tab escalates the pick to the parent container",
      $("ffab-ap-sel").textContent.trim() === "div.card", $("ffab-ap-sel").textContent.trim());
    click($("ffab-ap-cancel"));
    await sleep(30);
    click($("ffab-fab")); // put the drawer back as it was
    await sleep(30);

    // 7d. [ cycles through OVERLAPPING elements stacked at a point, not just
    // ancestors — the front layer is on top, the back layer sits under it
    click($("ffab-dr-pick"));
    const front = $("layer-front");
    const fr = front.getBoundingClientRect();
    front.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: fr.x + 6, clientY: fr.y + 6 }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true, cancelable: true }));
    await sleep(30);
    click(front);
    await sleep(30);
    check("] reaches the element stacked behind",
      $("ffab-ap-sel").textContent.trim() === "#layer-back", $("ffab-ap-sel").textContent.trim());
    click($("ffab-ap-cancel"));
    await sleep(30);
    click($("ffab-fab")); // put the drawer back as it was
    await sleep(30);

    // 7e. one note on several elements: multi-mode collects the run, Esc opens
    //     the popover once, and the note lands on each pick as its own remark
    click($("ffab-dr-multi"));
    check("multi mode arms from the drawer",
      $("ffab-dr-multi").classList.contains("ffab-on") && $("ffab-drawer").classList.contains("ffab-hidden"));
    check("the run starts as the compact chip",
      !!$("ffab-run-chip") && $("ffab-run").querySelectorAll(".ffab-run-row").length === 0);
    const au = $("add-user");
    const aur = au.getBoundingClientRect();
    au.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: aur.x + 2, clientY: aur.y + 2 }));
    click(au);
    await sleep(30);
    check("a multi pick keeps the picker armed", document.body.classList.contains("ffab-annotating"));
    check("the chip counts the run",
      $("ffab-run-chip").textContent.indexOf("1 picked") !== -1, $("ffab-run").textContent);
    click($("ffab-run-chip")); // expand to the full list
    await sleep(30);
    check("expanding the chip lists the picks",
      $("ffab-run").querySelectorAll(".ffab-run-row").length === 1
        && $("ffab-run").textContent.indexOf("#add-user") !== -1);
    const em = $("email");
    const emr = em.getBoundingClientRect();
    em.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: emr.x + 2, clientY: emr.y + 2 }));
    click(em);
    await sleep(30);
    click(em); // a repeat click on the same element must not collect it twice
    await sleep(30);
    check("the pill counts the collected run",
      $("ffab-cnt").textContent === "2", $("ffab-fab-label").textContent + " " + $("ffab-cnt").textContent);
    check("the picked-so-far list shows both elements",
      $("ffab-run").querySelectorAll(".ffab-run-row").length === 2
        && $("ffab-run").textContent.indexOf("#add-user") !== -1
        && $("ffab-run").textContent.indexOf("#email") !== -1);
    click($("ffab-run").querySelector(".ffab-run-x")); // drop the add-user mispick
    await sleep(30);
    check("dropping a pick updates the run",
      $("ffab-cnt").textContent === "1" && $("ffab-run").querySelectorAll(".ffab-run-row").length === 1,
      $("ffab-cnt").textContent);
    au.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: aur.x + 2, clientY: aur.y + 2 }));
    click(au); // re-pick it — the run is two again
    await sleep(30);
    check("the re-pick lands again", $("ffab-cnt").textContent === "2", $("ffab-cnt").textContent);
    click($("ffab-run-collapse")); // fold back to the chip
    await sleep(30);
    check("collapsing folds back to the chip",
      !!$("ffab-run-chip") && $("ffab-run").querySelectorAll(".ffab-run-row").length === 0);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await sleep(30);
    check("Esc opens the popover for the run", !$("ffab-pop").classList.contains("ffab-hidden"));
    check("the run list steps aside for the popover", $("ffab-run").classList.contains("ffab-hidden"));
    check("the popover says how many elements were picked",
      $("ffab-ap-ctx").textContent.indexOf("2 elements picked") !== -1, $("ffab-ap-ctx").textContent);
    check("the popover lists every collected selector",
      $("ffab-ap-sel").textContent.indexOf("#add-user") !== -1
        && $("ffab-ap-sel").textContent.indexOf("#email") !== -1, $("ffab-ap-sel").textContent);
    $("ffab-ap-note").value = "give these the same treatment";
    click($("ffab-ap-save"));
    await sleep(30);
    check("one note becomes a remark per element", rec().annotations.length === 3,
      JSON.stringify(rec().annotations.length));
    check("both new remarks carry the shared note",
      rec().annotations[1].note === "give these the same treatment"
        && rec().annotations[2].note === "give these the same treatment");
    check("each remark keeps its own selector",
      rec().annotations[1].selector === "#email" && rec().annotations[2].selector === "#add-user",
      rec().annotations[1].selector + " / " + rec().annotations[2].selector);
    check("each remark pins its own marker",
      document.querySelectorAll("#ffab-markers .ffab-marker").length === 3);
    check("each pick records the element's page rect",
      rec().annotations.every((a) => a.rect && a.rect.width > 0 && a.rect.top >= 0));
    const a0 = rec().annotations[0];
    const marker1 = [...document.querySelectorAll("#ffab-markers .ffab-marker")].find((m) => m.textContent === "1");
    const expectLeft = Math.min(a0.rect.left + a0.rect.width, innerWidth - 10);
    const expectTop = Math.max(a0.rect.top, 14);
    check("the marker sits at the recorded pick position",
      !!marker1 &&
        Math.abs(parseFloat(marker1.style.left) - expectLeft) < 0.01 &&
        Math.abs(parseFloat(marker1.style.top) - expectTop) < 0.01,
      "marker=" + (marker1 ? marker1.style.left + " / " + marker1.style.top : "none") +
        " expected=" + expectLeft + " / " + expectTop +
        " rect=" + JSON.stringify(a0.rect) + " sel=" + a0.selector);
    click($("ffab-fab")); // put the drawer back as it was
    await sleep(30);

    // 7f. clicking a numbered marker reopens the remark for editing
    const marker = $("ffab-markers").querySelector(".ffab-marker");
    check("the remark pins a numbered marker", !!marker && marker.textContent === "1");
    click(marker);
    await sleep(30);
    check("marker click pops the comment back up", !$("ffab-pop").classList.contains("ffab-hidden"));
    check("the popover carries the existing note",
      $("ffab-ap-note").value === "make the Save button enabled once the email is valid");
    $("ffab-ap-note").value = "make the Save button enabled once the email is valid (edited)";
    click($("ffab-ap-save"));
    await sleep(30);
    check("saving writes the note back, adding no remark",
      rec().annotations.length === 3 && rec().annotations[0].note.indexOf("(edited)") !== -1);

    // 7f-b. the indicator FOLLOWS its element: a layout shift moves the badge
    // with the element (tracked live on every paint), never left behind.
    const beforeTop = parseFloat(marker1.style.top);
    $("save").style.marginTop = "260px";
    dispatchEvent(new Event("resize"));
    await sleep(120);
    const marker1Moved = [...document.querySelectorAll("#ffab-markers .ffab-marker")].find((m) => m.textContent === "1");
    check("a layout shift moves the badge with its element",
      !!marker1Moved && Math.abs(parseFloat(marker1Moved.style.top) - (beforeTop + 260)) < 0.5,
      beforeTop + " -> " + (marker1Moved ? marker1Moved.style.top : "gone"));
    $("save").style.marginTop = "";
    dispatchEvent(new Event("resize"));
    await sleep(120);

    // 7g. picking reaches inside iframes: the subframe relay mirrors the
    // crosshair and forwards the pick to the top frame. The harness is not a
    // real extension install, so inject the script into the frame by hand and
    // hand it the stubbed browser API, mimicking what all_frames injection
    // would do.
    const fdoc = $("demo-frame").contentDocument;
    fdoc.defaultView.browser = window.browser; // the API the relay talks to
    const fscript = fdoc.createElement("script");
    await new Promise((res) => { fscript.onload = res; fscript.src = "content.js"; fdoc.body.appendChild(fscript); });
    const fbtn = fdoc.getElementById("in-frame-btn");
    const F = fdoc.defaultView;
    check("the test frame is reachable", !!fbtn);
    click($("ffab-dr-pick"));
    window.__pickState = { active: true, mode: "remark" }; // what the background would answer
    fbtn.dispatchEvent(new F.MouseEvent("mousemove", { bubbles: true, clientX: 12, clientY: 8 }));
    await sleep(120); // relay syncs its armed state
    const fdown = new F.MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX: 12, clientY: 8 });
    fbtn.dispatchEvent(fdown);
    check("the relay swallows the press inside the frame", fdown.defaultPrevented);
    fbtn.dispatchEvent(new F.MouseEvent("click", { bubbles: true, cancelable: true, clientX: 12, clientY: 8 }));
    await sleep(120);
    check("the relayed pick names the in-frame element",
      window.__lastMsg?.type === "ffab:relay-pick" && window.__lastMsg.target?.selector === "#in-frame-btn",
      JSON.stringify(window.__lastMsg));
    msgListener(window.__lastMsg); // the background forwards it to the top frame
    await sleep(30);
    check("the top frame opens the popover for it",
      !$("ffab-pop").classList.contains("ffab-hidden") && $("ffab-ap-sel").textContent.trim() === "#in-frame-btn");
    click($("ffab-ap-cancel"));
    await sleep(30);
    window.__pickState = { active: false };
    click($("ffab-fab")); // put the drawer back as it was
    await sleep(30);

    // 7h. React/Next.js: the fiber React pins on every rendered node names the
    // component (dev builds also carry the source file). Fixture fibers stand
    // in for React — same __reactFiber$ shape, set in the page above.
    click($("ffab-dr-pick"));
    click($("react-btn"));
    await sleep(30);
    check("popover names the React component and source file",
      $("ffab-ap-ctx").textContent.indexOf("⚛ PricingCard") !== -1 &&
        $("ffab-ap-ctx").textContent.indexOf("📄 src/components/PricingCard.tsx:42") !== -1,
      $("ffab-ap-ctx").textContent);
    $("ffab-ap-note").value = "make the react button stand out";
    click($("ffab-ap-save"));
    await sleep(30);
    check("the remark records component and source file",
      rec().annotations.length === 4 && rec().annotations[3].component === "PricingCard" &&
        rec().annotations[3].source === "src/components/PricingCard.tsx:42",
      JSON.stringify(rec().annotations[3]));

    // Chrome's isolated content world asks the page-world probe over this
    // CustomEvent pair; the probe answers asynchronously (React 19 source maps).
    // Pin the wire contract both sides rely on.
    {
      let answered = null;
      const onRes = (e) => { if (e.detail && e.detail.id === 4242) answered = e.detail.json; };
      document.addEventListener("ffab:react-res", onRes);
      document.dispatchEvent(new CustomEvent("ffab:react-req", { detail: { id: 4242, el: $("react-btn") } }));
      await sleep(30);
      document.removeEventListener("ffab:react-res", onRes);
      check("the probe answers the Chrome round-trip event",
        !!answered && JSON.parse(answered).component === "PricingCard", String(answered));
    }

    // production minification mangles names to one-letters — those are
    // garbage and must be reported as nothing, not shown. Capitalized
    // minified names (Ha, Y0, Vv$1) pass the letter test but are dropped too.
    click($("ffab-dr-pick"));
    click($("min-btn"));
    await sleep(30);
    check("minified production names are not reported",
      $("ffab-ap-ctx").textContent.indexOf("⚛") === -1,
      $("ffab-ap-ctx").textContent);
    click($("ffab-ap-cancel"));
    await sleep(30);

    // …but a genuinely short REAL name (Nav) survives the minified filter
    click($("ffab-dr-pick"));
    click($("shortname-btn"));
    await sleep(30);
    check("a real short component name is still reported",
      $("ffab-ap-ctx").textContent.indexOf("⚛ Nav") !== -1,
      $("ffab-ap-ctx").textContent);
    click($("ffab-ap-cancel"));
    await sleep(30);

    // production opt-in: babel-plugin-react-component-data-attribute et al.
    click($("ffab-dr-pick"));
    click($("data-btn"));
    await sleep(30);
    check("a data-component attribute is honoured",
      $("ffab-ap-ctx").textContent.indexOf("⚛ src/components/DataBtn.tsx") !== -1,
      $("ffab-ap-ctx").textContent);
    click($("ffab-ap-cancel"));
    await sleep(30);

    // React 18 automatic JSX runtime: jsxDEV keeps the call site on
    // fiber._debugSource rather than memoizedProps.__source.
    click($("ffab-dr-pick"));
    click($("react18-btn"));
    await sleep(30);
    check("React 18 _debugSource names the file",
      $("ffab-ap-ctx").textContent.indexOf("⚛ SegmentViewNode") !== -1 &&
        $("ffab-ap-ctx").textContent.indexOf("📄 src/components/CheckoutDrawer.tsx:88") !== -1,
      $("ffab-ap-ctx").textContent);
    click($("ffab-ap-cancel"));
    await sleep(30);

    // React 19 dropped _debugSource/__source and captures fiber._debugStack
    // instead — resolve the first app-owned source frame through its inline
    // source map (generated 96 → source 42), skipping runtime frames.
    click($("ffab-dr-pick"));
    click($("react19-btn"));
    await sleep(30);
    check("React 19 _debugStack names the Vite module file",
      $("ffab-ap-ctx").textContent.indexOf("⚛ SegmentViewNode") !== -1 &&
        $("ffab-ap-ctx").textContent.indexOf("📄 src/components/CheckoutDrawer.tsx:42") !== -1,
      $("ffab-ap-ctx").textContent);
    click($("ffab-ap-cancel"));
    await sleep(30);

    // Webpack dev (Next.js) eval frames carry webpack://…/./src/…?:line:col,
    // resolved through the chunk module's inline map (generated 54 → source 50).
    click($("ffab-dr-pick"));
    click($("react19-webpack-btn"));
    await sleep(30);
    check("React 19 _debugStack names the webpack source file",
      $("ffab-ap-ctx").textContent.indexOf("📄 src/components/CheckoutDrawer.tsx:50") !== -1,
      $("ffab-ap-ctx").textContent);
    click($("ffab-ap-cancel"));
    await sleep(30);

    // Next.js (Webpack) dev prefixes frames with webpack-internal:///(layer)/./…:
    // frame 1 is React's own node_modules jsxDEV runtime and must be skipped so
    // frame 2 maps generated 176 back to CheckoutDrawer.tsx line 126.
    click($("ffab-dr-pick"));
    click($("react19-next-btn"));
    await sleep(30);
    check("React 19 Next.js webpack-internal stack skips node_modules",
      $("ffab-ap-ctx").textContent.indexOf("📄 src/features/checkout/CheckoutDrawer.tsx:126") !== -1,
      $("ffab-ap-ctx").textContent);
    click($("ffab-ap-cancel"));
    await sleep(30);

    // Next.js App Router RSC call sites arrive wrapped in
    // about://React/Server/webpack-internal:///(rsc)/./src/…?line:col:col.
    click($("ffab-dr-pick"));
    click($("react19-rsc-btn"));
    await sleep(30);
    check("React 19 Next.js RSC stack names the server component file",
      $("ffab-ap-ctx").textContent.indexOf("📄 src/app/(public)/layout.tsx:18") !== -1,
      $("ffab-ap-ctx").textContent);
    click($("ffab-ap-cancel"));
    await sleep(30);

    // Firefox/Safari format React 19 frames as fn@url:line:col (no parens).
    click($("ffab-dr-pick"));
    click($("react19-ff-btn"));
    await sleep(30);
    check("React 19 _debugStack parses Firefox fn@url frames",
      $("ffab-ap-ctx").textContent.indexOf("📄 src/components/CheckoutDrawer.tsx:42") !== -1,
      $("ffab-ap-ctx").textContent);
    click($("ffab-ap-cancel"));
    await sleep(30);

    // Without a reachable source map, report the clean file path without the
    // generated line number (50) rather than pointing at the wrong source line.
    click($("ffab-dr-pick"));
    click($("react19-nomap-btn"));
    await sleep(30);
    check("React 19 unmapped stack reports the file without a generated line",
      $("ffab-ap-ctx").textContent.indexOf("📄 src/features/checkout/Unmapped.tsx") !== -1 &&
        $("ffab-ap-ctx").textContent.indexOf("Unmapped.tsx:50") === -1,
      $("ffab-ap-ctx").textContent);
    click($("ffab-ap-cancel"));
    await sleep(30);

    // A hashed runtime chunk URL is not a source file — report nothing rather
    // than sending the agent hunting through _next/static/chunks.
    {
      const raw = await window.__ffabReactInfo($("react19-chunk-btn"));
      const info = raw ? JSON.parse(raw) : null;
      check("React 19 chunk-only stacks do not report bundle files",
        !!info && info.component === "SegmentViewNode" && !info.source, String(raw));
    }
    click($("ffab-fab")); // put the drawer back as it was
    await sleep(30);

    // 7i. element outlines + coordinate pinning: every picked element wears a
    //     persistent outline at its recorded rect; fixed-position elements
    //     (drawers/modals) pin to the VIEWPORT while flow elements pin to the
    //     PAGE, so neither scrolling nor layout shifts strand the indicator.
    check("every picked element gets an outline box",
      document.querySelectorAll("#ffab-boxes .ffab-box").length === 4);

    document.documentElement.style.height = "1600px"; // make the page scrollable
    window.scrollTo(0, 300);
    await sleep(30);
    const fx = document.createElement("div");
    fx.id = "fx-el";
    fx.textContent = "fixed";
    fx.style.cssText = "position:fixed;left:120px;top:90px;width:60px;height:40px;box-sizing:border-box;background:#ffe;border:1px solid #ccc";
    document.body.appendChild(fx);
    click($("ffab-dr-pick"));
    click(fx);
    await sleep(60);
    $("ffab-ap-note").value = "fixed target";
    click($("ffab-ap-save"));
    await sleep(60);
    const afx = rec().annotations[rec().annotations.length - 1];
    check("fixed elements record viewport-pinned rects",
      afx.pin === "fixed" && afx.rect.left === 120 && afx.rect.top === 90 && afx.rect.width === 60,
      JSON.stringify(afx.rect));

    click($("ffab-dr-pick"));
    click($("email"));
    await sleep(60);
    $("ffab-ap-note").value = "flow target";
    click($("ffab-ap-save"));
    await sleep(60);
    const af = rec().annotations[rec().annotations.length - 1];
    window.scrollTo(0, 0);
    await sleep(30);
    check("flow elements record scroll-independent page rects",
      !af.pin && Math.abs(af.rect.top - $("email").getBoundingClientRect().top) < 0.01 && af.rect.width > 0,
      JSON.stringify(af.rect));

    const findBadge = (num) => [...document.querySelectorAll("#ffab-markers .ffab-marker")].find((m) => m.textContent === String(num));
    const badgeFx = findBadge(afx.num);
    check("the fixed badge pins to the viewport spot",
      !!badgeFx && Math.abs(parseFloat(badgeFx.style.left) - 180) < 0.01 && Math.abs(parseFloat(badgeFx.style.top) - 90) < 0.01,
      badgeFx ? badgeFx.style.left + " / " + badgeFx.style.top : "no badge");
    const fxBox = [...document.querySelectorAll("#ffab-boxes .ffab-box")].find((b) => b.style.left === "120px" && b.style.top === "90px");
    check("the fixed element wears an outline at its viewport spot",
      !!fxBox && fxBox.style.width === "60px" && fxBox.style.height === "40px");

    window.scrollTo(0, 100);
    document.dispatchEvent(new Event("scroll")); // headless starves real scroll events
    await sleep(150);
    const badgeFxScrolled = findBadge(afx.num);
    const badgeFlowScrolled = findBadge(af.num);
    check("scrolling leaves a fixed badge put",
      !!badgeFxScrolled && Math.abs(parseFloat(badgeFxScrolled.style.top) - 90) < 0.01,
      badgeFxScrolled ? badgeFxScrolled.style.top : "gone");
    check("scrolling moves a flow badge with the page",
      !!badgeFlowScrolled && Math.abs(parseFloat(badgeFlowScrolled.style.top) - (af.rect.top - 100)) < 0.5,
      badgeFlowScrolled ? badgeFlowScrolled.style.top : "gone");

    // the indicator also follows elements inside a scrolling CONTAINER — the
    // case where a scroll-offset pin can never work, because the window
    // never scrolls.
    const scHost = document.createElement("div");
    scHost.style.cssText = "height:80px;overflow:auto;border:1px solid #ccc;margin:8px 40px;width:320px";
    const scPad = document.createElement("div");
    scPad.style.height = "260px"; // tall enough that scrollTop=120 is not clamped
    const scBtn = document.createElement("button");
    scBtn.id = "sc-btn";
    scBtn.textContent = "deep";
    scHost.append(scPad, scBtn);
    document.body.prepend(scHost);
    window.scrollTo(0, 0); // start from a known, fully visible position
    await sleep(30);
    click($("ffab-dr-pick"));
    click(scBtn);
    await sleep(60);
    $("ffab-ap-note").value = "container child";
    click($("ffab-ap-save"));
    await sleep(60);
    const asc = rec().annotations[rec().annotations.length - 1];
    const scBadge = () => findBadge(asc.num);
    const scTopBefore = parseFloat(scBadge().style.top);
    scHost.scrollTop = 120;
    scHost.dispatchEvent(new Event("scroll", { bubbles: true }));
    await sleep(120);
    const scAfter = scBadge();
    check("scrolling a container moves the badge with its element",
      !!scAfter && Math.abs(parseFloat(scAfter.style.top) - (scTopBefore - 120)) < 1,
      scTopBefore + " -> " + (scAfter ? scAfter.style.top : "gone; badges=" +
        JSON.stringify([...document.querySelectorAll("#ffab-markers .ffab-marker")].map((m) => m.textContent))));
    scHost.remove();

    // drop the three probe remarks and put the page back as it was
    const delLast = () => document.querySelector('.ffab-ann-tools [data-act="del"][data-i="' + (rec().annotations.length - 1) + '"]');
    delLast().click();
    await sleep(40);
    delLast().click();
    await sleep(40);
    delLast().click();
    await sleep(40);
    fx.remove();
    document.documentElement.style.height = "";
    window.scrollTo(0, 0);
    await sleep(30);

    // 7j. the on-page indicator switches: badges and outlines toggle
    //     independently, and each choice persists in storage.
    const badgeCount = () => document.querySelectorAll("#ffab-markers .ffab-marker").length;
    const boxCount = () => document.querySelectorAll("#ffab-boxes .ffab-box").length;
    check("badges and outlines show by default", badgeCount() === 4 && boxCount() === 4);
    $("ffab-dr-showbadge").checked = false;
    $("ffab-dr-showbadge").dispatchEvent(new Event("change", { bubbles: true }));
    await sleep(40);
    check("the badge switch hides only the badges", badgeCount() === 0 && boxCount() === 4);
    check("the badge choice persists",
      window.__store()["ffab:settings"]?.showBadges === false &&
        window.__store()["ffab:settings"]?.showOutlays === true);
    $("ffab-dr-showbox").checked = false;
    $("ffab-dr-showbox").dispatchEvent(new Event("change", { bubbles: true }));
    await sleep(40);
    check("the outline switch hides only the outlines", badgeCount() === 0 && boxCount() === 0);
    $("ffab-dr-showbox").checked = true;
    $("ffab-dr-showbox").dispatchEvent(new Event("change", { bubbles: true }));
    await sleep(40);
    check("the outlines come back independently", badgeCount() === 0 && boxCount() === 4);
    $("ffab-dr-showbadge").checked = true;
    $("ffab-dr-showbadge").dispatchEvent(new Event("change", { bubbles: true }));
    await sleep(40);
    check("re-enabling the badges restores both", badgeCount() === 4 && boxCount() === 4);

    // 7k. page notes: a comment on the page as a whole, no element pick
    $("ffab-dr-note-input").value = "The whole page feels cramped on a 13-inch screen";
    click($("ffab-dr-note-add-btn"));
    await sleep(30);
    check("a page note is saved without picking anything, stamped with the page",
      rec().notes.length === 1 && rec().notes[0].text.indexOf("cramped") !== -1 &&
        rec().notes[0].title === "Invoices" && // the page's H1, not <title>
        rec().notes[0].url === location.href,
      JSON.stringify(rec().notes));
    check("the note lands in the drawer list with its page caption",
      $("ffab-dr-notes-list").textContent.indexOf("cramped") !== -1 &&
        $("ffab-dr-notes-list").textContent.indexOf("Invoices") !== -1);
    check("the input is cleared after adding", $("ffab-dr-note-input").value === "");
    // Enter commits too
    $("ffab-dr-note-input").value = "Second note via Enter";
    $("ffab-dr-note-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await sleep(30);
    check("Enter adds a page note", rec().notes.length === 2, JSON.stringify(rec().notes));

    // 8. the brief
    window.__export = ""; // the copy chain is async (toBlob) — wait for a FRESH export
    click($("ffab-dr-copy"));
    let expWait = 0;
    while (expWait < 4000 && !window.__export) {
      await sleep(100);
      expWait += 100;
    }
    await sleep(30); // let the report microtask flash the button
    const md = window.__export || "";
    check("export exists", !!md);
    check("copy reports on its own button, not in a dialog",
      (window.__alerts || []).length === 0, JSON.stringify(window.__alerts || []));
    check("copy button says what happened",
      $("ffab-dr-copy").textContent.indexOf("Copied") !== -1, $("ffab-dr-copy").textContent);
    await sleep(1700);
    check("copy button goes back to normal",
      $("ffab-dr-copy").textContent === "📋 Copy", $("ffab-dr-copy").textContent);
    check("header counts the steps", md.indexOf("4 step(s) to reproduce") !== -1);
    check("steps block is headed", md.indexOf("## Steps to reproduce") !== -1);
    const where = WANT_STEPS.map((l) => md.indexOf(l));
    check("steps are numbered in order",
      where.every((p, i) => p !== -1 && (i === 0 || p > where[i - 1])),
      WANT_STEPS.filter((l, i) => where[i] === -1).join(" / ") || "in order");
    check("steps come before the review", md.indexOf("## Steps to reproduce") < md.indexOf("Review:"));
    check("review follows the steps", md.indexOf("Review:") < md.indexOf(REVIEW) && md.indexOf(REVIEW) !== -1);
    check("remarks still follow the review", md.indexOf(REVIEW) < md.indexOf("## 1. [OPEN] button"));
    check("the brief names the component and source file",
      md.indexOf("Component: \\\`PricingCard\\\`") !== -1 &&
        md.indexOf("src/components/PricingCard.tsx:42") !== -1);
    check("the brief fingerprints each element so similar components are unambiguous",
      md.indexOf("- Element: \\\`<button") !== -1 && md.indexOf("- Path: \\\`") !== -1);
    check("page notes appear in the brief, attributed to the page they were written on",
      md.indexOf("## Page notes") !== -1 && md.indexOf("cramped") !== -1 &&
        md.indexOf("**Invoices**") !== -1 && md.indexOf("(" + location.pathname + ")") !== -1,
      md.split("\\n").filter(function (l) { return l.indexOf("Page notes") !== -1 || l.indexOf("Invoices**") !== -1; }).join(" | "));
    document.querySelector('#ffab-dr-notes-list [data-act="note-del"]').click();
    await sleep(30);
    check("a page note can be deleted",
      rec().notes.length === 1 && rec().notes[0].text.indexOf("Enter") !== -1,
      JSON.stringify(rec().notes));

    // 8b. Region screenshots: arm the mode, drag a rectangle, and the stubbed
    //     background capture is cropped into the record; the note, the brief,
    //     and the paste-back Load flow all carry the image.
    click($("ffab-dr-shot"));
    check("region mode arms the shot button", $("ffab-dr-shot").classList.contains("ffab-on"));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    check("Esc stands region mode down", !$("ffab-dr-shot").classList.contains("ffab-on"));

    click($("ffab-dr-shot"));
    const pt = (x, y) => ({ bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
    document.body.dispatchEvent(new MouseEvent("mousedown", pt(40, 300)));
    document.dispatchEvent(new MouseEvent("mousemove", pt(140, 380)));
    document.dispatchEvent(new MouseEvent("mouseup", pt(140, 380)));
    await sleep(250);
    check("the drag saved a region screenshot",
      rec().shots.length === 1 && rec().shots[0].image.indexOf("data:image/png;base64,") === 0,
      JSON.stringify(rec().shots.map((s) => s.rect)));
    check("the shot keeps the dragged rect", rec().shots[0].rect.width === 100 && rec().shots[0].rect.height === 80);
    check("the drawer lists the screenshot with a thumbnail",
      !$("ffab-dr-shots").classList.contains("ffab-hidden") && !!document.querySelector(".ffab-shot-img"));
    check("region mode ended after the capture", !$("ffab-dr-shot").classList.contains("ffab-on"));
    check("the annotator opens right after a capture",
      !$("ffab-editor").classList.contains("ffab-hidden") && $("ffab-ed-canvas").width > 0);
    let clipWait = 0;
    while (clipWait < 3000 && !(window.__clipImages >= 1)) {
      await sleep(100); // the clipboard write runs off the virtual clock
      clipWait += 100;
    }
    check("the capture puts the image on the clipboard", (window.__clipImages || 0) >= 1);
    document.querySelector('#ffab-editor [data-ed="cancel"]').click(); // close the auto-opened editor
    await sleep(30);

    const shotNote = document.querySelector(".ffab-shot-note");
    shotNote.value = "check the overlap";
    shotNote.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(400); // debounced save
    check("the shot note persists", rec().shots[0].note === "check the overlap");

    const shotImg = document.querySelector(".ffab-shot-img");
    const imgBefore = rec().shots[0].image;
    shotImg.click();
    await sleep(100); // the editor sizes itself once the image loads
    check("clicking the thumbnail opens the annotator",
      !$("ffab-editor").classList.contains("ffab-hidden") && $("ffab-ed-canvas").width > 0);
    const cv = $("ffab-ed-canvas");
    const cvr = cv.getBoundingClientRect();
    const pe = (type, x, y) =>
      cv.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: cvr.left + x, clientY: cvr.top + y, pointerId: 1, button: 0 }));
    pe("pointerdown", 10, 10);
    pe("pointermove", 25, 25);
    pe("pointermove", 40, 18);
    pe("pointerup", 40, 18);
    document.querySelector('#ffab-editor [data-ed="arrow"]').click();
    pe("pointerdown", 8, 60);
    pe("pointermove", 70, 80);
    pe("pointerup", 70, 80);
    document.querySelector('#ffab-editor [data-ed="text"]').click();
    pe("pointerdown", 15, 95);
    pe("pointermove", 25, 95);
    pe("pointerup", 25, 95);
    $("ffab-ed-text").value = "look here";
    $("ffab-ed-text").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await sleep(30);
    document.querySelector('#ffab-editor [data-ed="undo"]').click(); // drop the text mark
    document.querySelector('#ffab-editor [data-ed="save"]').click();
    await sleep(250);
    check("drawing saves as editable marks over the pristine capture",
      rec().shots[0].image === imgBefore &&
        rec().shots[0].marks.length === 2 &&
        rec().shots[0].marks.some((m) => m.tool === "pen") &&
        rec().shots[0].marks.some((m) => m.tool === "arrow"));
    check("the thumbnail shows the composited drawing",
      document.querySelector(".ffab-shot-img").src !== imgBefore);
    check("the annotator closed after saving", $("ffab-editor").classList.contains("ffab-hidden"));

    // cancel discards the drawing
    const marksKept = JSON.stringify(rec().shots[0].marks);
    const imgKept = document.querySelector(".ffab-shot-img").src;
    document.querySelector(".ffab-shot-img").click();
    await sleep(100);
    pe("pointerdown", 10, 10);
    pe("pointerup", 12, 12);
    document.querySelector('#ffab-editor [data-ed="cancel"]').click();
    await sleep(30);
    check("cancel discards the drawing",
      JSON.stringify(rec().shots[0].marks) === marksKept &&
        document.querySelector(".ffab-shot-img").src === imgKept &&
        $("ffab-editor").classList.contains("ffab-hidden"));

    // rectangle + blur/redaction tools, asserted at the pixel level (against
    // the composited image the thumbnail shows)
    const imgPre = document.querySelector(".ffab-shot-img").src;
    document.querySelector(".ffab-shot-img").click();
    await sleep(100);
    const pe2 = (type, x, y) => {
      const r = cv.getBoundingClientRect();
      cv.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: r.left + x, clientY: r.top + y, pointerId: 1, button: 0 }));
    };
    document.querySelector('#ffab-editor [data-ed="rect"]').click();
    pe2("pointerdown", 10, 10);
    pe2("pointermove", 90, 50);
    pe2("pointerup", 90, 50);
    document.querySelector('#ffab-editor [data-ed="blur"]').click();
    pe2("pointerdown", 100, 60);
    pe2("pointermove", 170, 130);
    pe2("pointerup", 170, 130);
    document.querySelector('#ffab-editor [data-ed="save"]').click();
    await sleep(200);
    const natSize = await (async () => {
      const im = new Image();
      await new Promise((r) => { im.onload = r; im.src = rec().shots[0].image; });
      return { w: im.naturalWidth, h: im.naturalHeight };
    })();
    const pxAt = async (url, x, y) => {
      const im = new Image();
      await new Promise((r) => { im.onload = r; im.src = url; });
      const c = document.createElement("canvas");
      c.width = im.naturalWidth;
      c.height = im.naturalHeight;
      const g = c.getContext("2d");
      g.drawImage(im, 0, 0);
      const d = g.getImageData(x, y, 1, 1).data;
      return d[0] + "," + d[1] + "," + d[2];
    };
    const toNat = (dx, dy) => [Math.round(dx * natSize.w / cv.width), Math.round(dy * natSize.h / cv.height)];
    const [rx, ry] = toNat(10, 30); // on the rect's left border stroke
    const [ux2, uy2] = toNat(135, 95); // centre of the blurred region
    const compNow = document.querySelector(".ffab-shot-img").src;
    check("the rect tool outlines its area",
      (await pxAt(compNow, rx, ry)) !== (await pxAt(imgPre, rx, ry)));
    check("the blur tool redacts its region",
      (await pxAt(compNow, ux2, uy2)) !== (await pxAt(imgPre, ux2, uy2)));

    // text UX: the box says how to commit, blur commits too, and a placed
    // label can be edited by clicking it (Esc restores the original words) —
    // even across sessions, because marks persist in the record.
    const imgBase = document.querySelector(".ffab-shot-img").src;
    document.querySelector(".ffab-shot-img").click();
    await sleep(100);
    const pe3 = (type, x, y) => {
      const r = cv.getBoundingClientRect();
      cv.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: r.left + x, clientY: r.top + y, pointerId: 1, button: 0 }));
    };
    document.querySelector('#ffab-editor [data-ed="text"]').click();
    pe3("pointerdown", 20, 60);
    pe3("pointermove", 30, 60);
    pe3("pointerup", 30, 60);
    check("the toolbar guides the text tool",
      $("ffab-ed-hint").textContent.indexOf("Drag a box") !== -1 &&
        document.activeElement === $("ffab-ed-text"),
      $("ffab-ed-hint").textContent);
    check("the text box explains how to commit",
      $("ffab-ed-text").placeholder.toLowerCase().indexOf("enter") !== -1);
    $("ffab-ed-text").value = "blur-commit";
    $("ffab-ed-text").dispatchEvent(new Event("blur"));
    await sleep(30);
    document.querySelector('#ffab-editor [data-ed="undo"]').click(); // remove that label
    document.querySelector('#ffab-editor [data-ed="save"]').click();
    await sleep(250);
    check("blur commits the label (undo returns the image to base)",
      document.querySelector(".ffab-shot-img").src === imgBase);

    const typeLabel = async (text, commitKey) => {
      document.querySelector(".ffab-shot-img").click();
      await sleep(100);
      document.querySelector('#ffab-editor [data-ed="text"]').click();
      pe3("pointerdown", 20, 60);
      pe3("pointermove", 30, 60);
      pe3("pointerup", 30, 60);
      $("ffab-ed-text").value = text;
      $("ffab-ed-text").dispatchEvent(new KeyboardEvent("keydown", { key: commitKey, bubbles: true }));
      await sleep(30);
      document.querySelector('#ffab-editor [data-ed="save"]').click();
      await sleep(250);
    };
    await typeLabel("hello", "Enter");
    const imgHello = document.querySelector(".ffab-shot-img").src;
    check("Enter commits a label", imgHello !== imgBase);

    // clicking the label reopens it, prefilled, for editing
    document.querySelector(".ffab-shot-img").click();
    await sleep(100);
    document.querySelector('#ffab-editor [data-ed="text"]').click();
    pe3("pointerdown", 20, 60);
    pe3("pointerup", 20, 60);
    check("clicking a label reopens it for editing",
      !$("ffab-ed-text").classList.contains("ffab-hidden") && $("ffab-ed-text").value === "hello");
    $("ffab-ed-text").value = "world";
    $("ffab-ed-text").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await sleep(30);
    document.querySelector('#ffab-editor [data-ed="save"]').click();
    await sleep(250);
    const imgWorld = document.querySelector(".ffab-shot-img").src;
    check("editing a label changes the saved image", imgWorld !== imgHello);

    await typeLabel("changed", "Escape");
    check("Escape restores the original label",
      document.querySelector(".ffab-shot-img").src === imgWorld);

    // dragging a box sizes the label input to that box
    const imgPreBox = document.querySelector(".ffab-shot-img").src;
    document.querySelector(".ffab-shot-img").click();
    await sleep(100);
    document.querySelector('#ffab-editor [data-ed="text"]').click();
    pe3("pointerdown", 20, 100);
    pe3("pointermove", 90, 100);
    pe3("pointermove", 160, 118);
    pe3("pointerup", 160, 118);
    const wanted = 160 - 20;
    check("dragging a box opens the label input at that size",
      !$("ffab-ed-text").classList.contains("ffab-hidden") &&
        Math.abs(parseInt($("ffab-ed-text").style.width, 10) - wanted) <= 8,
      "width=" + $("ffab-ed-text").style.width + " want~" + wanted);
    $("ffab-ed-text").value = "wide box";
    $("ffab-ed-text").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await sleep(30);
    document.querySelector('#ffab-editor [data-ed="save"]').click();
    await sleep(250);
    check("a dragged-box label saves", document.querySelector(".ffab-shot-img").src !== imgPreBox);

    // move tool: reposition an existing mark by dragging it
    const imgPreMove = document.querySelector(".ffab-shot-img").src;
    document.querySelector(".ffab-shot-img").click();
    await sleep(100);
    document.querySelector('#ffab-editor [data-ed="move"]').click();
    check("the toolbar guides the move tool", $("ffab-ed-hint").textContent.indexOf("reposition") !== -1);
    pe3("pointerdown", 135, 95); // centre of the blurred region
    pe3("pointermove", 120, 90);
    pe3("pointerup", 105, 85); // delta (-30, -10)
    document.querySelector('#ffab-editor [data-ed="save"]').click();
    await sleep(250);
    const blurNow = rec().shots[0].marks.find((m) => m.tool === "blur");
    const [mfx, mfy] = toNat(70, 50); // blur from (100,60) moved by (-30,-10)
    check("the move tool repositions a drawn mark",
      !!blurNow && Math.abs(blurNow.from[0] - mfx) <= 2 && Math.abs(blurNow.from[1] - mfy) <= 2,
      JSON.stringify(blurNow && blurNow.from));
    const [ocx, ocy] = toNat(135, 95); // old centre: blur moved away, gradient back
    check("the moved mark lands in the composite",
      (await pxAt(document.querySelector(".ffab-shot-img").src, ocx, ocy)) !== (await pxAt(imgPreMove, ocx, ocy)));

    window.__export = ""; // the copy chain is async (toBlob) — wait for a FRESH export
    click($("ffab-dr-copy"));
    let flashWait = 0; // the flash follows the real-time toBlob chain — poll for it
    while (flashWait < 4000 && $("ffab-dr-copy").textContent.indexOf("Copied") === -1) {
      await sleep(50);
      flashWait += 50;
    }
    check("copy button says what happened",
      $("ffab-dr-copy").textContent.indexOf("Copied") !== -1, $("ffab-dr-copy").textContent);
    let expWaitB = 0;
    while (expWaitB < 4000 && !window.__export) {
      await sleep(100);
      expWaitB += 100;
    }
    check("the brief embeds the screenshots as markdown images (relative files, no base64)",
      window.__export.indexOf("## Screenshots") !== -1 &&
        window.__export.indexOf("![") !== -1 &&
        window.__export.indexOf("](feedback-page-shot-1.png)") !== -1 &&
        window.__export.indexOf("data:image/png;base64,") === -1);
    let dlWait = 0;
    while (dlWait < 3000 && window.__downloads.length === 0) {
      await sleep(100); // toBlob encodes off the virtual clock — poll for it
      dlWait += 100;
    }
    check("copying the brief also saves the screenshot files for attaching",
      window.__downloads.indexOf("feedback-page-shot-1.png") !== -1,
      JSON.stringify(window.__downloads));
    check("copying carries text and image together",
      (window.__clipTypes || []).indexOf("text/plain") !== -1 &&
        (window.__clipTypes || []).indexOf("image/png") !== -1,
      JSON.stringify(window.__clipTypes));
    await sleep(1700);

    // Save → 📷 png writes each shot as a real file the agent can view
    click($("ffab-dr-save"));
    await sleep(30);
    check("save offers the png option", !!$("ffab-dr-fmt-png"));
    click($("ffab-dr-fmt-png"));
    let waited = 0;
    while (waited < 3000 && window.__downloads.length === 0) {
      await sleep(100); // toBlob encodes off the virtual clock — poll for it
      waited += 100;
    }
    check("saving images downloads each shot as a PNG file",
      window.__downloads.indexOf("feedback-page-shot-1.png") !== -1,
      JSON.stringify(window.__downloads));

    // the per-shot copy button puts the (annotated) image on the clipboard
    const clipsBefore = window.__clipImages || 0;
    document.querySelector('[data-act="shot-copy"]').click();
    let clipWait2 = 0;
    while (clipWait2 < 3000 && (window.__clipImages || 0) <= clipsBefore) {
      await sleep(100);
      clipWait2 += 100;
    }
    check("the shot copy button copies the image", (window.__clipImages || 0) > clipsBefore);

    // the clipboard fallback: with the async image API broken, copying falls
    // back to selecting an <img> and execCommand("copy")
    const realWrite = navigator.clipboard.write;
    navigator.clipboard.write = () => Promise.reject(new Error("image types unsupported"));
    let execCopies = 0;
    const realExec = document.execCommand;
    document.execCommand = (cmd) => { if (cmd === "copy") execCopies++; return true; };
    document.querySelector('[data-act="shot-copy"]').click();
    let fbWait = 0;
    while (fbWait < 3000 && execCopies === 0) {
      await sleep(100);
      fbWait += 100;
    }
    navigator.clipboard.write = realWrite;
    document.execCommand = realExec;
    check("copying falls back to the execCommand image trick", execCopies > 0);

    // Paste-back: the JSON record carries the shot, and Load restores it —
    // alongside everything else already in the record.
    const carried = JSON.stringify({ ...rec(), shots: rec().shots });
    document.querySelector('[data-act="shot-del"]').click();
    await sleep(60);
    check("deleting the shot empties the list",
      rec().shots.length === 0 && $("ffab-dr-shots").classList.contains("ffab-hidden"));
    click($("ffab-dr-load"));
    $("ffab-dr-loadtext").value = carried;
    click($("ffab-dr-load-go"));
    await sleep(80);
    check("pasting the JSON restores the screenshot",
      rec().shots.length === 1 && rec().shots[0].note === "check the overlap" &&
        !!document.querySelector(".ffab-shot-img"));
    document.querySelector('[data-act="shot-del"]').click();
    await sleep(60);

    // 9. re-injecting after an extension update: the old instance's listener is
    //    dead (it belonged to the previous version), and the script must retire
    //    the old instance and re-arm — with no flag to clear, or the toolbar
    //    toggle lands on no live listener. That was the "click, nothing
    //    happens" bug.
    msgListener = null; // the update killed the old version's listener
    const script = document.createElement("script");
    await new Promise((res) => { script.onload = res; script.src = "content.js"; document.body.appendChild(script); });
    await sleep(60);
    check("re-inject restores the steps",
      !!$("ffab-dr-steps") && $("ffab-dr-steps").textContent.indexOf("Steps to reproduce (4)") !== -1);
    check("re-inject restores the review", $("ffab-dr-review-note").value === REVIEW);
    check("re-inject leaves one drawer", document.querySelectorAll("#ffab-drawer").length === 1);
    // The re-armed instance answers the toolbar toggle — this is the
    // "clicked after an update, nothing happened" regression: before the
    // teardown design, the re-injected script bailed on its loaded-flag and no
    // live listener remained, so these calls did nothing at all.
    check("re-inject reinstated the pill", !$("ffab-fab").classList.contains("ffab-hidden"));
    msgListener({ type: "ffab:toggle" });
    check("the toggle answers after re-inject (pill away)", $("ffab-fab").classList.contains("ffab-hidden"));
    msgListener({ type: "ffab:toggle" });
    check("the toggle answers after re-inject (pill back)", !$("ffab-fab").classList.contains("ffab-hidden"));

    // 10. Clear all asks in place with an explicit ✓/✕ — no dialog — then
    // takes the walkthrough with it: steps, review, remarks, basket
    const dialogsBefore = (window.__confirms || []).length;
    click($("ffab-dr-clear"));
    await sleep(50);
    check("clear all asks before wiping",
      rec().steps.length === 4 && !$("ffab-dr-ask").classList.contains("ffab-hidden")
        && $("ffab-dr-clear").classList.contains("ffab-hidden"));
    check("clear all raises no dialog",
      (window.__confirms || []).length === dialogsBefore && (window.__alerts || []).length === 0,
      JSON.stringify([window.__confirms || [], window.__alerts || []]));
    click($("ffab-dr-ask-no"));
    await sleep(30);
    check("cross cancels the wipe",
      $("ffab-dr-ask").classList.contains("ffab-hidden")
        && !$("ffab-dr-clear").classList.contains("ffab-hidden")
        && rec().steps.length === 4);
    click($("ffab-dr-clear"));
    await sleep(30);
    click($("ffab-dr-ask-yes"));
    await sleep(50);
    check("tick clears", rec().steps.length === 0);
    check("clear all empties the stored steps", rec().steps.length === 0, JSON.stringify(rec().steps));
    check("clear all empties the stored review", rec().review === "", JSON.stringify(rec().review));
    check("clear all empties remarks and basket",
      rec().annotations.length === 0 && rec().basket.length === 0);
    check("clear all empties the page notes", rec().notes.length === 0, JSON.stringify(rec().notes));
    check("clear all hides the steps section", $("ffab-dr-steps").classList.contains("ffab-hidden"));
    check("clear all empties the steps list", $("ffab-dr-steps").innerHTML === "");
    check("clear all empties the review box", $("ffab-dr-review-note").value === "");
    check("clear all hides the review box", $("ffab-dr-review").classList.contains("ffab-hidden"));
    check("clear all hides itself", $("ffab-dr-clear").classList.contains("ffab-hidden"));

    // 11. the steps section's own clear drops the steps and nothing else
    click($("ffab-dr-step"));
    click($("add-user"));
    click($("email"));
    await sleep(30);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await sleep(30);
    check("a second run records again", rec().steps.length === 2, JSON.stringify(rec().steps.length));
    const stepClear = $("ffab-dr-steps").querySelector('[data-act="steps-clear"]');
    check("the steps section offers its own clear", !!stepClear);
    click(stepClear);
    await sleep(30);
    check("steps clear empties the steps", rec().steps.length === 0);
    check("steps clear hides the section", $("ffab-dr-steps").classList.contains("ffab-hidden"));
    check("steps clear empties the list", $("ffab-dr-steps").innerHTML === "");

    // 12. the ask stands down when cancelled, and never clears on its own
    click($("ffab-dr-step"));
    click($("add-user"));
    await sleep(30);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await sleep(30);
    check("a third run records again", rec().steps.length === 1);
    click($("ffab-dr-clear"));
    check("clear all asks", !$("ffab-dr-ask").classList.contains("ffab-hidden"));
    click($("ffab-dr-ask-no"));
    await sleep(30);
    check("cross stands the ask down",
      $("ffab-dr-ask").classList.contains("ffab-hidden")
        && !$("ffab-dr-clear").classList.contains("ffab-hidden"));
    check("the cancelled ask did not clear anything", rec().steps.length === 1);

    // 13. locating something the view has moved on from reports on its own button
    const alertCount = (window.__alerts || []).length;
    $("add-user").remove();
    const locateBtn = $("ffab-dr-steps").querySelector('[data-act="step-locate"]');
    click(locateBtn);
    await sleep(30);
    check("a locate that fails says so on its button",
      locateBtn.textContent.indexOf("not here") !== -1, locateBtn.textContent);
    check("a locate that fails raises no dialog", (window.__alerts || []).length === alertCount);

    // 13b. Save swaps in place for a format choice; Esc restores the button
    click($("ffab-dr-save"));
    check("save offers md or json",
      !$("ffab-dr-fmt").classList.contains("ffab-hidden") && $("ffab-dr-save").classList.contains("ffab-hidden"));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await sleep(30);
    check("Esc restores the save button",
      $("ffab-dr-fmt").classList.contains("ffab-hidden") && !$("ffab-dr-save").classList.contains("ffab-hidden"));

    // 14. Load round-trips the record through pasted JSON — the way a review
    //     travels between people: Save copies JSON, Load pastes it back
    click($("ffab-dr-load"));
    await sleep(30);
    check("load opens the paste box",
      !$("ffab-dr-loadbox").classList.contains("ffab-hidden")
        && $("ffab-dr-loadnote").textContent.indexOf("replaces") !== -1);
    const fileRec = {
      app: "feedback-for-llm",
      format: 1,
      annotations: [
        { num: 1, status: "open", note: "loaded from paste", selector: "#email",
          label: "input “Email”", docCtx: "Invoice scanner · " + location.pathname, content: "", at: new Date().toISOString() },
      ],
      seq: 2,
      basket: [],
      steps: [
        { selector: "#save", label: "button “Save”", docCtx: "Invoice scanner · " + location.pathname, content: "", at: new Date().toISOString() },
      ],
      review: "loaded review",
    };
    $("ffab-dr-loadtext").value = JSON.stringify(fileRec);
    click($("ffab-dr-load-go"));
    await sleep(80);
    check("load replaces the record",
      rec().annotations.length === 1 && rec().annotations[0].note === "loaded from paste");
    check("a record without rects still gets markers (live fallback)",
      [...document.querySelectorAll("#ffab-markers .ffab-marker")].some((m) => m.textContent === "1"));
    check("load restores steps, review, and seq",
      rec().steps.length === 1 && rec().review === "loaded review" && rec().seq === 2);
    check("the review box shows the loaded review", $("ffab-dr-review-note").value === "loaded review");
    check("load closes the box and reports on its own button",
      $("ffab-dr-loadbox").classList.contains("ffab-hidden")
        && $("ffab-dr-load").textContent.indexOf("Loaded") !== -1,
      $("ffab-dr-load").textContent);
    // and bad JSON is refused, not fatal
    click($("ffab-dr-load"));
    await sleep(30);
    $("ffab-dr-loadtext").value = "{\\"nope\\":true}";
    click($("ffab-dr-load-go"));
    await sleep(80);
    check("a non-feedback JSON is refused without touching the record",
      rec().annotations.length === 1 && $("ffab-dr-load-go").textContent.indexOf("Not a feedback") !== -1,
      $("ffab-dr-load-go").textContent);
    click($("ffab-dr-load-cancel"));
    await sleep(30);
    check("cancel closes the paste box", $("ffab-dr-loadbox").classList.contains("ffab-hidden"));

    // 15. site scope: a remark recorded on another page of the same origin
    //     survives navigation — it shows in the drawer, but away from its
    //     page it paints no badge and no outline. Seeded as a legacy
    //     per-page record and folded in by re-injecting the script (exactly
    //     what an extension update does in a live tab).
    window.__store()["ffab:file:///other.html"] = {
      annotations: [
        { num: 7, status: "open", note: "other page remark", selector: "#add-user",
          label: "button \\"Add user\\"", docCtx: "Other \\u00b7 /other.html", content: "", at: "2024-01-01T00:00:00.000Z" },
      ],
      seq: 8, basket: [], steps: [], review: "", shots: [],
    };
    if (window.__ffabTeardown) window.__ffabTeardown();
    const reinject = document.createElement("script");
    reinject.src = "content.js";
    document.body.appendChild(reinject);
    let foldWait = 0;
    while (foldWait < 3000 && window.__store()["ffab:file:///other.html"]) {
      await sleep(50); // load() must read, fold, save, then drop the old key
      foldWait += 50;
    }
    check("a legacy per-page record is folded into the site record",
      !window.__store()["ffab:file:///other.html"] && rec().annotations.length === 2,
      JSON.stringify(Object.keys(window.__store())));
    const folded = rec().annotations.filter((a) => a.note === "other page remark")[0];
    check("the folded remark keeps the page it was picked on",
      !!folded && folded.page === "file:///other.html", JSON.stringify(folded));
    check("folded remarks are renumbered to unique numbers",
      rec().annotations.every((a, i) => a.num === i + 1),
      JSON.stringify(rec().annotations.map((a) => a.num)));
    check("both remarks show in the drawer on this page",
      document.querySelectorAll("#ffab-dr-list .ffab-ann").length === 2);
    check("away from its page a remark wears no number badge",
      document.querySelectorAll("#ffab-markers .ffab-marker").length === 1 &&
        document.querySelector("#ffab-markers .ffab-marker").textContent === "2");
    check("away from its page a remark draws no outline",
      document.querySelectorAll("#ffab-boxes .ffab-box").length === 1);

    // 16. the badge's popover can delete its own remark, and the pill can
    //     clear everything with an inline confirm.
    const marker2 = [...document.querySelectorAll("#ffab-markers .ffab-marker")].find((m) => m.textContent === "2");
    click(marker2);
    await sleep(30);
    check("the badge popover offers delete on an existing remark",
      !$("ffab-ap-del").classList.contains("ffab-hidden"));
    click($("ffab-ap-del"));
    await sleep(30);
    check("delete from the badge removes the remark",
      rec().annotations.length === 1 && $("ffab-pop").classList.contains("ffab-hidden"),
      JSON.stringify(rec().annotations.map((a) => a.num)));
    // a fresh pick has nothing to delete yet
    click($("ffab-dr-pick"));
    click($("email"));
    await sleep(60);
    check("a fresh pick hides the delete button", $("ffab-ap-del").classList.contains("ffab-hidden"));
    click($("ffab-ap-cancel"));
    await sleep(30);
    // the pill carries a clear ✕ whenever there is something to clear
    check("the pill shows its clear affordance when there is something to clear",
      !$("ffab-fab-clear").classList.contains("ffab-hidden"));
    click($("ffab-fab-clear"));
    await sleep(30);
    check("the pill asks in place before wiping",
      $("ffab-fab").classList.contains("ffab-asking") &&
        $("ffab-fab-clear").classList.contains("ffab-hidden"));
    click($("ffab-fab-ask-no"));
    await sleep(30);
    check("the pill's cross cancels the wipe",
      !$("ffab-fab").classList.contains("ffab-asking") && rec().annotations.length === 1);
    click($("ffab-fab-clear"));
    await sleep(30);
    click($("ffab-fab-ask-yes"));
    await sleep(50);
    check("the pill's tick clears everything",
      rec().annotations.length === 0 && rec().steps.length === 0 && rec().notes.length === 0 &&
        rec().shots.length === 0 && rec().review === "" && rec().basket.length === 0,
      JSON.stringify(Object.keys(rec())));
    check("the pill hides its clear affordance once everything is gone",
      $("ffab-fab-clear").classList.contains("ffab-hidden"));
    check("the pill reports the clear on its own label",
      $("ffab-fab-label").textContent.indexOf("Cleared") !== -1,
      $("ffab-fab-label").textContent);

    const out = document.createElement("pre");
    out.id = "result";
    out.textContent = "RESULTS\\n" + log.join("\\n") + "\\nEXPORT_START\\n" + md + "\\nEXPORT_END";
    document.body.appendChild(out);
  }

  run().catch((e) => {
    const out = document.createElement("pre");
    out.id = "result";
    out.textContent = "RESULTS\\n" + log.join("\\n") + "\\nTHREW " + ((e && e.stack) || e);
    document.body.appendChild(out);
  });
`;

function encodeVlq(num) {
  const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let v = num < 0 ? ((-num) << 1) | 1 : num << 1;
  let out = "";
  do {
    let digit = v & 31;
    v >>>= 5;
    if (v > 0) digit |= 32;
    out += B64[digit];
  } while (v > 0);
  return out;
}

/** Minimal v3 inline source map: [genLine, genCol, srcLine, srcCol] (1-based). */
function inlineMap(source, mappings, sourcesContent) {
  const sorted = [...mappings].sort((a, b) => a[0] - b[0]);
  const rows = Array.from({ length: sorted[sorted.length - 1][0] }, () => []);
  let prevLine = 0, prevCol = 0;
  for (const [genLine, genCol, srcLine, srcCol] of sorted) {
    rows[genLine - 1].push(
      encodeVlq(genCol - 1) + encodeVlq(0) + encodeVlq(srcLine - 1 - prevLine) + encodeVlq(srcCol - 1 - prevCol),
    );
    prevLine = srcLine - 1;
    prevCol = srcCol - 1;
  }
  const json = JSON.stringify({
    version: 3,
    sources: [source],
    ...(sourcesContent ? { sourcesContent: [sourcesContent] } : {}),
    mappings: rows.map((r) => r.join(",")).join(";"),
  });
  return `data:application/json;base64,${Buffer.from(json, "utf8").toString("base64")}`;
}

function harnessHtml() {
  const viteMap = inlineMap("src/components/CheckoutDrawer.tsx", [[42, 7, 42, 7], [96, 12, 42, 11]]);
  const nextMap = inlineMap(
    "/Users/z/Documents/muslimaidmalaysia-site/src/features/checkout/CheckoutDrawer.tsx",
    [[176, 104, 126, 12]],
    // Real dev maps inline sourcesContent, pushing the base64 blob past 8 KB.
    "x".repeat(12000),
  );
  const rscMap = inlineMap("webpack-internal:///(rsc)/./src/app/(public)/layout.tsx", [[18, 88, 18, 10]]);
  const wpMap = inlineMap("webpack://_N_E/./src/components/CheckoutDrawer.tsx", [[54, 9, 50, 5]]);
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Invoice scanner</title>
<link rel="stylesheet" href="feedback.css">
<style>
  body { font: 14px system-ui; padding: 40px; }
  .card { border: 1px solid #ddd; padding: 16px; width: 320px; }
  input, button { font: inherit; }
</style>
</head>
<body>
  <h1>Invoices</h1>
  <div class="card">
    <button id="add-user">Add user</button>
    <input id="email" placeholder="Email">
    <button id="save">Save</button>
    <select id="demo-select"><option>One</option><option>Two</option></select>
    <div style="position:relative;height:50px;margin-top:8px">
      <div id="layer-back" style="position:absolute;inset:0;background:#fee">back</div>
      <div id="layer-front" style="position:absolute;inset:0">front</div>
    </div>
    <iframe id="demo-frame" srcdoc="<button id='in-frame-btn'>Inside frame</button>"></iframe>
  </div>
  <div class="card">
    <button id="react-btn">React button</button>
    <button id="react18-btn">React 18 button</button>
    <button id="react19-btn">React 19 button</button>
    <button id="react19-webpack-btn">React 19 webpack button</button>
    <button id="react19-next-btn">React 19 Next.js button</button>
    <button id="react19-rsc-btn">React 19 RSC button</button>
    <button id="react19-ff-btn">React 19 Firefox button</button>
    <button id="react19-chunk-btn">React 19 chunk button</button>
    <button id="react19-nomap-btn">React 19 unmapped button</button>
    <button id="min-btn">Minified button</button>
    <button id="shortname-btn">Short name button</button>
    <button id="data-btn" data-component="src/components/DataBtn.tsx">Data button</button>
  </div>
  <script>
    // Stand in for React: pin fibers on the buttons exactly the way React
    // does (__reactFiber$<random>), so describeElement's fiber walk reads
    // something real. react-btn is a dev build (real name + __source);
    // react18-btn uses fiber._debugSource; react19-* use fiber._debugStack;
    // min-btn is a production build (names minified to one-letters).
    (function () {
      // Serve real inline source maps for the React 19 fixtures: SWC/esbuild
      // expand JSX so generated lines (96, 176) differ from source lines (42, 126).
      var CHUNK_URL = "http://localhost:3001/_next/static/chunks/app/layout.js";
      var fakeFiles = {
        "http://localhost:5173/src/components/CheckoutDrawer.tsx?t=172":
          "jsxDEV()\\n//# sourceMappingURL=${viteMap}",
        "http://localhost:5173/src/components/CheckoutDrawer.tsx":
          "jsxDEV()\\n//# sourceMappingURL=${viteMap}",
        "http://localhost:3001/_next/static/chunks/app/layout.js":
          "eval(" + JSON.stringify("jsxDEV()\\n//# sourceMappingURL=${nextMap}\\n//# sourceURL=webpack-internal:///(app-pages-browser)/./src/features/checkout/CheckoutDrawer.tsx") + ")\\n" +
          "eval(" + JSON.stringify("jsxDEV()\\n//# sourceMappingURL=${rscMap}\\n//# sourceURL=webpack-internal:///(rsc)/./src/app/(public)/layout.tsx") + ")\\n" +
          "eval(" + JSON.stringify("jsxDEV()\\n//# sourceMappingURL=${wpMap}\\n//# sourceURL=webpack://_N_E/./src/components/CheckoutDrawer.tsx") + ")",
      };
      var realEntries = performance.getEntriesByType.bind(performance);
      performance.getEntriesByType = function (type) {
        return type === "resource" ? [{ name: CHUNK_URL }] : realEntries(type);
      };
      window.fetch = function (url) {
        var u = String(url);
        if (Object.prototype.hasOwnProperty.call(fakeFiles, u)) {
          return Promise.resolve({ ok: true, text: function () { return Promise.resolve(fakeFiles[u]); } });
        }
        return Promise.resolve({ ok: false, text: function () { return Promise.resolve(""); } });
      };

      function PricingCard() {}
      function SegmentViewNode() {}
      function t() {}
      function e() {}
      var rb = document.getElementById("react-btn");
      var host = { type: "button", memoizedProps: {}, return: null };
      host.return = {
        type: PricingCard,
        memoizedProps: { __source: { fileName: "src/components/PricingCard.tsx", lineNumber: 42 } },
        return: null,
      };
      rb["__reactFiber$test"] = host;
      var r18 = document.getElementById("react18-btn");
      var h18 = { type: "button", memoizedProps: {}, return: null };
      h18.return = {
        type: SegmentViewNode,
        memoizedProps: {},
        _debugSource: { fileName: "src/components/CheckoutDrawer.tsx", lineNumber: 88 },
        return: null,
      };
      r18["__reactFiber$test"] = h18;
      var r19 = document.getElementById("react19-btn");
      var h19 = { type: "button", memoizedProps: {}, return: null };
      h19.return = {
        type: SegmentViewNode,
        memoizedProps: {},
        _debugStack: { stack:
          "Error: react-stack-top-frame\\n" +
          "    at jsxDEV (http://localhost:5173/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=abc123:45:10)\\n" +
          "    at SegmentViewNode (http://localhost:5173/src/components/CheckoutDrawer.tsx?t=172:96:12)\\n" +
          "    at renderWithHooks (http://localhost:5173/node_modules/.vite/deps/chunk-XYZ.js?v=abc123:111:20)" },
        return: null,
      };
      r19["__reactFiber$test"] = h19;
      var r19w = document.getElementById("react19-webpack-btn");
      var h19w = { type: "button", memoizedProps: {}, return: null };
      h19w.return = {
        type: SegmentViewNode,
        memoizedProps: {},
        _debugStack: { stack:
          "Error: react-stack-top-frame\\n" +
          "    at jsxDEV (http://localhost:3000/_next/static/chunks/webpack.js:1:1)\\n" +
          "    at SegmentViewNode (webpack://_N_E/./src/components/CheckoutDrawer.tsx?:54:9)" },
        return: null,
      };
      r19w["__reactFiber$test"] = h19w;
      var r19n = document.getElementById("react19-next-btn");
      var h19n = { type: "div", memoizedProps: {}, return: null };
      h19n.return = {
        type: SegmentViewNode,
        memoizedProps: {},
        _debugStack: { stack:
          "Error: react-stack-top-frame\\n" +
          "    at exports.jsxDEV (webpack-internal:///(app-pages-browser)/./node_modules/next/dist/compiled/react/cjs/react-jsx-dev-runtime.development.js:321:13)\\n" +
          "    at CheckoutDrawerContent (webpack-internal:///(app-pages-browser)/./src/features/checkout/CheckoutDrawer.tsx:176:104)\\n" +
          "    at Object.react_stack_bottom_frame (webpack-internal:///(app-pages-browser)/./node_modules/next/dist/compiled/react-dom/cjs/react-dom-client.development.js:23584:20)" },
        return: null,
      };
      r19n["__reactFiber$test"] = h19n;
      var r19rsc = document.getElementById("react19-rsc-btn");
      var h19rsc = { type: "button", memoizedProps: {}, return: null };
      h19rsc.return = {
        type: SegmentViewNode,
        memoizedProps: {},
        _debugStack: { stack:
          "Error: react-stack-top-frame\\n" +
          "    at fakeJSXCallSite (webpack-internal:///(app-pages-browser)/./node_modules/next/dist/compiled/react-server-dom-webpack/cjs/react-server-dom-webpack-client.browser.development.js:2594:14)\\n" +
          "    at PublicLayout (about://React/Server/webpack-internal:///(rsc)/./src/app/(public)/layout.tsx?12:18:88)" },
        return: null,
      };
      r19rsc["__reactFiber$test"] = h19rsc;
      var r19ff = document.getElementById("react19-ff-btn");
      var h19ff = { type: "button", memoizedProps: {}, return: null };
      h19ff.return = {
        type: SegmentViewNode,
        memoizedProps: {},
        _debugStack: { stack:
          "jsxDEV@http://localhost:5173/node_modules/.vite/deps/react_jsx-dev-runtime.js:45:10\\n" +
          "SegmentViewNode@http://localhost:5173/src/components/CheckoutDrawer.tsx:42:7\\n" +
          "@http://localhost:5173/src/main.tsx:5:1" },
        return: null,
      };
      r19ff["__reactFiber$test"] = h19ff;
      var r19c = document.getElementById("react19-chunk-btn");
      var h19c = { type: "button", memoizedProps: {}, return: null };
      h19c.return = {
        type: SegmentViewNode,
        memoizedProps: {},
        _debugStack: { stack:
          "Error: react-stack-top-frame\\n" +
          "    at jsxDEV (http://localhost:3000/_next/static/chunks/webpack.js:1:1)\\n" +
          "    at SegmentViewNode (http://localhost:3000/_next/static/chunks/_0abc123._.js:120:4)" },
        return: null,
      };
      r19c["__reactFiber$test"] = h19c;
      var r19u = document.getElementById("react19-nomap-btn");
      var h19u = { type: "button", memoizedProps: {}, return: null };
      h19u.return = {
        type: SegmentViewNode,
        memoizedProps: {},
        _debugStack: { stack:
          "Error: react-stack-top-frame\\n" +
          "    at SegmentViewNode (webpack-internal:///(app-pages-browser)/./src/features/checkout/Unmapped.tsx:50:10)" },
        return: null,
      };
      r19u["__reactFiber$test"] = h19u;
      var mb = document.getElementById("min-btn");
      function Ha() {}
      function Y0() {}
      function Vv$1() {}
      var mhost = { type: "button", memoizedProps: {}, return: null };
      mhost.return = { type: Ha, memoizedProps: {}, return: { type: Y0, memoizedProps: {}, return: { type: Vv$1, memoizedProps: {}, return: { type: t, memoizedProps: {}, return: { type: e, memoizedProps: {}, return: null } } } } };
      mb["__reactFiber$test"] = mhost;
      // shortname-btn: a genuinely short but REAL component name must survive
      var sn = document.getElementById("shortname-btn");
      var shost = { type: "button", memoizedProps: {}, return: null };
      function Nav() {}
      shost.return = { type: Nav, memoizedProps: {}, return: null };
      sn["__reactFiber$test"] = shost;
    })();
  </script>
<script>
${HARNESS_JS}
</script>
</body>
</html>
`;
}

/* ---------------- run ---------------- */

const chrome = findChrome();
if (!chrome) {
  console.error(
    "check-behaviour: no Chrome/Chromium found.\n" +
      "  Install one, or point at it:  node check-behaviour.mjs --chrome /path/to/chrome",
  );
  process.exit(2);
}

const dir = await mkdtemp(join(tmpdir(), "ffab-behaviour-"));
await Promise.all([
  copyFile(join(here, "src/content.js"), join(dir, "content.js")),
  copyFile(join(here, "src/feedback.css"), join(dir, "feedback.css")),
  writeFile(join(dir, "index.html"), harnessHtml()),
]);

let dom;
try {
  dom = execFileSync(
    chrome,
    [
      "--headless",
      "--disable-gpu",
      "--no-sandbox",
      "--allow-file-access-from-files",
      "--virtual-time-budget=20000",
      "--dump-dom",
      `file://${join(dir, "index.html")}`,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
} catch (err) {
  console.error(`check-behaviour: could not run ${chrome}\n${err.message}`);
  if (!flag("--keep")) await rm(dir, { recursive: true, force: true });
  process.exit(2);
}

const match = dom.match(/<pre id="result">([\s\S]*?)<\/pre>/);
if (!match) {
  console.error(
    "check-behaviour: the harness never reported back — the page likely threw before it\n" +
      "could run. The generated document is kept for inspection:\n" +
      `  open "${join(dir, "index.html")}"`,
  );
  process.exit(2);
}

const unescape = (s) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");

const report = unescape(match[1]);
const exportText = report.split("EXPORT_START\n")[1]?.split("\nEXPORT_END")[0] ?? "";
const lines = report.split("\n").filter((l) => /^(PASS|FAIL|THREW)/.test(l));
const failed = lines.filter((l) => l.startsWith("FAIL") || l.startsWith("THREW"));

if (!flag("--keep")) await rm(dir, { recursive: true, force: true });
else console.log(`check-behaviour: harness kept in ${dir}\n`);

console.log(lines.map((l) => `  ${l.toLowerCase().startsWith("fail") ? "FAIL" : l.startsWith("THREW") ? "THREW" : "ok  "} ${l.replace(/^(PASS|FAIL|THREW) /, "")}`).join("\n"));

if (failed.length || !exportText) {
  console.error(`\ncheck-behaviour: ${failed.length || "no"} failure(s) driving src/content.js`);
  if (exportText) {
    console.error("\n--- the brief it exported ---");
    console.error(exportText.trimEnd());
  }
  process.exit(1);
}

if (flag("--verbose")) {
  console.log("\n--- the brief it exported ---");
  console.log(exportText.trimEnd());
}
console.log(`\ncheck-behaviour: OK (${lines.length} assertions, ${chrome})`);
