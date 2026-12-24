#!/usr/bin/env node
/**
 * Behaviour check for the toolbar-click → pill flow in src/background.js.
 *
 * "Sometimes when I click the button on the Firefox toolbar, the pill never
 * appears" had two stacked causes, both pinned here:
 *  1. (v1.2.2) The click sent `ffab:toggle` but the content script only
 *     listens from document_idle — a click on a loading tab rejected and was
 *     dropped. Fix: inject content.js on demand and resend.
 *  2. (v1.2.3) A tab open across an extension update kept an instance whose
 *     listener died with the old version, and re-injection no-opped on a
 *     loaded-flag. Fix: content.js retires the previous instance via
 *     __ffabTeardown and re-arms.
 *
 * background.js serves both Firefox (MV2: browserAction + tabs.executeScript)
 * and Chrome (MV3: action + scripting.executeScript) through feature
 * detection, so every scenario runs twice — once per API flavor — and the
 * injection call shape is asserted per flavor.
 *
 * This check loads the real background.js in Node with only `browser`
 * stubbed, then clicks the toolbar button under five tab conditions and
 * asserts what must happen — including that a failure is VISIBLE: a click
 * that cannot reach any content script flashes E1/E2 on the toolbar badge
 * instead of failing silently.
 *
 * Usage:  node check-toggle.mjs            # checks src/
 *         node check-toggle.mjs --dir <path>
 */
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const dirFlag = process.argv.indexOf("--dir");
const target = resolve(here, dirFlag !== -1 ? process.argv[dirFlag + 1] : "src");

/* ---------------- stubbed browser ---------------- */

// One stub per scenario and API flavor. `sendMessage`/`executeScript` are the
// scripted behaviours; `calls` records every invocation for the assertions.
// Each flavor defines ONLY its own API names — background.js feature-detects
// with `browser.action ?? browser.browserAction`, so a stray key on the wrong
// stub would silently switch the branch being tested.
function makeBrowser(flavor, { onSend, onInject, onCapture } = {}) {
  const calls = { sendMessage: [], executeScript: [], badge: [], setPopup: [], capture: [] };
  const listeners = { updated: [], activated: [] };
  const button =
    flavor === "chrome"
      ? {
          action: {
            onClicked: { addListener: (fn) => (browser.__click = fn) },
            setBadgeText: (opts) => calls.badge.push(opts.text),
            setBadgeBackgroundColor: () => {},
            setPopup: async (opts) => void calls.setPopup.push(opts),
          },
        }
      : {
          browserAction: {
            onClicked: { addListener: (fn) => (browser.__click = fn) },
            setBadgeText: (opts) => calls.badge.push(opts.text),
            setBadgeBackgroundColor: () => {},
            setPopup: async (opts) => void calls.setPopup.push(opts),
          },
        };
  const browser = {
    ...button,
    runtime: {
      getManifest: () => ({ version: "0.0.0" }),
      onMessage: { addListener: (fn) => (browser.__onMessage = fn) },
    },
    tabs: {
      onUpdated: { addListener: (fn) => listeners.updated.push(fn) },
      onActivated: { addListener: (fn) => listeners.activated.push(fn) },
      onRemoved: { addListener: () => {} },
      get: async (id) => ({ id, url: browser.__tabUrls?.[id] }),
      captureVisibleTab: async (...args) => {
        calls.capture.push(args);
        return onCapture ? onCapture(args) : "data:image/png;base64,capture";
      },
      sendMessage: async (...args) => {
        calls.sendMessage.push(args);
        return onSend(calls.sendMessage.length, args);
      },
      executeScript: async (...args) => {
        calls.executeScript.push(args);
        return onInject(calls.executeScript.length, args);
      },
    },
    __listeners: listeners,
  };
  if (flavor === "chrome") {
    // Chrome's MV3 stub keeps tabs.executeScript absent-ish (it records, but
    // background.js must prefer `scripting`); the assertion reads the call.
    browser.scripting = {
      executeScript: async (...args) => {
        calls.executeScript.push(args);
        return onInject(calls.executeScript.length, args);
      },
    };
  }
  return { browser, calls };
}

/** Run background.js's real click handler against a scripted tab. */
async function clickTab(flavor, script) {
  const { browser, calls } = makeBrowser(flavor, script);
  const timers = [];
  const ctx = vm.createContext({
    browser,
    console,
    setTimeout: (fn, ms) => (timers.push([fn, ms]), timers.length),
  });
  vm.runInContext(await readFile(join(target, "background.js"), "utf8"), ctx, {
    filename: "background.js",
  });
  await browser.__click({ id: 7, url: "https://example.test/page" });
  timers.forEach(([fn]) => fn()); // fire the badge-clear timeouts
  return calls;
}

/** The injection call shape each flavor must produce (or null when none). */
function injectedFile(calls, flavor) {
  if (!calls.executeScript.length) return null;
  const arg = calls.executeScript[0][flavor === "chrome" ? 0 : 1];
  if (flavor === "chrome") {
    return arg?.target?.tabId === 7 && arg?.files?.[0] === "/content.js" ? "/content.js" : undefined;
  }
  return arg?.file === "/content.js" && arg?.runAt === "document_idle" ? "/content.js" : undefined;
}

const problems = [];
const fail = (name, detail) => problems.push(`${name}: ${detail}`);
const FLAVORS = ["firefox", "chrome"];

for (const flavor of FLAVORS) {
  const tag = flavor === "chrome" ? "chrome  " : "";

  // 1. Content script already listening (page long since loaded) — plain relay,
  //    no injection, no badge.
  {
    const calls = await clickTab(flavor, { onSend: () => {}, onInject: () => {} });
    const ok =
      calls.sendMessage.length === 1 &&
      calls.sendMessage[0][0] === 7 &&
      calls.sendMessage[0][1]?.type === "ffab:toggle" &&
      calls.executeScript.length === 0 &&
      calls.badge.length === 0;
    if (ok) console.log(`  ok   ${tag}ready tab        → toggle relayed, nothing injected`);
    else fail(`${flavor} ready tab`, `expected 1 sendMessage (toggle), 0 executeScript, 0 badge; got ${calls.sendMessage.length}/${calls.executeScript.length}/${JSON.stringify(calls.badge)}`);
  }

  // 2. Script not there yet (tab still loading): inject content.js and resend.
  {
    let delivered = false;
    const calls = await clickTab(flavor, {
      onSend: (n) => {
        if (n === 1) throw new Error("Could not establish connection. Receiving end does not exist.");
        delivered = true;
      },
      onInject: () => {},
    });
    const injected = injectedFile(calls, flavor) === "/content.js";
    const ok = injected && calls.sendMessage.length === 2 && delivered && calls.badge.length === 0;
    if (ok) console.log(`  ok   ${tag}loading tab      → content.js injected, toggle resent and delivered`);
    else fail(`${flavor} loading tab`, `injected=${JSON.stringify(calls.executeScript[0] ?? null)}, sendMessage calls=${calls.sendMessage.length}, delivered=${delivered}, badge=${JSON.stringify(calls.badge)}`);
  }

  // 3. Injection went in but the resent toggle still went unanswered — the
  //    content script must have a live listener after injecting, so this is an
  //    error state, and it must be VISIBLE (badge E1), not silent.
  {
    const calls = await clickTab(flavor, {
      onSend: () => {
        throw new Error("Could not establish connection. Receiving end does not exist.");
      },
      onInject: () => {},
    });
    const ok = calls.executeScript.length === 1 && calls.badge[0] === "E1" && calls.badge[1] === "";
    if (ok) console.log(`  ok   ${tag}dead after inject → badge flashes E1, then clears`);
    else fail(`${flavor} dead after inject`, `expected badge ["E1",""], got ${JSON.stringify(calls.badge)}`);
  }

  // 4. Pages that can never host content scripts (about:newtab, the built-in
  //    PDF viewer): injection fails too — visible as E2, and the click must not
  //    reject unhandled.
  {
    let clickSettled = true;
    const calls = await clickTab(flavor, {
      onSend: () => {
        throw new Error("Could not establish connection. Receiving end does not exist.");
      },
      onInject: () => {
        throw new Error("Permission denied to inject into this page.");
      },
    }).catch(() => (clickSettled = false));
    const ok = clickSettled && calls.executeScript.length === 1 && calls.badge[0] === "E2" && calls.badge[1] === "";
    if (ok) console.log(`  ok   ${tag}unscriptable tab → badge flashes E2, click fails quietly`);
    else fail(`${flavor} unscriptable tab`, `settled=${clickSettled}, badge=${calls ? JSON.stringify(calls.badge) : "n/a"}`);
  }

  // 5. file:// tabs: extension content cannot run there (Firefox: never;
  //    Chrome: only with "Allow access to file URLs"), so the toolbar button
  //    must swap the toggle click for the explanatory popup — and swap back on
  //    ordinary pages.
  {
    const { browser, calls } = makeBrowser(flavor, { onSend: () => {}, onInject: () => {} });
    const ctx = vm.createContext({ browser, console, setTimeout: () => 0 });
    vm.runInContext(await readFile(join(target, "background.js"), "utf8"), ctx, {
      filename: "background.js",
    });
    browser.__tabUrls = { 7: "file:///Users/z/Documents/ceo_dashboard/prototype-11.html", 8: "https://example.com/" };
    for (const fn of browser.__listeners.updated) await fn(7, { url: browser.__tabUrls[7] }, { url: browser.__tabUrls[7] });
    for (const fn of browser.__listeners.updated) await fn(8, { url: browser.__tabUrls[8] }, { url: browser.__tabUrls[8] });
    const pops = Object.fromEntries(calls.setPopup.map((p) => [p.tabId, p.popup]));
    const ok = pops[7] === "popup.html" && pops[8] === "";
    if (ok) console.log(`  ok   ${tag}file:// tab        → popup swap; https tab → toggle click kept`);
    else fail(`${flavor} file:// popup swap`, `setPopup calls=${JSON.stringify(calls.setPopup)}`);
  }

  // 6. Region screenshots: the content script asks the background for a
  //    capture, which grabs the visible tab of the SENDER'S window and answers
  //    asynchronously (return true); a failed capture answers {dataUrl: null}
  //    instead of hanging the pick.
  {
    const { browser, calls } = makeBrowser(flavor, {});
    const ctx = vm.createContext({ browser, console, setTimeout: () => 0 });
    vm.runInContext(await readFile(join(target, "background.js"), "utf8"), ctx, {
      filename: "background.js",
    });
    let answered = null;
    const ret = browser.__onMessage({ type: "ffab:capture" }, { tab: { id: 7, windowId: 2 } }, (r) => (answered = r));
    await new Promise((r) => setImmediate(r));
    const ok =
      ret === true &&
      answered?.dataUrl === "data:image/png;base64,capture" &&
      calls.capture.length === 1 &&
      calls.capture[0][0] === 2; // the sender tab's window
    if (ok) console.log(`  ok   ${tag}region capture   → captureVisibleTab(windowId), async dataUrl answer`);
    else fail(`${flavor} region capture`, `ret=${ret}, answered=${JSON.stringify(answered)}, capture=${JSON.stringify(calls.capture)}`);
  }
  {
    const { browser } = makeBrowser(flavor, { onCapture: async () => { throw new Error("denied"); } });
    const ctx = vm.createContext({ browser, console, setTimeout: () => 0 });
    vm.runInContext(await readFile(join(target, "background.js"), "utf8"), ctx, {
      filename: "background.js",
    });
    let answered = "unset";
    browser.__onMessage({ type: "ffab:capture" }, { tab: { id: 7, windowId: 2 } }, (r) => (answered = r));
    await new Promise((r) => setImmediate(r));
    const ok = answered && answered.dataUrl === null;
    if (ok) console.log(`  ok   ${tag}capture denied   → answers dataUrl:null, never hangs`);
    else fail(`${flavor} capture denied`, `answered=${JSON.stringify(answered)}`);
  }
}

if (problems.length) {
  console.error(`\ncheck-toggle: ${problems.length} problem(s) in ${target}`);
  for (const p of problems) console.error(`  FAIL ${p}`);
  process.exit(1);
}
console.log(`\ncheck-toggle: OK (${target}, 6 scenario(s) × ${FLAVORS.length} API flavor(s) checked)`);
