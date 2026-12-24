/* Feedback for LLM — background script.
 *
 * - Toolbar click → tell the content script to toggle the pill.
 * - Content scripts report their open-remark count → toolbar badge.
 *
 * Runs as an MV2 background script in Firefox and an MV3 service worker in
 * Chrome from this same file: the two APIs this touches differ only in name —
 * `browserAction` became `action` and `tabs.executeScript` became
 * `scripting.executeScript` — so both are feature-detected below.
 *
 * Every delivery stage logs with an "ffab:" prefix (about:debugging / the
 * service-worker console → Inspect), and a failed click flashes a code on the
 * toolbar badge so a failure is visible without devtools:
 *   E1 = content.js injected, but the resent toggle still went unanswered
 *   E2 = the page refused the content script (chrome://, the PDF viewer, …)
 */

// Firefox exposes the promise-based `browser` namespace; Chrome only `chrome`
// (which returns promises in MV3 when no callback is passed).
const browser = globalThis.browser ?? globalThis.chrome;
// MV3 renamed the toolbar-button API; both expose onClicked/setBadgeText/
// setBadgeBackgroundColor/setPopup with the same shapes.
const action = browser.action ?? browser.browserAction;

/** A diagnostic code on the toolbar badge for ~5s, then back to the count. */
function flashError(code) {
  action.setBadgeText({ text: code });
  action.setBadgeBackgroundColor({ color: "#c02b2b" });
  setTimeout(() => action.setBadgeText({ text: "" }), 5000);
}

action.onClicked.addListener(async (tab) => {
  try {
    await browser.tabs.sendMessage(tab.id, { type: "ffab:toggle" });
    console.error(`ffab: toggle delivered (tab ${tab.id}, ${tab.url})`);
  } catch (e1) {
    // The content script is not listening yet: the tab is still loading (it
    // runs at document_idle), a lazily restored session tab has not finished,
    // or the tab kept a pre-update instance whose listener died with the old
    // extension version. Inject the content script now (its teardown handshake
    // retires any previous instance) and deliver the toggle it missed.
    console.error(`ffab: no listener (tab ${tab.id}) — ${e1.message}; injecting content.js`);
    try {
      // Chrome (MV3) injects through `scripting`, Firefox (MV2) through tabs.
      if (browser.scripting) {
        await browser.scripting.executeScript({ target: { tabId: tab.id }, files: ["/content.js"] });
      } else {
        await browser.tabs.executeScript(tab.id, {
          file: "/content.js",
          runAt: "document_idle",
        });
      }
      console.error(`ffab: content.js injected (tab ${tab.id})`);
      try {
        await browser.tabs.sendMessage(tab.id, { type: "ffab:toggle" });
        console.error("ffab: toggle delivered after injection");
      } catch (e2) {
        console.error(`ffab: resend after injection failed — ${e2.message}`);
        flashError("E1");
      }
    } catch (e2) {
      console.error(`ffab: injection failed (tab ${tab.id}, ${tab.url}) — ${e2.message}`);
      flashError("E2");
    }
  }
});

// Per-tab armed-pick state, mirrored from the top frame for subframe relays:
// a parent page cannot message a cross-origin child, so relays pull the state
// from here, and their picks round-trip through here up to the top frame.
const pickStates = new Map();

browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "ffab:badge" && typeof msg.count === "number") {
    action.setBadgeText({ text: msg.count ? String(msg.count) : "" });
    action.setBadgeBackgroundColor({ color: "#4f46e5" });
  }
  if (msg.type === "ffab:pick-state" && sender.tab) {
    pickStates.set(sender.tab.id, { active: msg.active, mode: msg.mode });
    return;
  }
  if (msg.type === "ffab:pick-state?" && sender.tab) {
    // Answer through sendResponse + return true: the callback shape works in
    // Firefox and every Chrome; a returned Promise is Chrome 122+ only.
    sendResponse(pickStates.get(sender.tab.id) ?? { active: false });
    return true;
  }
  if (msg.type === "ffab:relay-pick" && sender.tab) {
    // a subframe's pick — deliver it to the top frame's UI
    browser.tabs.sendMessage(sender.tab.id, msg, { frameId: 0 }).catch(() => {});
    return;
  }
  if (msg.type === "ffab:capture" && sender.tab) {
    // Region screenshots: a content script cannot read page pixels (no
    // drawWindow, and canvas is tainted by cross-origin content), so the
    // background grabs the visible tab and the content script crops the
    // dragged rectangle out of it.
    browser.tabs
      .captureVisibleTab(sender.tab.windowId, { format: "png" })
      .then((dataUrl) => sendResponse({ dataUrl: dataUrl || null }))
      .catch(() => sendResponse({ dataUrl: null }));
    return true; // response is sent asynchronously
  }
});

browser.tabs.onRemoved.addListener((tabId) => pickStates.delete(tabId));

/* Local files: extension content cannot run in file:// documents —
 * Firefox never allows it (no permission grants access — verified empirically
 * against a signed permanent install), and Chrome only after the user enables
 * "Allow access to file URLs" for the extension. Either way the toolbar click
 * can't rely on the pill appearing there, so the click swaps for a popup that
 * says so and hands over the http-server workaround. Other pages keep the
 * toggle click. */
function syncPopup(tabId, url) {
  if (!url) return;
  action
    .setPopup({ tabId, popup: url.startsWith("file:") ? "popup.html" : "" })
    .catch(() => {}); // tab may already be gone
}
browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  syncPopup(tabId, changeInfo.url ?? tab.url);
});
browser.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    syncPopup(tabId, (await browser.tabs.get(tabId)).url);
  } catch {
    /* tab gone */
  }
});
