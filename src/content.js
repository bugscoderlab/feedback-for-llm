/* Feedback for LLM — content script.
 *
 * A port of the annotation/feedback mode from docs/brief/prototype.html
 * (📝 Feedback for LLM): pick any element on the page, write what you want
 * changed, and export a markdown brief. Annotations persist per site (all
 * pages of one origin share a record) in browser.storage.local, so they
 * survive reloads, navigation within the site, and browser restarts.
 */
(() => {
  // Firefox exposes the promise-based `browser` namespace; Chrome only `chrome`
  // (which returns promises in MV3 when no callback is passed). Alias whichever
  // exists — every call below stays `browser.*` on both.
  const browser = globalThis.browser ?? globalThis.chrome;

  // Snapshot the previous instance's open surface BEFORE touching it: a re-run
  // must re-open whatever the reviewer had open (an update landing in an open
  // tab, the background injecting us on demand).
  const prevDrawer = document.getElementById("ffab-drawer");
  const prevFab = document.getElementById("ffab-fab");
  const reopenDrawer = !!prevDrawer && !prevDrawer.classList.contains("ffab-hidden");
  const reopenPill = reopenDrawer || (!!prevFab && !prevFab.classList.contains("ffab-hidden"));

  // A previous instance of this script can already live in this page:
  //  - Firefox does NOT re-inject content scripts into open tabs when the
  //    extension updates — the tab keeps the old instance, and its ffab:toggle
  //    listener dies with the old extension version.
  //  - the background also injects us on demand when a click races the page load.
  // Bailing out on a loaded-flag (the old behaviour) leaves such a tab with no
  // working listener — the "clicked the toolbar button, nothing happened" bug.
  // So retire the previous instance properly and re-arm against the live one.
  try {
    window.__ffabTeardown?.();
    console.error("ffab: retired the previous instance");
  } catch {
    // its extension APIs are already gone — nothing to remove
  }

  /* ---------------- React fiber probe ---------------- */

  // React pins a fiber on every DOM node it renders (__reactFiber$…, the same
  // internals React DevTools reads) — but that fiber is a JS property the PAGE
  // set on its own DOM wrapper. Firefox content scripts see the DOM through
  // Xray vision, which hides page-set expandos from Object.keys, so the walk
  // must execute in the page's own world. This script defines
  // window.__ffabReactInfo there; reactInfo calls it through
  // window.wrappedJSObject and awaits the JSON across the boundary.
  // A strict page CSP can block the inline script: detection then stays off,
  // exactly as on a non-React page. ES5 throughout — the page world is hostile.
  const REACT_PROBE_SRC =
    "window.__ffabReactInfo = (function () {" +
    '  var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";' +
    "  var textCache = {}, posCache = {};" +
    // Turn a stack-frame or source-map path into a clean source path when it
    // names a real module (Vite /src/Foo.tsx?t=…, /@fs/…, webpack(-internal)
    // ://…/(layer)/./src/Foo.tsx?, Next.js RSC about://React/Server/…, file://…),
    // returning null for framework internals, node_modules and bundled chunks.
    "  function cleanPath(raw) {" +
    "    if (!raw) return null;" +
    '    var p = String(raw).replace(/^about:\\/\\/React\\/Server\\//, "").replace(/[?#].*$/, "");' +
    '    if (/^webpack(?:-internal)?:\\/\\//.test(p)) p = p.replace(/^webpack(?:-internal)?:\\/\\/[^/]*\\//, "").replace(/^\\([^/]+\\)\\//, "");' +
    '    else if (p.indexOf("/@fs/") === 0) p = p.slice(4);' +
    '    else if (/^(https?|file):\\/\\//.test(p)) {' +
    '      var isFile = p.indexOf("file:") === 0;' +
    "      try { p = decodeURIComponent(new URL(p).pathname); } catch (e) { return null; }" +
    '      if (!isFile) p = p.replace(/^\\//, "");' +
    "    }" +
    '    p = p.replace(/^\\.\\//, "");' +
    '    if (/(^|\\/)node_modules\\//.test(p)) return null;' +
    '    if (/^(@vite\\/|@react-refresh|_next\\/static\\/|static\\/js\\/|assets\\/)/.test(p)) return null;' +
    '    if (!/\\.[cm]?[jt]sx?$/.test(p) && !/\\.(vue|svelte)$/.test(p)) return null;' +
    "    return p;" +
    "  }" +
    // React 19 removed _debugSource / __source and captures an Error at the JSX
    // call site on fiber._debugStack. Return the first source-module frame's
    // generated coordinates (Chrome, WebKit and Firefox stack formats).
    "  function stackFrame(err) {" +
    '    var stack = err && (typeof err === "string" ? err : err.stack);' +
    "    if (!stack) return null;" +
    '    var lines = String(stack).split("\\n");' +
    "    var re = /\\(\\s*(\\S+?):(\\d+):(\\d+)\\)?$|^\\s*at\\s+(\\S+?):(\\d+):(\\d+)$|^[^@\\s]*@(\\S+?):(\\d+):(\\d+)$/;" +
    "    for (var i = 0; i < lines.length; i++) {" +
    "      var m = re.exec(lines[i]);" +
    "      if (!m) continue;" +
    "      var url = m[1] || m[4] || m[7];" +
    "      var file = cleanPath(url);" +
    "      if (file) return { url: url, line: +(m[2] || m[5] || m[8]), col: +(m[3] || m[6] || m[9]), file: file };" +
    "    }" +
    "    return null;" +
    "  }" +
    // SWC/Babel expand JSX into multi-line jsxDEV calls, so a raw _debugStack
    // line is the generated line (e.g. 176 for TSX line 126). Resolve it back
    // through the module's inline source map, cached per module and position.
    "  function decodeB64(b64) {" +
    "    try {" +
    "      var bin = atob(b64), bytes = new Uint8Array(bin.length);" +
    "      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);" +
    "      return new TextDecoder().decode(bytes);" +
    "    } catch (e) { return null; }" +
    "  }" +
    "  function vlq(seg) {" +
    "    var out = [], shift = 0, val = 0;" +
    "    for (var i = 0; i < seg.length; i++) {" +
    "      var d = B64.indexOf(seg.charAt(i));" +
    "      if (d < 0) return out;" +
    "      val += (d & 31) << shift;" +
    "      if (d & 32) { shift += 5; continue; }" +
    "      out.push(val & 1 ? -(val >>> 1) : val >>> 1);" +
    "      val = 0; shift = 0;" +
    "    }" +
    "    return out;" +
    "  }" +
    "  function originalPosition(map, line1, col1) {" +
    "    if (!map || !map.mappings || !map.sources) return null;" +
    '    var rows = String(map.mappings).split(";"), src = 0, sLine = 0, sCol = 0;' +
    "    for (var r = 0; r < line1 && r < rows.length; r++) {" +
    '      var genCol = 0, segs = rows[r] ? rows[r].split(",") : [], best = null;' +
    "      for (var s = 0; s < segs.length; s++) {" +
    "        if (!segs[s]) continue;" +
    "        var f = vlq(segs[s]);" +
    "        if (!f.length) continue;" +
    "        genCol += f[0];" +
    "        if (f.length >= 4) {" +
    "          src += f[1]; sLine += f[2]; sCol += f[3];" +
    "          if (r === line1 - 1 && genCol <= col1 - 1) best = { src: src, line: sLine + 1 };" +
    "        }" +
    "      }" +
    '      if (r === line1 - 1) return best && map.sources[best.src] ? { source: map.sources[best.src], line: best.line, sourceRoot: map.sourceRoot || "" } : null;' +
    "    }" +
    "    return null;" +
    "  }" +
    "  function fetchText(url) {" +
    "    if (!textCache[url]) textCache[url] = Promise.resolve().then(function () { return fetch(url, { credentials: \"same-origin\" }); }).then(function (r) { return r && r.ok ? r.text() : null; }).catch(function () { return null; });" +
    "    return textCache[url];" +
    "  }" +
    "  function scriptUrls() {" +
    "    var urls = [], seen = {};" +
    "    function add(u) { if (u && /^https?:\\/\\//.test(u) && !seen[u]) { seen[u] = 1; urls.push(u); } }" +
    '    try { var es = performance.getEntriesByType("resource") || []; for (var i = 0; i < es.length; i++) if (/\\.js(\\?|$)/.test(es[i].name)) add(es[i].name); } catch (e) {}' +
    '    try { var ss = document.getElementsByTagName("script"); for (var j = 0; j < ss.length; j++) add(ss[j].src); } catch (e) {}' +
    "    return urls;" +
    "  }" +
    "  function mapToSource(rawUrl, pos) {" +
    '    var fromFrame = cleanPath(rawUrl), rawSrc = String(pos.source || "");' +
    "    if (/^https?:\\/\\//.test(rawUrl) && /^\\.{1,2}\\//.test(rawSrc)) {" +
    "      try { rawSrc = new URL(rawSrc, pos.sourceRoot ? new URL(pos.sourceRoot, rawUrl).href : rawUrl).href; } catch (e) {}" +
    "    }" +
    '    var fromMap = cleanPath(rawSrc) || cleanPath((pos.sourceRoot || "") + "/" + rawSrc), file = null;' +
    "    if (fromFrame && (!fromMap || fromMap === fromFrame || fromMap.slice(-fromFrame.length) === fromFrame || fromFrame.slice(-fromMap.length) === fromMap)) file = fromFrame;" +
    "    else file = fromMap;" +
    '    return file ? file + ":" + pos.line : null;' +
    "  }" +
    "  function resolveFrame(rawUrl, line, col) {" +
    '    var key = rawUrl + ":" + line + ":" + col;' +
    "    if (posCache[key]) return posCache[key];" +
    '    var clean = String(rawUrl).replace(/^about:\\/\\/React\\/Server\\//, ""), p;' +
    "    if (/^https?:\\/\\//.test(clean)) {" +
    "      p = fetchText(clean).then(function (text) {" +
    "        if (!text) return null;" +
    "        var inline = /\\/\\/[#@]\\s*sourceMappingURL=data:application\\/json[^,\\s]*;base64,([A-Za-z0-9+/=]+)/.exec(text);" +
    "        if (inline) return inline[1];" +
    "        var ext = /\\/\\/[#@]\\s*sourceMappingURL=(?!data:)(\\S+)/.exec(text);" +
    "        return ext ? fetchText(new URL(ext[1], clean).href) : null;" +
    "      });" +
    "    } else {" +
    // webpack(-internal):// and file:// frames are sourceURL labels inside eval()
    // modules of an already-loaded chunk; its inline map sits just before sourceURL=
    // (often >8 KB once sourcesContent is embedded, so match from the marker itself).
    '      var modUrl = clean.replace(/[?#].*$/, "");' +
    "      p = Promise.all(scriptUrls().map(fetchText)).then(function (texts) {" +
    "        for (var i = 0; i < texts.length; i++) {" +
    "          var text = texts[i];" +
    "          if (!text) continue;" +
    '          var idx = text.indexOf("sourceURL=" + modUrl);' +
    "          if (idx === -1) continue;" +
    '          var smIdx = text.lastIndexOf("sourceMappingURL=", idx);' +
    "          if (smIdx === -1) continue;" +
    "          var m = /sourceMappingURL=data:application\\/json[^,\\s]*;base64,([A-Za-z0-9+/=]+)/.exec(text.slice(smIdx, idx));" +
    "          if (m) return m[1];" +
    "        }" +
    "        return null;" +
    "      });" +
    "    }" +
    "    posCache[key] = p.then(function (b64) {" +
    "      if (!b64) return null;" +
    '      var map = JSON.parse(b64.charAt(0) === "{" ? b64 : decodeB64(b64));' +
    "      var pos = originalPosition(map, line, col);" +
    "      return pos ? mapToSource(clean, pos) : null;" +
    "    }).catch(function () { return null; });" +
    "    return posCache[key];" +
    "  }" +
    "  return function (el) {" +
    "    var names = [], source = null, frame = null;" +
    "    try {" +
    '      var key = Object.keys(el).find(function (k) { return k.indexOf("__reactFiber$") === 0; });' +
    "      if (!key) return Promise.resolve(null);" +
    "      for (var fiber = el[key], depth = 0; fiber && depth < 12; fiber = fiber.return, depth++) {" +
    "        var src = fiber._debugSource || (fiber.memoizedProps && fiber.memoizedProps.__source);" +
    '        if (!source && !frame && src && src.fileName) source = src.fileName + (src.lineNumber ? ":" + src.lineNumber : "");' +
    "        if (!source && !frame && fiber._debugStack) frame = stackFrame(fiber._debugStack);" +
    "        var t = fiber.type;" +
    '        var wrapped = t && typeof t === "object" ? t.type : null;' +
    '        var fn = typeof t === "function" ? t : typeof wrapped === "function" ? wrapped : null;' +
    "        var name = fn && (fn.displayName || fn.name);" +
    // Minified production builds name their components Ha, Y0, Panel$1 —
    // they pass the capital-letter test but mean nothing to the agent, so a
    // bare (non-displayName) name is dropped unless it looks like a real
    // word: over 3 chars once a Rollup-style $N suffix is stripped, or one
    // of the common short names below. An explicit displayName is trusted.
    "        if (name && /^[A-Z]/.test(name)) {" +
    "          var bare = fn.displayName ? name : name.replace(/\\$\\d+$/, \"\");" +
    "          var SHORT_OK = { App:1, Nav:1, Box:1, Row:1, Col:1, Tab:1, Map:1, Img:1, Svg:1 };" +
    "          if ((fn.displayName || bare.length > 3 || SHORT_OK[bare]) && names[names.length - 1] !== bare) names.push(bare);" +
    "        }" +
    "      }" +
    "    } catch (e) { return Promise.resolve(null); }" +
    "    if (!names.length && !source && !frame) return Promise.resolve(null);" +
    '    var component = names.join(" > ") || null;' +
    "    if (source || !frame) return Promise.resolve(JSON.stringify({ component: component, source: source }));" +
    // Never report a generated bundle line as source: if no map resolves in
    // time, report the clean file path without a misleading line number.
    "    return Promise.race([" +
    "      resolveFrame(frame.url, frame.line, frame.col)," +
    "      new Promise(function (res) { setTimeout(function () { res(null); }, 1200); })" +
    "    ]).then(function (mapped) {" +
    '      return JSON.stringify({ component: component, source: mapped || frame.file });' +
    "    }).catch(function () {" +
    "      return JSON.stringify({ component: component, source: frame.file });" +
    "    });" +
    "  };" +
    "})();" +
    // Chrome's isolated content world cannot see page-world expandos — not even
    // window.__ffabReactInfo — so the probe also answers over a CustomEvent
    // pair. The probe is async (React 19 source maps); the guard keeps a
    // re-injected instance from stacking a second listener.
    "if (!window.__ffabReactHooked) {" +
    "  window.__ffabReactHooked = true;" +
    '  document.addEventListener("ffab:react-req", function (e) {' +
    "    var d = e.detail || {};" +
    "    if (!d.el) return;" +
    "    Promise.resolve(window.__ffabReactInfo(d.el)).then(function (json) {" +
    '      document.dispatchEvent(new CustomEvent("ffab:react-res", { detail: { id: d.id, json: json } }));' +
    "    });" +
    "  });" +
    "}";

  let reactProbeInstalled = false;

  function ensureReactProbe() {
    if (reactProbeInstalled) return;
    reactProbeInstalled = true;
    try {
      const s = document.createElement("script");
      s.textContent = REACT_PROBE_SRC;
      (document.documentElement || document.head || document.body).appendChild(s);
      s.remove(); // classic inline scripts execute synchronously on append
    } catch {
      /* page CSP blocked the inline script — component detection stays off */
    }
  }

  // Remarks are scoped to one SITE — every page under the same origin shares
  // a single record, so a review collected across the pages of one app
  // travels with the reviewer and exports as one brief. Each entry still
  // carries the `page` it was picked on; the on-page indicators (badges and
  // outlines) paint only for entries picked on THIS page, where the recorded
  // selector is trustworthy. On any other page of the site the remark stays
  // in the drawer (its context line names the page) but draws no box.
  // Declared before the subframe relay: a relayed pick describes its element
  // with describeElement, which stamps `page` — the consts must be
  // initialized before the relay can run (TDZ otherwise).
  const siteKey = location.origin;
  const pageKey = `${location.origin}${location.pathname.replace(/\/+$/, "")}`;
  const storageKey = `ffab:${siteKey}`;

  // In a subframe there is no pill or drawer to drive — the UI lives in the
  // top frame. The subframe instance is a thin relay: highlight locally,
  // swallow the press while armed, and forward the pick upward.
  // The React probe goes in here too: relayed picks describe their element
  // with describeElement, which needs the page-world fiber walk.
  ensureReactProbe();
  if (window.top !== window.self) {
    relayPicks();
    return;
  }

  /* ---------------- subframe relay ---------------- */

  // A parent page cannot message a cross-origin child, so arming state is
  // per-tab in the background: the top frame publishes it, subframes query it.
  // Picks are forwarded topward the same way — child → background → top frame.
  function relayPicks() {
    let armed = null; // null | "remark" | "multi" | "remove" | "step"
    let lastQuery = 0;
    const h = document.createElement("div");
    h.style.cssText =
      "position:fixed;pointer-events:none;border:2px solid #4f46e5;border-radius:4px;" +
      "background:rgba(79,70,229,.08);z-index:2147483646;display:none;";
    document.documentElement.appendChild(h);

    async function syncState() {
      const now = Date.now();
      if (now - lastQuery < 400) return;
      lastQuery = now;
      try {
        const st = await browser.runtime.sendMessage({ type: "ffab:pick-state?" });
        // Region drags cannot be relayed into subframes (coordinates would have
        // to be composed across origins), so frames stand down for that mode.
        armed = st && st.active && st.mode !== "region" ? st.mode : null;
        if (!armed) h.style.display = "none";
      } catch {
        armed = null;
      }
    }

    function onMove(e) {
      syncState();
      if (!armed) return;
      const r = e.target.getBoundingClientRect();
      h.style.left = `${r.left - 2}px`;
      h.style.top = `${r.top - 2}px`;
      h.style.width = `${r.width + 4}px`;
      h.style.height = `${r.height + 4}px`;
      h.style.display = "block";
    }

    function onDown(e) {
      if (!armed) return;
      e.preventDefault();
      e.stopPropagation();
    }

    async function onClick(e) {
      await syncState();
      if (!armed) return;
      e.preventDefault();
      e.stopPropagation();
      lastQuery = 0; // re-arm the throttle so the next move sees fresh state
      try {
        const target = { selector: buildSelector(e.target), ...(await describeElement(e.target)) };
        delete target.rect; // frame-local coordinates — meaningless in the top document
        await browser.runtime.sendMessage({
          type: "ffab:relay-pick",
          mode: armed,
          target,
        });
      } catch {
        /* the top frame is gone */
      }
    }

    document.addEventListener("mousemove", onMove, true);
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("click", onClick, true);

    const teardown = () => {
      document.removeEventListener("mousemove", onMove, true);
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("click", onClick, true);
      h.remove();
      if (window.__ffabTeardown === teardown) delete window.__ffabTeardown;
    };
    window.__ffabTeardown = teardown;
  }

  /* ---------------- storage ---------------- */

  // UI preferences, shared across pages: whether picked elements wear their
  // number badge and/or their outline on the page. Each is its own switch.
  const settingsKey = "ffab:settings";
  let showBadges = true;
  let showOutlays = true;

  let annotations = [];
  let seq = 1;
  // elements flagged for removal — a plain hit-list, no note, no status
  let basket = [];
  // region screenshots: { id, at, rect {left,top,width,height} (CSS px,
  // viewport-relative at capture), url, note, image (PNG data URL) }
  let shots = [];
  // the walkthrough: the ordered run of elements the reviewer clicked through to
  // reach the problem, plus the prose that explains it. Positional rather than
  // numbered — step 2 is the second pick, so deleting one renumbers the rest.
  let steps = [];
  let review = "";
  // free-text comments about the page itself — no element pick involved.
  // { text, at }
  let notes = [];
  // Set as soon as the reviewer changes anything. A storage read that resolves
  // after that must not lay the old record back on top of their change — which is
  // how "cleared" steps come back when an extension update re-injects this script
  // into an open tab and its load() lands while they are already clicking.
  let dirty = false;
  // …and the mirror of it: until the stored record has actually been read, the
  // arrays in hand are empty, so writing them would wipe the reviewer's record.
  let loaded = false;

  async function load() {
    let rec = null;
    try {
      const raw = await browser.storage.local.get(storageKey);
      rec = raw[storageKey];
    } catch {
      rec = null; // storage unavailable — nothing to restore
    }
    try {
      const s = await browser.storage.local.get(settingsKey);
      const st = s[settingsKey];
      if (st && typeof st === "object") {
        // Records written by ≤ v1.12.2 carried one showHighlights switch —
        // it maps onto both new switches when the split keys are absent.
        showBadges = typeof st.showBadges === "boolean" ? st.showBadges : st.showHighlights !== false;
        showOutlays = typeof st.showOutlays === "boolean" ? st.showOutlays : st.showHighlights !== false;
      }
    } catch {
      /* settings unavailable — keep the defaults */
    }
    loaded = true;
    if (dirty) return; // the reviewer got there first — their state wins

    // Records written before remarks were scoped to the origin live under
    // `ffab:<origin><path>` — one key per page. Fold them into the site
    // record so nothing recorded on another page of this site is lost.
    const legacy = await pullInLegacyPageRecords();
    if (legacy.length) rec = mergeRecords(rec, legacy);

    annotations = rec?.annotations ?? [];
    basket = rec?.basket ?? [];
    steps = rec?.steps ?? [];
    review = rec?.review ?? "";
    notes = Array.isArray(rec?.notes) ? rec.notes : [];
    shots = Array.isArray(rec?.shots) ? rec.shots : [];
    seq = rec?.seq ?? annotations.reduce((m, a) => Math.max(m, a.num || 0), 0) + 1;

    // Entries picked before the site scope have no `page`. Recover it from
    // the context they were picked in, and renumber so marker numbers stay
    // unique across the pages folded together — then persist once.
    const stampNeeded = [...annotations, ...basket, ...steps, ...shots].some((e) => !e.page);
    if (stampNeeded) {
      for (const e of [...annotations, ...basket, ...steps])
        if (!e.page) e.page = pageFromDocCtx(e.docCtx) || pageKey;
      for (const s of shots) if (!s.page) s.page = pageOfUrl(s.url);
      if (legacy.length) {
        // mergeRecords renumbers only when it folds pages together; the
        // record found AT storageKey (a pre-scope root-page record) also
        // needs unique numbers once other pages join it.
        annotations.sort((a, b) => String(a.at).localeCompare(String(b.at)));
        annotations.forEach((a, i) => {
          a.num = i + 1;
        });
        seq = annotations.length + 1;
      }
    }
    shots.forEach(primeShot);
    $("ffab-dr-showbadge").checked = showBadges;
    $("ffab-dr-showbox").checked = showOutlays;
    render();
    if (legacy.length || stampNeeded) {
      if (await save()) dropLegacyKeys(legacy);
    }
  }

  /* Returns whether the write landed — the migration uses it to know when
   * the legacy keys it folded in are safe to drop. */
  async function save() {
    dirty = true;
    if (!loaded) return false; // never write a record we have not read yet
    try {
      await browser.storage.local.set({
        [storageKey]: { annotations, seq, basket, steps, review, notes, shots },
      });
      return true;
    } catch {
      // storage full or unavailable — remarks still live for this session
      return false;
    }
  }

  /* The fold is complete once it has been written — drop the old per-page
   * keys so the next page load does not fold them again. Best effort: a
   * failure only means the (idempotent) fold re-runs on the next load. */
  function dropLegacyKeys(legacy) {
    if (!legacy.length) return;
    try {
      browser.storage.local?.remove?.(legacy.map((l) => `ffab:${l.page}`))?.catch?.(() => {});
    } catch {
      /* old keys stay — nothing doubles, the merge is idempotent */
    }
  }

  /* ---- pre-site-scope migration ------------------------------------------
   * Old builds keyed the record per page (`ffab:<origin><path>`). Collect
   * every such key for this origin (the character after the origin must be
   * "/" or nothing, so `https://example.com.evil` never matches), fold their
   * records into one, and drop the old keys once the fold is persisted. */
  async function pullInLegacyPageRecords() {
    let all = null;
    try {
      all = await browser.storage.local.get(null);
    } catch {
      return []; // storage unreadable — nothing to fold in
    }
    const prefix = `ffab:${siteKey}`;
    return Object.keys(all || {})
      .filter((k) => k !== storageKey && k.startsWith(prefix) && (k.length === prefix.length || k[prefix.length] === "/"))
      .map((k) => ({ page: k.slice("ffab:".length), rec: all[k] }));
  }

  /* Fold legacy per-page records into the site record. Each entry is stamped
   * with the page its key names; annotations are renumbered in pick order so
   * marker numbers stay unique across the pages that were folded together. */
  function mergeRecords(rec, legacy) {
    const out = {
      annotations: [...(rec?.annotations ?? [])],
      basket: [...(rec?.basket ?? [])],
      steps: [...(rec?.steps ?? [])],
      review: rec?.review ?? "",
      notes: [...(rec?.notes ?? [])],
      shots: [...(rec?.shots ?? [])],
    };
    for (const { page, rec: r } of legacy) {
      if (!r || typeof r !== "object") continue;
      for (const a of Array.isArray(r.annotations) ? r.annotations : [])
        out.annotations.push({ ...a, page: a.page ?? page });
      for (const b of Array.isArray(r.basket) ? r.basket : [])
        if (!out.basket.some((x) => x.selector === b.selector))
          out.basket.push({ ...b, page: b.page ?? page });
      for (const s of Array.isArray(r.steps) ? r.steps : [])
        out.steps.push({ ...s, page: s.page ?? page });
      for (const n of Array.isArray(r.notes) ? r.notes : [])
        out.notes.push({ ...n, page: n.page ?? page });
      for (const s of Array.isArray(r.shots) ? r.shots : [])
        out.shots.push({ ...s, page: s.page ?? pageOfUrl(s.url) });
      if (typeof r.review === "string" && r.review.trim() && !out.review.includes(r.review))
        out.review = out.review.trim() ? out.review + "\n\n" + r.review : r.review;
    }
    out.annotations.sort((a, b) => String(a.at).localeCompare(String(b.at)));
    out.annotations.forEach((a, i) => {
      a.num = i + 1;
    });
    out.seq = out.annotations.length + 1;
    return out;
  }

  /* Recover the page an entry was picked on from its recorded context
   * ("Title · host/path") — best effort, null when unrecognisable. */
  function pageFromDocCtx(ctx) {
    const i = (ctx || "").lastIndexOf(" · ");
    if (i === -1) return null;
    const rest = ctx.slice(i + 3);
    const slash = rest.indexOf("/");
    return `${siteKey}${slash === -1 ? "" : rest.slice(slash).replace(/\/+$/, "")}`;
  }

  function pageOfUrl(url) {
    try {
      const u = new URL(url);
      return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
    } catch {
      return pageKey;
    }
  }

  /* ---------------- injected UI ---------------- */

  const UI = [
    "ffab-highlight",
    "ffab-region",
    "ffab-pop",
    "ffab-drawer",
    "ffab-fab",
    "ffab-markers",
    "ffab-boxes",
    "ffab-run",
    "ffab-marker",
    "ffab-dr-steps",
    "ffab-dr-review",
    "ffab-dr-notes",
    "ffab-dr-shots",
    "ffab-editor",
  ];

  // Adopt a clean slate before injecting, covering whatever the teardown above
  // did not: an instance that died before storing its teardown, or UI a
  // same-version re-injection left behind. Leftovers are dangerous — older
  // nodes answer getElementById first, and this instance would render its
  // drawer list into a panel that stays unreachable until a page reload.
  document
    .querySelectorAll(UI.map((id) => `#${id}`).join(", "))
    .forEach((el) => el.remove());
  // …and clear pick modes the old instance may have left armed on the body,
  // which would otherwise strand the page in crosshair (or red/teal) mode.
  document.body?.classList.remove("ffab-annotating", "ffab-removing", "ffab-stepping");

  const root = document.createElement("div");
  root.innerHTML = `
    <div id="ffab-highlight" class="ffab-hidden"></div>
    <div id="ffab-region" class="ffab-hidden"></div>
    <div id="ffab-pop" class="ffab-hidden">
      <div class="ffab-ctx" id="ffab-ap-ctx"></div>
      <div class="ffab-sel" id="ffab-ap-sel"></div>
      <textarea id="ffab-ap-note" placeholder="Describe the change you want, e.g. “make this column wider” or “move this field above the table”…"></textarea>
      <div class="ffab-row">
        <button class="ffab-btn ffab-del ffab-hidden" id="ffab-ap-del" title="Delete this remark">🗑 Delete</button>
        <button class="ffab-btn ffab-ghost" id="ffab-ap-cancel">Cancel</button>
        <button class="ffab-btn ffab-primary" id="ffab-ap-save">💾 Save remark</button>
      </div>
    </div>
    <div id="ffab-drawer" class="ffab-hidden">
      <div class="ffab-dr-head">
        <h3>📝 Feedback for LLM <small class="ffab-ver" id="ffab-version"></small></h3>
        <span class="ffab-x" id="ffab-dr-close">✕</span>
      </div>
      <div class="ffab-dr-pickers">
        <button class="ffab-btn ffab-pick" id="ffab-dr-pick">🎯 Pick element</button>
        <button class="ffab-btn ffab-del" id="ffab-dr-del">🚫 Remove element</button>
      </div>
      <div class="ffab-dr-multi">
        <button class="ffab-btn ffab-pick" id="ffab-dr-multi" title="Pick several elements that share one note">🎯 Pick several</button>
      </div>
      <div class="ffab-dr-walk">
        <button class="ffab-btn ffab-step" id="ffab-dr-step">🧭 Record steps</button>
      </div>
      <div class="ffab-dr-shot">
        <button class="ffab-btn ffab-shot" id="ffab-dr-shot" title="Drag a rectangle over part of the page to screenshot it">📷 Screenshot region</button>
      </div>
      <div class="ffab-dr-actions">
        <button class="ffab-btn ffab-ghost" id="ffab-dr-copy">📋 Copy</button>
        <button class="ffab-btn ffab-ghost" id="ffab-dr-save">⬇ Save</button>
        <span id="ffab-dr-fmt" class="ffab-hidden">
          <button class="ffab-btn ffab-fmt" id="ffab-dr-fmt-md" title="Markdown brief for the LLM">📝 md</button>
          <button class="ffab-btn ffab-fmt" id="ffab-dr-fmt-json" title="Full record — loadable again later">🧾 json</button>
          <button class="ffab-btn ffab-fmt" id="ffab-dr-fmt-png" title="Each screenshot as a PNG file — attach them to the chat">📷 png</button>
        </span>
        <button class="ffab-btn ffab-ghost" id="ffab-dr-load">📂 Load</button>
        <button class="ffab-btn ffab-ghost ffab-hidden" id="ffab-dr-clear">🗑 Clear all</button>
        <span id="ffab-dr-ask" class="ffab-hidden">Confirm?
          <button class="ffab-btn ffab-yes" id="ffab-dr-ask-yes" title="Yes, go ahead">✓</button>
          <button class="ffab-btn ffab-no" id="ffab-dr-ask-no" title="No, cancel">✕</button>
        </span>
      </div>
      <div class="ffab-dr-loadbox ffab-hidden" id="ffab-dr-loadbox">
        <div class="ffab-lb-note" id="ffab-dr-loadnote">Paste the feedback JSON below.</div>
        <textarea id="ffab-dr-loadtext" placeholder='{"app":"feedback-for-llm", …}'></textarea>
        <div class="ffab-row">
          <button class="ffab-btn ffab-ghost" id="ffab-dr-load-cancel">Cancel</button>
          <button class="ffab-btn ffab-primary" id="ffab-dr-load-go">✓ Load</button>
        </div>
      </div>
      <div class="ffab-dr-opts">
        <label><input type="checkbox" id="ffab-dr-showbadge" checked> Number badges</label>
        <label><input type="checkbox" id="ffab-dr-showbox" checked> Element outlines</label>
      </div>
      <div class="ffab-dr-steps ffab-hidden" id="ffab-dr-steps"></div>
      <div class="ffab-dr-review ffab-hidden" id="ffab-dr-review">
        <div class="ffab-rv-head">Review</div>
        <textarea id="ffab-dr-review-note" placeholder="What you were doing, what you expected, what happened — the agent reads this above your remarks."></textarea>
      </div>
      <div class="ffab-dr-notes" id="ffab-dr-notes">
        <div class="ffab-rv-head">🗒 Page notes</div>
        <div id="ffab-dr-notes-list"></div>
        <div class="ffab-dr-note-add">
          <input id="ffab-dr-note-input" placeholder="Comment on the page as a whole — no element needed">
          <button class="ffab-btn ffab-ghost" id="ffab-dr-note-add-btn">Add</button>
        </div>
      </div>
      <div class="ffab-dr-basket ffab-hidden" id="ffab-dr-basket"></div>
      <div class="ffab-dr-shots ffab-hidden" id="ffab-dr-shots"></div>
      <div class="ffab-dr-list" id="ffab-dr-list"></div>
      <div class="ffab-dr-manual">
        <input id="ffab-dr-sel-input" placeholder="…or paste a CSS selector (from Firefox Inspect)">
        <button class="ffab-btn ffab-ghost" id="ffab-dr-sel-add">Attach</button>
      </div>
    </div>
    <button id="ffab-fab" class="ffab-hidden" title="Feedback for LLM">
      <span id="ffab-fab-label">📝 Feedback</span> <span class="ffab-cnt" id="ffab-cnt">0</span>
      <span class="ffab-fab-clear" id="ffab-fab-clear" title="Clear all feedback">✕</span>
      <span class="ffab-fab-ask" id="ffab-fab-ask">Clear all? <b id="ffab-fab-ask-yes" title="Yes, clear everything">✓</b> <b id="ffab-fab-ask-no" title="No, keep it">✕</b></span>
    </button>
    <div id="ffab-markers"></div>
    <div id="ffab-boxes"></div>
    <div id="ffab-run" class="ffab-hidden"></div>
    <div id="ffab-editor" class="ffab-hidden">
      <div class="ffab-ed-bar">
        <button class="ffab-ed-tool" data-ed="move" title="Drag a mark to reposition it">✥ Move</button>
        <button class="ffab-ed-tool ffab-on" data-ed="pen" title="Draw freehand">✏️ Pen</button>
        <button class="ffab-ed-tool" data-ed="arrow" title="Point at something">➡️ Arrow</button>
        <button class="ffab-ed-tool" data-ed="rect" title="Box an area">▭ Rect</button>
        <button class="ffab-ed-tool" data-ed="blur" title="Blur/redact an area">⬛ Blur</button>
        <button class="ffab-ed-tool" data-ed="text" title="Add a label">🅣 Text</button>
        <span class="ffab-ed-sep"></span>
        <button class="ffab-ed-color ffab-on" data-color="#e5484d" style="background:#e5484d" title="Red"></button>
        <button class="ffab-ed-color" data-color="#f59e0b" style="background:#f59e0b" title="Amber"></button>
        <button class="ffab-ed-color" data-color="#4f46e5" style="background:#4f46e5" title="Indigo"></button>
        <span class="ffab-ed-sep"></span>
        <button class="ffab-ed-w" data-w="2" title="Thin">S</button>
        <button class="ffab-ed-w ffab-on" data-w="3" title="Medium">M</button>
        <button class="ffab-ed-w" data-w="6" title="Thick">L</button>
        <span class="ffab-ed-sep"></span>
        <button class="ffab-ed-tool" data-ed="undo" title="Undo the last stroke">↩ Undo</button>
        <button class="ffab-ed-tool" data-ed="clear" title="Remove all strokes">🗑 Clear</button>
        <span class="ffab-ed-gap"></span>
        <span class="ffab-ed-hint" id="ffab-ed-hint"></span>
        <button class="ffab-btn ffab-ghost" data-ed="cancel">Cancel</button>
        <button class="ffab-btn ffab-primary" data-ed="save">💾 Save</button>
      </div>
      <div class="ffab-ed-stage">
        <div class="ffab-ed-frame">
          <img id="ffab-ed-img" alt="" draggable="false">
          <canvas id="ffab-ed-canvas"></canvas>
          <input id="ffab-ed-text" class="ffab-hidden" placeholder="Type, then Enter · Esc cancels">
        </div>
      </div>
    </div>`;
  // the page's own styles can be hostile — move UI to the top layer one node at a time
  while (root.firstElementChild) document.documentElement.appendChild(root.firstElementChild);

  const $ = (id) => document.getElementById(id);
  const show = (el) => el.classList.remove("ffab-hidden");
  const hide = (el) => el.classList.add("ffab-hidden");

  // The version chip sits in the drawer header so a reviewer can say (and
  // check) which build they are looking at without opening about:addons.
  try {
    $("ffab-version").textContent = "v" + browser.runtime.getManifest().version;
  } catch {
    /* manifest unreachable — the chip stays empty, nothing else depends on it */
  }

  /* ---------------- picking ---------------- */

  let pickMode = null; // null | "remark" | "multi" | "remove" | "step" | "region"
  let pendingTarget = null; // {selector, label, content, docCtx} while the popover is open
  let pendingTargets = []; // the run of elements collected in "multi" mode, all sharing one note
  let runExpanded = false; // picked-so-far list: compact chip vs full list
  let lastRunCount = 0; // for the chip's pulse when a pick lands

  /** Publish the armed state so subframe relays can mirror the crosshair. */
  function broadcastPickState() {
    try {
      browser.runtime
        .sendMessage({ type: "ffab:pick-state", active: !!pickMode, mode: pickMode })
        .catch(() => {});
    } catch {
      /* background not ready */
    }
  }

  function startPicking(mode) {
    pickMode = mode;
    document.body.classList.add("ffab-annotating");
    if (mode === "remove") document.body.classList.add("ffab-removing");
    if (mode === "step") document.body.classList.add("ffab-stepping");
    if (mode === "multi") {
      pendingTargets = []; // a fresh run collects from empty…
      runExpanded = false; // …and starts as the compact chip, so the panel
      lastRunCount = 0; //    never opens on top of page content the reviewer may still want to pick
    }
    // Picking replaces the panel with a crosshair, but the FAB stays as the
    // only visible status indicator (it pulses in ffab-picking, and counts the
    // run in step mode) and the way out.
    show($("ffab-fab"));
    $("ffab-fab").classList.add("ffab-picking");
    setPickButtons();
    hide($("ffab-drawer"));
    render(); // flip the FAB into basket-/step-counting mode
    broadcastPickState();
  }

  function stopPicking() {
    pickMode = null;
    hoverEl = null;
    layerStack = [];
    pickLevel = 0;
    regionAnchor = null;
    hide($("ffab-region"));
    document.body.classList.remove("ffab-annotating", "ffab-removing", "ffab-stepping");
    $("ffab-fab").classList.remove("ffab-picking");
    setPickButtons();
    hide($("ffab-highlight"));
    render(); // restore the FAB from its removal-counting mode
    broadcastPickState();
  }

  /** Reflect the armed pick mode on all five picker buttons (label + pressed style). */
  function setPickButtons() {
    const pick = $("ffab-dr-pick");
    const multi = $("ffab-dr-multi");
    const del = $("ffab-dr-del");
    const step = $("ffab-dr-step");
    const shot = $("ffab-dr-shot");
    pick.classList.toggle("ffab-on", pickMode === "remark");
    multi.classList.toggle("ffab-on", pickMode === "multi");
    del.classList.toggle("ffab-on", pickMode === "remove");
    step.classList.toggle("ffab-on", pickMode === "step");
    shot.classList.toggle("ffab-on", pickMode === "region");
    pick.textContent =
      pickMode === "remark" ? "🎯 Click an element… (Tab/[ up · Esc)" : "🎯 Pick element";
    multi.textContent =
      pickMode === "multi" ? "🎯 Click elements… (Tab/[ up · Esc)" : "🎯 Pick several";
    del.textContent =
      pickMode === "remove"
        ? "🚫 Click elements to remove… (Tab/[ up · Esc)"
        : "🚫 Remove element";
    step.textContent =
      pickMode === "step"
        ? "🧭 Click each step… (Tab/[ up · Esc)"
        : "🧭 Record steps";
    shot.textContent =
      pickMode === "region"
        ? "📷 Drag a region… (Esc)"
        : "📷 Screenshot region";
  }

  function inUI(node) {
    return node instanceof Element && node.closest("#" + UI.join(", #"));
  }

  // While picking, the highlight follows the cursor. Tab/] walk it up through
  // the stack of elements under the pointer (elementsFromPoint — nested targets
  // AND overlapping siblings), Shift+Tab/[ back down — so containers and
  // stacked elements are reachable without hunting for bare padding to hover.
  // Moving onto another element resets the walk.
  let hoverEl = null; // innermost element under the cursor
  let layerStack = []; // everything under the pointer, topmost first
  let pickLevel = 0; // index into layerStack currently highlighted
  let lastPointer = { x: innerWidth / 2, y: innerHeight / 2 }; // where the popover goes

  function currentPick() {
    const el = layerStack[Math.min(pickLevel, layerStack.length - 1)];
    return el && el.nodeType === 1 ? el : null;
  }

  function paintHighlight(el) {
    const h = $("ffab-highlight");
    if (!el) {
      hide(h);
      return;
    }
    const r = el.getBoundingClientRect();
    h.style.left = `${r.left - 2}px`;
    h.style.top = `${r.top - 2}px`;
    h.style.width = `${r.width + 4}px`;
    h.style.height = `${r.height + 4}px`;
    show(h);
  }

  function onPickHover(e) {
    if (!pickMode) return;
    lastPointer = { x: e.clientX, y: e.clientY };
    if (pickMode === "region") {
      // Region mode drags its own overlay — the element highlight would only
      // flicker under the cursor.
      hide($("ffab-highlight"));
      return;
    }
    if (inUI(e.target)) {
      hide($("ffab-highlight"));
      return;
    }
    if (e.target !== hoverEl) {
      hoverEl = e.target;
      pickLevel = 0;
      try {
        const stack = document.elementsFromPoint(e.clientX, e.clientY).filter((el) => !inUI(el));
        const stop = stack.indexOf(document.body);
        layerStack = stop === -1 ? stack : stack.slice(0, stop + 1);
      } catch {
        layerStack = [e.target];
      }
    }
    paintHighlight(currentPick());
  }
  document.addEventListener("mousemove", onPickHover, true);

  function onPickMousedown(e) {
    // Swallow the press itself: a native <select> opens its dropdown on
    // mousedown — before a click handler could cancel anything — and custom
    // menus often open on mousedown too. Cancelling the default here keeps
    // the control closed; the click handler then records the pick.
    if (!pickMode) return;
    if (inUI(e.target)) return; // let UI clicks through
    e.preventDefault();
    e.stopPropagation();
  }
  document.addEventListener("mousedown", onPickMousedown, true);

  async function onPickClick(e) {
    if (!pickMode) return;
    if (pickMode === "region") return; // region mode ends on mouseup, not click
    if (inUI(e.target)) return; // let UI clicks through
    e.preventDefault();
    e.stopPropagation();
    const x = e.clientX, y = e.clientY;
    const el = currentPick() ?? e.target;
    if (pickMode === "remove") {
      // Removal is a hit-list: no popover, no note, and the picker stays armed
      // so a run of elements can be basketed in one pass.
      addToBasket(el);
      return;
    }
    if (pickMode === "step") {
      // Same idea for the walkthrough: each click appends the next step and the
      // picker stays armed, so a run is picked in one motion and Esc ends it.
      addStep(el);
      return;
    }
    if (pickMode === "multi") {
      // Same one-motion run again, this time for remarks that apply to a whole
      // group: each click collects the element, the picker stays armed, and
      // Esc opens the popover to write the one note they all share.
      addMultiTarget(el);
      return;
    }
    pendingTargets = [];
    pendingTarget = { selector: buildSelector(el), ...(await describeElement(el)) };
    stopPicking();
    openPopover(x, y);
  }
  document.addEventListener("click", onPickClick, true);

  /* ---------------- region screenshots ---------------- */

  // Drag a rectangle; on mouseup the visible tab is captured (by the
  // background — content scripts cannot read page pixels) and the rectangle is
  // cropped out of it at devicePixelRatio sharpness. Coordinates stay
  // viewport-relative between drag and capture, so no scrolling may intervene;
  // anything below the fold is simply outside the capturable area.
  let regionAnchor = null; // mousedown point (clientX/Y) while dragging

  function onRegionDown(e) {
    if (pickMode !== "region" || e.button !== 0 || inUI(e.target)) return;
    regionAnchor = { x: e.clientX, y: e.clientY };
    const r = $("ffab-region");
    r.style.left = `${e.clientX}px`;
    r.style.top = `${e.clientY}px`;
    r.style.width = "0px";
    r.style.height = "0px";
    show(r);
  }

  function onRegionMove(e) {
    if (pickMode !== "region" || !regionAnchor) return;
    e.preventDefault();
    const r = $("ffab-region");
    r.style.left = `${Math.min(regionAnchor.x, e.clientX)}px`;
    r.style.top = `${Math.min(regionAnchor.y, e.clientY)}px`;
    r.style.width = `${Math.abs(e.clientX - regionAnchor.x)}px`;
    r.style.height = `${Math.abs(e.clientY - regionAnchor.y)}px`;
  }

  function onRegionUp(e) {
    if (pickMode !== "region" || !regionAnchor) return;
    e.preventDefault();
    const rect = {
      left: Math.min(regionAnchor.x, e.clientX),
      top: Math.min(regionAnchor.y, e.clientY),
      width: Math.abs(e.clientX - regionAnchor.x),
      height: Math.abs(e.clientY - regionAnchor.y),
    };
    regionAnchor = null;
    hide($("ffab-region"));
    if (rect.width < 8 || rect.height < 8) return; // a stray click, not a region
    finishRegion(rect);
  }

  document.addEventListener("mousedown", onRegionDown, true);
  document.addEventListener("mousemove", onRegionMove, true);
  document.addEventListener("mouseup", onRegionUp, true);

  async function finishRegion(rect) {
    stopPicking(); // disarm before the async capture — a second drag must not start
    setDrawerOpen(true);
    const image = await captureRegion(rect);
    if (!image) {
      flashButton($("ffab-dr-shot"), "⚠ Capture failed", false);
      return;
    }
    shots.push({ id: seq++, at: new Date().toISOString(), rect, url: location.href, page: pageKey, note: "", image });
    await save();
    render();
    shotBlob(shots[shots.length - 1], (b) => b && writeImageToClipboard(b));
    flashButton($("ffab-dr-shot"), "✓ Screenshot saved", true);
    openEditor(shots.length - 1); // straight into annotating the fresh capture
  }

  async function captureRegion(rect) {
    let dataUrl = null;
    try {
      const res = await browser.runtime.sendMessage({ type: "ffab:capture" });
      dataUrl = res && res.dataUrl;
    } catch {
      /* background unreachable — reported below */
    }
    if (!dataUrl) return null;
    return cropImage(dataUrl, rect);
  }

  function cropImage(dataUrl, rect) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          // captureVisibleTab returns device pixels; CSS-pixel rects scale by DPR.
          const scale = img.naturalWidth / Math.max(1, innerWidth);
          const sx = Math.max(0, Math.round(rect.left * scale));
          const sy = Math.max(0, Math.round(rect.top * scale));
          const sw = Math.min(img.naturalWidth - sx, Math.round(rect.width * scale));
          const sh = Math.min(img.naturalHeight - sy, Math.round(rect.height * scale));
          if (sw < 4 || sh < 4) return resolve(null);
          const c = document.createElement("canvas");
          c.width = sw;
          c.height = sh;
          c.getContext("2d").drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
          resolve(c.toDataURL("image/png"));
        } catch {
          resolve(null);
        }
      };
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    });
  }

  function onKeydown(e) {
    if ((e.key === "Tab" || e.key === "[" || e.key === "]") && pickMode) {
      // Walk the pick through the layer stack under the cursor: Tab/] up
      // (toward the page root), Shift+Tab/[ back down.
      e.preventDefault(); // Tab must not move focus while picking
      if (!layerStack.length) return;
      if (e.key === "]" || (e.key === "Tab" && !e.shiftKey))
        pickLevel = Math.min(layerStack.length - 1, pickLevel + 1);
      else pickLevel = Math.max(0, pickLevel - 1);
      paintHighlight(currentPick());
      return;
    }
    if (e.key === "Escape") {
      if (!$("ffab-editor").classList.contains("ffab-hidden")) {
        // inside the label input, Esc cancels the label (the input's own
        // handler already ran at the target) — it must not close the editor
        if (e.target !== $("ffab-ed-text")) closeEditor();
        return;
      }
      if (!$("ffab-dr-fmt").classList.contains("ffab-hidden")) {
        closeFmt();
        return;
      }
      if (!$("ffab-dr-loadbox").classList.contains("ffab-hidden")) {
        closeLoadBox();
        return;
      }
      // A finished run is followed by writing, so Esc puts the drawer — and the
      // review box under the steps — in front of the reviewer instead of leaving
      // them on the bare crosshair with the pill as the only way back.
      if (pickMode === "step") {
        stopPicking();
        setDrawerOpen(true);
        return;
      }
      if (pickMode === "multi") {
        // The collected picks get their one shared note now; with nothing
        // collected there is nothing to write, so Esc just stands down.
        stopPicking();
        if (pendingTargets.length) openPopover(lastPointer.x, lastPointer.y);
        else setDrawerOpen(true);
        return;
      }
      if (pickMode) stopPicking();
      closePopover();
    }
  }
  document.addEventListener("keydown", onKeydown);

  /* ---------------- removal basket ---------------- */

  async function addToBasket(el) {
    await addBasketEntry({ selector: buildSelector(el), ...(await describeElement(el)) });
  }

  // Descriptor form: picks relayed from a subframe arrive as data, not Elements.
  async function addBasketEntry(target) {
    const already = basket.some((b) => b.selector === target.selector);
    if (!already) {
      basket.push({ ...target, at: new Date().toISOString() });
      await save();
    }
    render();
    // The drawer is hidden while picking, so the marker appearing on the element
    // is the confirmation that it was basketed — and on a repeat pick the same
    // marker pops again, so a duplicate click reads as "already in there".
    const marker = [...$("ffab-markers").children].find((m) => m.dataset.sel === target.selector);
    if (marker) {
      marker.classList.add("ffab-marker-pop");
      setTimeout(() => marker.classList.remove("ffab-marker-pop"), 400);
    }
  }

  /* ---------------- walkthrough steps ---------------- */

  async function addStep(el) {
    await addStepEntry({ selector: buildSelector(el), ...(await describeElement(el)) });
    // The drawer is hidden while picking, so the FAB counter ticking up is the
    // confirmation that a pick landed; the highlight pulses once too, so a step
    // taken on the element the cursor is already resting on still reads as
    // registered rather than as a click that went nowhere.
    const h = $("ffab-highlight");
    h.classList.remove("ffab-flash");
    void h.offsetWidth; // restart the animation for a back-to-back pick
    h.classList.add("ffab-flash");
    setTimeout(() => h.classList.remove("ffab-flash"), 400);
  }

  async function addStepEntry(target) {
    steps.push({ ...target, at: new Date().toISOString() });
    await save();
    render();
  }

  /* ---------------- shared-note picks ("Pick several") ---------------- */

  async function addMultiTarget(el) {
    await addMultiEntry({ selector: buildSelector(el), ...(await describeElement(el)) });
    // No remark exists for these yet, so there is no marker to pop — the
    // highlight flash (as on a step) plus the pill counter is the confirmation
    // that a pick landed.
    const h = $("ffab-highlight");
    h.classList.remove("ffab-flash");
    void h.offsetWidth; // restart the animation for a back-to-back pick
    h.classList.add("ffab-flash");
    setTimeout(() => h.classList.remove("ffab-flash"), 400);
  }

  // Descriptor form: picks relayed from a subframe arrive as data, not Elements.
  // Collected picks are transient — they become real remarks only when the
  // popover's note is saved — so there is nothing to persist here yet.
  async function addMultiEntry(target) {
    const already =
      pendingTargets.some((t) => t.selector === target.selector) ||
      annotations.some((a) => a.selector === target.selector);
    if (!already) {
      pendingTargets.push({ ...target });
      render(); // the pill is the run's live counter, as in step mode
    }
  }

  /* The multi-run's picked-so-far list: while "Pick several" is armed this is
     the only place the collected elements are visible (the drawer is hidden).
     Collapsed to a chip by default — a full list pinned top-right sits on top
     of page content (e.g. the right-hand columns of a report table) and its
     clicks swallow picks aimed at what it covers. The chip is the live count;
     click it for the full list, ✕ a mispick out, click the header to fold it
     back. */
  function renderRun() {
    const box = $("ffab-run");
    const on = pickMode === "multi";
    box.classList.toggle("ffab-hidden", !on);
    if (!on) return;
    // The pulse fires only when the count grew, not on every render; tracked
    // here so expand/collapse can't leave it stale either way.
    const grew = pendingTargets.length > lastRunCount;
    lastRunCount = pendingTargets.length;
    if (!runExpanded) {
      // The node is rebuilt on every render; the pop class rides along only
      // when a pick just landed.
      box.innerHTML =
        `<button class="ffab-run-chip${grew ? " ffab-run-pop" : ""}" id="ffab-run-chip" title="Show the picked elements">
           🎯 <b>${pendingTargets.length}</b> picked
           <span class="ffab-run-hint">Esc for note</span>
           <span class="ffab-run-caret">▾</span>
         </button>`;
      $("ffab-run-chip").addEventListener("click", () => {
        runExpanded = true;
        render();
      });
      return;
    }
    box.innerHTML =
      `<div class="ffab-run-head">
         <button class="ffab-run-collapse" id="ffab-run-collapse" title="Fold back to the chip">🎯 ${pendingTargets.length} picked ▴</button>
         <span class="ffab-run-hint">Esc to write the note</span>
       </div>` +
      (pendingTargets.length
        ? pendingTargets
            .map(
              (t, i) => `
      <div class="ffab-run-row">
        <span class="ffab-run-n">${i + 1}</span>
        <div class="ffab-run-main">
          <span class="ffab-run-label">${escapeHtml(t.label)}</span>
          <span class="ffab-run-sel">${escapeHtml(t.selector)}</span>
        </div>
        <button class="ffab-run-x" data-i="${i}" title="Drop this pick">✕</button>
      </div>`
            )
            .join("")
        : `<div class="ffab-run-empty">Click elements to add them…</div>`);
    $("ffab-run-collapse").addEventListener("click", () => {
      runExpanded = false;
      render();
    });
    box.querySelectorAll(".ffab-run-x").forEach((b) =>
      b.addEventListener("click", () => {
        pendingTargets.splice(+b.dataset.i, 1);
        render();
      })
    );
  }

  /* ---------------- selector & description ---------------- */

  function buildSelector(el) {
    if (el.id) return "#" + CSS.escape(el.id);
    const parts = [];
    let cur = el;
    while (cur && cur !== document.body && parts.length < 4) {
      if (cur.id) {
        parts.unshift("#" + CSS.escape(cur.id));
        break;
      }
      const tag = cur.tagName.toLowerCase();
      const stable = [...cur.classList].filter(
        (c) => !["ffab-hidden", "ffab-on", "ffab-picking", "ffab-current", "ffab-annotating"].includes(c)
      );
      if (stable.length) {
        parts.unshift(`${tag}.${stable.map((c) => CSS.escape(c)).join(".")}`);
      } else {
        const sibs = cur.parentElement
          ? [...cur.parentElement.children].filter((x) => x.tagName === cur.tagName)
          : [];
        const idx = Math.max(1, sibs.indexOf(cur) + 1);
        parts.unshift(`${tag}:nth-of-type(${idx})`);
      }
      cur = cur.parentElement;
    }
    return parts.join(" > ");
  }

  /* A compact, honest serialization of the picked element — the
   * disambiguator when several siblings share a class: the agent sees WHICH
   * button, not just that it was a button. Attributes are allow-listed
   * (id, class, name, data-*, aria-*, …) and truncated, inner text is
   * collapsed and capped — a fingerprint, not a dump. */
  const HTML_ATTRS = /^(id|class|name|type|role|value|placeholder|title|for|href|src|alt|data-|aria-)/i;
  const VOID_TAGS = /^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/i;
  function elHtml(el, maxLen = 320) {
    try {
      const tag = el.tagName.toLowerCase();
      const attrs = [];
      for (const a of el.attributes) {
        if (!HTML_ATTRS.test(a.name)) continue;
        let v = a.value.replace(/\s+/g, " ").trim();
        if (a.name.length + v.length > 64) v = v.slice(0, 60) + "…";
        attrs.push(`${a.name}="${v.replace(/"/g, "'")}"`);
      }
      const open = `<${tag}${attrs.length ? " " + attrs.join(" ") : ""}>`;
      if (VOID_TAGS.test(tag)) return open; // voids take no text, no close tag
      const text = (el.textContent || "").trim().replace(/\s+/g, " ");
      const t = text.length > 90 ? text.slice(0, 87) + "…" : text;
      const s = `${open}${t}</${tag}>`;
      return s.length > maxLen ? s.slice(0, maxLen - 1) + "…" : s;
    } catch {
      return "";
    }
  }

  /* The element's position in the page: up to three ancestor levels plus the
   * element itself, each a compact selector. buildSelector stops at the
   * element's own id/class; the crumb always carries the surrounding
   * context, so two similar components are told apart by WHERE they sit. */
  function elCrumb(el, levels = 3) {
    try {
      const parts = [];
      let cur = el;
      while (cur && cur !== document.body && parts.length < levels) {
        let seg = cur.tagName.toLowerCase();
        if (cur.id) {
          seg += "#" + CSS.escape(cur.id);
        } else {
          const cls = [...cur.classList].filter((c) => !c.startsWith("ffab-"));
          if (cls.length) {
            seg += "." + cls.slice(0, 2).map((c) => CSS.escape(c)).join(".");
          } else if (cur.parentElement) {
            const sibs = [...cur.parentElement.children].filter((x) => x.tagName === cur.tagName);
            if (sibs.length > 1) seg += `:nth-of-type(${Math.max(1, sibs.indexOf(cur) + 1)})`;
          }
        }
        parts.unshift(seg);
        cur = cur.parentElement;
      }
      return parts.join(" > ");
    } catch {
      return "";
    }
  }

  /* React/Next.js detection. Component names come from the fiber walk in the
     page world (see REACT_PROBE_SRC above — Xray vision hides the fiber from
     this world); dev builds carry the source file. Production minifies names
     (Ha, Y0, Panel$1) — those are dropped by the walk rather than reported
     as garbage. Production apps opting in via a Babel plugin
     (data-component, data-inspector-*) are read here too — real DOM
     attributes, visible across worlds. Best-effort throughout: never break a
     pick on React internals. */
  async function reactInfo(el) {
    try {
      let component = null;
      let source = null;

      // Opt-in production instrumentation, readable in any build:
      // babel-plugin-react-component-data-attribute, react-dev-inspector.
      const ins = el.closest("[data-component], [data-inspector-path]");
      if (ins) {
        component = ins.getAttribute("data-component");
        const p = ins.getAttribute("data-inspector-path");
        if (p) source = p + (ins.getAttribute("data-inspector-line") ? ":" + ins.getAttribute("data-inspector-line") : "");
      }

      // The fiber walk itself runs in the page world. wrappedJSObject is the
      // Firefox Xray handle to the page's own window: calling through it runs
      // the probe against page-world expandos and awaits its Promise. Chrome's
      // isolated content world has no such handle and cannot even see the probe
      // function, so there the probe is asked over a CustomEvent pair instead.
      // (In the harness content.js runs as a plain page script — same world —
      // and the probe sits on this very window, so the direct call works.)
      ensureReactProbe();
      const pageWindow = window.wrappedJSObject || window;
      let raw = null;
      if (typeof pageWindow.__ffabReactInfo === "function") {
        raw = await pageWindow.__ffabReactInfo(el.wrappedJSObject || el);
      } else {
        raw = await reactInfoRoundTrip(el);
      }
      if (raw) {
        const found = JSON.parse(raw);
        if (!component && found.component) component = found.component;
        if (!source && found.source) source = found.source;
      }

      if (!component && !source) return null;
      return { ...(component ? { component } : {}), ...(source ? { source } : {}) };
    } catch {
      return null;
    }
  }

  /* Ask the page-world probe from Chrome's isolated content world: dispatch a
   * request CustomEvent carrying the element; the probe answers asynchronously
   * (React 19 source maps) on a matching id. Resolves null if nothing answered
   * (probe blocked by page CSP, or a genuinely non-React page). */
  let reactReqSeq = 0;
  function reactInfoRoundTrip(el) {
    const id = ++reactReqSeq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        document.removeEventListener("ffab:react-res", onRes);
        resolve(null);
      }, 1500);
      const onRes = (e) => {
        if (e.detail && e.detail.id === id) {
          clearTimeout(timer);
          document.removeEventListener("ffab:react-res", onRes);
          resolve(e.detail.json || null);
        }
      };
      document.addEventListener("ffab:react-res", onRes);
      document.dispatchEvent(new CustomEvent("ffab:react-req", { detail: { id, el } }));
    });
  }

  /* "⚛ A > B · 📄 file:line" for the popover and the drawer list; "" when the
     page is not React or names are unknowable — the UI then shows nothing. */
  function compLine(t) {
    const parts = [];
    if (t.component) parts.push("⚛ " + t.component);
    if (t.source) parts.push("📄 " + t.source);
    return parts.join(" · ");
  }

  async function describeElement(el) {
    // Pin the marker to where the element actually was when picked: layouts
    // shift (SPAs re-render, drawers animate, lazy content loads), and a live
    // re-query at paint time can land on a different box than the reviewer
    // clicked. Read synchronously — an await between pick and measure lets a
    // re-render move the element in between. Elements under a position:fixed
    // ancestor (modals, drawers) are pinned in VIEWPORT coordinates — they
    // don't scroll with the page, so page coordinates would drift on scroll;
    // everything else is recorded in page coordinates, which keeps the box
    // glued through scrolling and reloads.
    const r0 = el.getBoundingClientRect();
    const fixed = isPinnedFixed(el);
    const rect = fixed
      ? { left: r0.left, top: r0.top, width: r0.width, height: r0.height }
      : { left: r0.left + scrollX, top: r0.top + scrollY, width: r0.width, height: r0.height };
    const html = elHtml(el); // beside the rect: the live DOM, pre-await
    const path = elCrumb(el);
    const docCtx = `${document.title || "(untitled)"} · ${location.host}${location.pathname}`;
    let label = el.tagName.toLowerCase();
    let content = "";
    const text = (el.textContent || "").trim();
    const aria = el.getAttribute("aria-label");
    const ph = el.getAttribute("placeholder");
    const title = el.getAttribute("title");

    const labelledById = el.getAttribute("aria-labelledby");
    const externalLabel = el.id
      ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`)
      : null;

    if (aria) {
      label = `element “${aria}”`;
    } else if (labelledById && document.getElementById(labelledById)) {
      label = `element “${document.getElementById(labelledById).textContent.trim()}”`;
    } else if (externalLabel) {
      label = `field “${externalLabel.textContent.trim()}”`;
      content = text;
    } else if (el.tagName === "TH") {
      label = `column header “${text}”`;
    } else if (el.tagName === "BUTTON") {
      label = `button “${text}”`;
    } else if (el.tagName === "A" && text) {
      label = `link “${text.slice(0, 50)}${text.length > 50 ? "…" : ""}”`;
    } else if (/^H[1-6]$/.test(el.tagName)) {
      label = `heading “${text}”`;
    } else if (el.tagName === "IMG") {
      label = `image “${el.getAttribute("alt") || el.src.split("/").pop()}”`;
    } else {
      const wrap = el.closest("label, .fld, .field, .form-field, [data-field-label]");
      const wrapLabel = wrap
        ? (wrap.getAttribute("data-field-label") ||
           wrap.querySelector("label")?.textContent ||
           wrap.textContent).trim().slice(0, 40)
        : null;
      if (wrapLabel) {
        label = `field “${wrapLabel}”`;
        content = text;
      } else if (ph) {
        label = `input “${ph}”`;
      } else if (title) {
        label = `element “${title}”`;
      } else if (text && text.length < 90) {
        label = `text “${text.slice(0, 50)}${text.length > 50 ? "…" : ""}”`;
        content = text.slice(0, 120);
      }
    }
    return { page: pageKey, docCtx, label, content: (content || "").slice(0, 140), rect, html, path, ...(fixed ? { pin: "fixed" } : {}), ...(await reactInfo(el)) };
  }

  /** True when the element or an ancestor is position:fixed — such elements
   *  stay put in the viewport while the page scrolls, so their pin must be
   *  viewport coordinates, not page coordinates. */
  function isPinnedFixed(el) {
    try {
      for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
        if (getComputedStyle(n).position === "fixed") return true;
      }
    } catch {
      /* detached or cross-boundary — treat as flow */
    }
    return false;
  }

  /* ---------------- popover ---------------- */

  let editingNum = null; // remark being edited (marker click), vs a fresh pick

  function placePopover(x, y) {
    const pw = 340;
    const ph = 300;
    $("ffab-pop").style.left = `${Math.min(x, innerWidth - pw - 16)}px`;
    $("ffab-pop").style.top = `${Math.min(y, innerHeight - ph - 16)}px`;
  }

  function openPopover(x, y) {
    editingNum = null;
    hide($("ffab-ap-del")); // a fresh pick has no remark to delete yet
    const multi = pendingTargets.length > 0;
    $("ffab-ap-save").textContent = multi
      ? `💾 Save on ${pendingTargets.length} element${pendingTargets.length === 1 ? "" : "s"}`
      : "💾 Save remark";
    if (multi) {
      // One run, one note: the context names the count and what was picked
      // rather than a single element, and the selector line lists them all.
      const names = pendingTargets
        .slice(0, 3)
        .map((t) => t.label)
        .join(" · ");
      $("ffab-ap-ctx").innerHTML =
        `<b>${pendingTargets.length} elements picked</b> — the note goes on each, as its own numbered remark` +
        (pendingTargets.length > 3 ? ` (+${pendingTargets.length - 3} more)` : "") +
        `<br>${escapeHtml(names)}`;
      $("ffab-ap-sel").textContent = pendingTargets.map((t) => t.selector).join("  ·  ");
    } else {
      const cl = compLine(pendingTarget);
      $("ffab-ap-ctx").innerHTML =
        `<b>${escapeHtml(pendingTarget.label)}</b><br>${escapeHtml(pendingTarget.docCtx)}` +
        (cl ? `<br>${escapeHtml(cl)}` : "") +
        (pendingTarget.content
          ? `<br>shows: “${escapeHtml(pendingTarget.content.slice(0, 60))}”`
          : "");
      $("ffab-ap-sel").textContent = pendingTarget.selector;
    }
    $("ffab-ap-note").value = "";
    show($("ffab-pop"));
    placePopover(x, y);
    setTimeout(() => $("ffab-ap-note").focus(), 50);
  }

  // Clicking a numbered marker reopens that remark: same popover, note
  // prefilled, Save writes back onto the annotation instead of adding one.
  function openEditPopover(a, x, y) {
    editingNum = a.num;
    pendingTargets = []; // editing one remark must not fan out onto a stale run
    show($("ffab-ap-del")); // the badge's popover can also remove the remark
    $("ffab-ap-save").textContent = "💾 Save changes";
    const cl = compLine(a);
    $("ffab-ap-ctx").innerHTML =
      `<b>${escapeHtml(a.label)}</b><br>${escapeHtml(a.docCtx)}` +
      (cl ? `<br>${escapeHtml(cl)}` : "");
    $("ffab-ap-sel").textContent = a.selector;
    $("ffab-ap-note").value = a.note;
    show($("ffab-pop"));
    placePopover(x, y);
    setTimeout(() => $("ffab-ap-note").focus(), 50);
  }

  function closePopover() {
    hide($("ffab-pop"));
    pendingTarget = null;
    pendingTargets = [];
    editingNum = null;
  }

  $("ffab-ap-cancel").addEventListener("click", closePopover);
  // Deleting from the badge's own popover — same immediate delete as the
  // drawer's 🗑, without the trip to the drawer.
  $("ffab-ap-del").addEventListener("click", async () => {
    if (editingNum == null) return;
    const i = annotations.findIndex((x) => x.num === editingNum);
    if (i !== -1) annotations.splice(i, 1);
    closePopover();
    await save();
    render();
  });
  $("ffab-ap-save").addEventListener("click", async () => {
    const note = $("ffab-ap-note").value.trim();
    if (!note) return;
    if (editingNum != null) {
      const a = annotations.find((x) => x.num === editingNum);
      if (a) {
        a.note = note;
        await save();
        render();
      }
      closePopover();
      return;
    }
    if (!pendingTarget && !pendingTargets.length) return;
    // A multi-run fans one note out into one numbered remark per picked
    // element, so markers, per-remark editing, and the export all keep working
    // exactly as for individually picked remarks.
    const targets = pendingTargets.length ? pendingTargets : [pendingTarget];
    for (const t of targets) {
      annotations.push({ num: seq++, status: "open", note, ...t, at: new Date().toISOString() });
    }
    await save();
    closePopover();
    render();
  });

  /* ---------------- on-page indicators: outlines + number badges ---------------- */

  /* The picked element's box in viewport coordinates. The LIVE element leads:
     a re-query on each paint means scrolling (page or an inner container),
     zoom, and layout shifts all keep the indicator glued to the element — it
     follows, never lags. When the selector no longer resolves (element
     removed, drawer closed), the recorded pick-time rect is the ghost
     fallback: `pin: "fixed"` entries keep viewport coordinates (they don't
     scroll); flow entries subtract the scroll offset from their page
     coordinates. Returns null when there is nowhere to pin. */
  function entryBox(entry) {
    let el = null;
    try {
      el = document.querySelector(entry.selector);
    } catch {
      /* invalid selector — fall through to the recorded rect */
    }
    if (el) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return { left: r.left, top: r.top, width: r.width, height: r.height };
    }
    if (entry.rect && typeof entry.rect.left === "number" && entry.rect.width > 0) {
      return entry.pin === "fixed"
        ? { left: entry.rect.left, top: entry.rect.top, width: entry.rect.width, height: entry.rect.height }
        : {
            left: entry.rect.left - scrollX,
            top: entry.rect.top - scrollY,
            width: entry.rect.width,
            height: entry.rect.height,
          };
    }
    return null;
  }

  const offScreen = (b) =>
    b.left + b.width < -30 || b.left > innerWidth + 30 || b.top + b.height < -30 || b.top > innerHeight + 30;

  /* The on-page indicators paint only for entries picked on THIS page: a
   * selector recorded on another page of the site may coincidentally match
   * something here — the remark stays in the drawer, but it draws no box and
   * wears no badge away from the page it belongs to. Entries without a page
   * (a record pasted through Load) are treated as this page's. */
  const onThisPage = (e) => !e.page || e.page === pageKey;

  /* The persistent outline around each picked element — the "this one, right
     here" the number badge alone can't always say. Painted under the badges;
     never captures clicks. */
  function renderOverlays() {
    const box = $("ffab-boxes");
    box.innerHTML = "";
    if (!showOutlays) return;
    const paint = (entry, cls) => {
      const b = entryBox(entry);
      if (!b || offScreen(b)) return;
      const d = document.createElement("div");
      d.className = "ffab-box" + (cls ? " " + cls : "");
      d.style.left = `${b.left}px`;
      d.style.top = `${b.top}px`;
      d.style.width = `${b.width}px`;
      d.style.height = `${b.height}px`;
      box.appendChild(d);
    };
    annotations.filter(onThisPage).forEach((a) => paint(a, a.status === "resolved" ? "ffab-box-resolved" : ""));
    basket.filter(onThisPage).forEach((b) => paint(b, "ffab-box-del"));
  }

  function renderMarkers() {
    const box = $("ffab-markers");
    box.innerHTML = "";
    if (!showBadges) return;
    const paint = (entry, cls, text, title, onClick, sel) => {
      const b = entryBox(entry);
      if (!b) return;
      const pos = { left: b.left + b.width, top: b.top };
      // Far off-screen (scrolled away or the recorded spot left the viewport):
      // nothing to point at — hiding beats a badge stranded at the edge.
      if (pos.left < -30 || pos.top < -30 || pos.left > innerWidth + 30 || pos.top > innerHeight + 30) return;
      const m = document.createElement("div");
      m.className = cls;
      m.textContent = text;
      m.title = title;
      if (sel) m.dataset.sel = sel;
      m.style.left = `${Math.min(pos.left, innerWidth - 10)}px`;
      m.style.top = `${Math.max(pos.top, 14)}px`;
      m.addEventListener("click", () => onClick(m));
      box.appendChild(m);
    };
    annotations.filter(onThisPage).forEach((a) =>
      paint(
        a,
        "ffab-marker" + (a.status === "resolved" ? " ffab-resolved" : ""),
        a.num,
        a.note,
        (m) => openEditPopover(a, parseFloat(m.style.left) + 18, parseFloat(m.style.top) + 14)
      )
    );
    // basket items get their own ✕ badge so marked-for-removal elements are
    // readable at a glance, distinct from the numbered remark markers
    basket.filter(onThisPage).forEach((b) =>
      paint(b, "ffab-marker ffab-marker-del", "✕", `Remove: ${b.label || b.selector}`, () =>
        show($("ffab-drawer")),
      b.selector
      )
    );
  }

  let markersQueued = false;
  function queueMarkers() {
    if (markersQueued) return;
    markersQueued = true;
    const flush = () => {
      markersQueued = false;
      renderMarkers();
    };
    requestAnimationFrame(flush);
    // rAF is starved in headless runs and throttled to zero in background
    // tabs — the timeout keeps markers correct there; the double render is
    // idempotent and cheap.
    setTimeout(flush, 60);
  }
  document.addEventListener("scroll", queueMarkers, { capture: true, passive: true });
  addEventListener("resize", queueMarkers);

  /* ---------------- drawer ---------------- */

  /** Clear all is offered only when there is something to clear. */
  function syncClearAll() {
    const any = !!(annotations.length || basket.length || steps.length || review.trim() || notes.length || shots.length);
    if (!any) closeAsk(); // a hidden button must not come back with its ask open
    $("ffab-dr-clear").classList.toggle("ffab-hidden", !any);
  }

  /** Scroll an element into view and flash the highlight on it. */
  function locate(selector, btn) {
    let el = null;
    try {
      el = document.querySelector(selector);
    } catch {
      /* handled below — the selector no longer resolves */
    }
    if (!el) {
      // The view changed under the annotation. Say so on the button that asked,
      // for the same reason Copy does: a dialog here is one more modal, and a page
      // that shows a few of them has its dialogs suppressed without a word.
      if (btn) flashButton(btn, "⌖ not here", false);
      return;
    }
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    const r = el.getBoundingClientRect();
    const h = $("ffab-highlight");
    h.style.left = `${r.left - 3}px`;
    h.style.top = `${r.top - 3}px`;
    h.style.width = `${r.width + 6}px`;
    h.style.height = `${r.height + 6}px`;
    show(h);
    setTimeout(() => {
      if (!pickMode) hide(h);
    }, 1600);
  }

  function render() {
    const removing = pickMode === "remove";
    const stepping = pickMode === "step";
    const multi = pickMode === "multi";
    const region = pickMode === "region";
    const open = annotations.filter((a) => a.status === "open").length;
    // While removal-/step-/multi-picking, the FAB becomes that run's live
    // counter — the drawer is hidden at that point, so it is the only running
    // feedback.
    $("ffab-fab-label").textContent = removing
      ? "🚫 Remove"
      : stepping
        ? "🧭 Steps"
        : multi
          ? "🎯 Picking"
          : region
            ? "📷 Region"
            : "📝 Feedback";
    $("ffab-cnt").textContent = removing
      ? basket.length
      : stepping
        ? steps.length
        : multi
          ? pendingTargets.length
          : region
            ? shots.length
            : open;
    syncClearAll();
    syncPillClear();
    try {
      browser.runtime.sendMessage({ type: "ffab:badge", count: open });
    } catch {
      /* background unreachable — badge is cosmetic */
    }

    const list = $("ffab-dr-list");
    list.innerHTML = annotations.length
      ? annotations
          .map((a, i) => {
            const cl = compLine(a);
            return `
      <div class="ffab-ann ${a.status === "resolved" ? "ffab-resolved" : ""}">
        <div class="ffab-ann-top">
          <span class="ffab-n">${a.num}</span>
          <span class="ffab-ann-label">${escapeHtml(a.label)}</span>
          <span class="ffab-badge ${a.status === "resolved" ? "ffab-b-ok" : "ffab-b-review"}">${a.status}</span>
        </div>
        <div class="ffab-ann-sel">${escapeHtml(a.selector)}</div>
        ${a.html ? `<div class="ffab-ann-quote">${escapeHtml(a.html)}</div>` : ""}
        ${cl ? `<div class="ffab-ann-quote">${escapeHtml(cl)}</div>` : ""}
        <div class="ffab-ann-quote">${escapeHtml(a.docCtx)}${a.content ? ` · shows “${escapeHtml(a.content.slice(0, 60))}”` : ""}</div>
        <div class="ffab-ann-note">${escapeHtml(a.note)}</div>
        <div class="ffab-ann-tools">
          <button data-act="locate" data-i="${i}">⌖ locate</button>
          <button data-act="resolve" data-i="${i}">${a.status === "resolved" ? "↩ reopen" : "✓ resolve"}</button>
          <button data-act="del" data-i="${i}">🗑 delete</button>
        </div>
      </div>`;
          })
          .join("")
      : `<div class="ffab-dr-empty">No remarks yet.<br>Click <b>🎯 Pick element</b>, then click anything — a field, a column, a button — and write what you want changed.<br><br>To explain the run that got you here, use <b>🧭 Record steps</b> — click element after element, then Esc and write your review.<br><br>To delete elements instead, use <b>🚫 Remove element</b> — picks drop straight into the removal basket.<br><br>To say the same thing about a whole group, use <b>🎯 Pick several</b> — click each element, press Esc, and write the note once; it lands on each as its own remark.<br><br>To show instead of tell, use <b>📷 Screenshot region</b> — drag a rectangle and the shot is saved with your note.<br><br>To comment on the page as a whole, use the <b>🗒 Page notes</b> box above.<br><br>Or paste a CSS selector from Firefox Inspect below.</div>`;

    list.querySelectorAll("button").forEach((b) =>
      b.addEventListener("click", async () => {
        const a = annotations[+b.dataset.i];
        if (b.dataset.act === "del") annotations.splice(+b.dataset.i, 1);
        if (b.dataset.act === "resolve")
          a.status = a.status === "resolved" ? "open" : "resolved";
        if (b.dataset.act === "locate") {
          locate(a.selector, b);
          return; // nothing changed — no save, no re-render
        }
        await save();
        render();
      })
    );

    renderSteps();
    renderNotes();
    renderBasket();
    renderShots();
    renderRun();
    renderOverlays();

    renderMarkers();
  }

  /* Page notes: free-text comments about the page as a whole — no element
     pick involved. The input lives in the static markup (never re-rendered,
     so typing is never interrupted); only the list is rebuilt. */
  /* The page's own name for a note: its H1 when there is one (that is what
     the reviewer sees on screen), else the document title. */
  function pageTitle() {
    try {
      const t = (document.querySelector("h1")?.textContent || "").trim();
      if (t) return t.slice(0, 60);
    } catch {
      /* fall through to the document title */
    }
    return (document.title || location.pathname || "page").slice(0, 60);
  }

  /* Where a note was written: the H1/title names the screen, the URL path
     pins it. Null for notes from older builds that carry neither. */
  function noteWhere(n) {
    if (!n.url && !n.title) return null;
    let path = "";
    try {
      path = n.url ? new URL(n.url).pathname : "";
    } catch {
      path = "";
    }
    const name = (n.title || path || "page").slice(0, 60);
    return { name, path };
  }

  function renderNotes() {
    const list = $("ffab-dr-notes-list");
    list.innerHTML = notes.length
      ? notes
          .map((n, i) => {
            const w = noteWhere(n);
            const caption = w ? (w.path && w.name !== w.path ? `${w.name} · ${w.path}` : w.name) : "";
            return `
      <div class="ffab-bk-row">
        <div class="ffab-bk-main">
          <span class="ffab-bk-label">${escapeHtml(n.text)}</span>
          ${caption ? `<span class="ffab-bk-sel">${escapeHtml(caption)}</span>` : ""}
        </div>
        <button class="ffab-bk-x" data-act="note-del" data-i="${i}" title="Delete note">✕</button>
      </div>`;
          })
          .join("")
      : `<div class="ffab-run-empty">No page notes yet — add one below.</div>`;
    list.querySelectorAll("button").forEach((b) =>
      b.addEventListener("click", async () => {
        if (b.dataset.act === "note-del") notes.splice(+b.dataset.i, 1);
        await save();
        render();
      })
    );
  }

  /**
   * The walkthrough: the ordered run of picks, with the review box that explains
   * it right underneath. Rows reuse the basket's row classes — the two lists are
   * structurally the same thing, one red and one teal.
   */
  function renderSteps() {    const box = $("ffab-dr-steps");
    const has = !!steps.length;
    box.classList.toggle("ffab-hidden", !has);
    // The review box is static markup, so typing in it survives a re-render —
    // never overwrite it while the reviewer is in it. It stays visible when steps
    // were cleared but words are still there, so nothing can be lost out of sight.
    $("ffab-dr-review").classList.toggle("ffab-hidden", !has && !review.trim());
    const ta = $("ffab-dr-review-note");
    if (document.activeElement !== ta && ta.value !== review) ta.value = review;

    if (!has) {
      box.innerHTML = "";
      return;
    }
    box.innerHTML =
      `<div class="ffab-st-head">
         <span class="ffab-st-title">🧭 Steps to reproduce (${steps.length})</span>
         <button class="ffab-st-clear" data-act="steps-clear">clear</button>
       </div>` +
      steps
        .map(
          (s, i) => `
      <div class="ffab-bk-row">
        <span class="ffab-st-n">${i + 1}</span>
        <div class="ffab-bk-main">
          <span class="ffab-bk-label">${escapeHtml(s.label)}</span>
          <span class="ffab-bk-sel">${escapeHtml(s.selector)}</span>
        </div>
        <button class="ffab-bk-x" data-act="step-locate" data-i="${i}" title="Show me">⌖</button>
        <button class="ffab-bk-x" data-act="step-del" data-i="${i}" title="Remove step">✕</button>
      </div>`
        )
        .join("");

    box.querySelectorAll("button").forEach((b) =>
      b.addEventListener("click", async () => {
        if (b.dataset.act === "steps-clear") steps = [];
        else if (b.dataset.act === "step-del") steps.splice(+b.dataset.i, 1);
        else if (b.dataset.act === "step-locate") {
          locate(steps[+b.dataset.i]?.selector, b);
          return; // showing beats telling — nothing to save
        }
        await save();
        render();
      })
    );
  }

  /** The removal basket: a compact hit-list above the remarks, no notes involved. */
  function renderBasket() {
    const box = $("ffab-dr-basket");
    box.classList.toggle("ffab-hidden", !basket.length);
    if (!basket.length) {
      box.innerHTML = "";
      return;
    }
    box.innerHTML =
      `<div class="ffab-bk-head">
         <span class="ffab-bk-title">🚫 Remove these elements (${basket.length})</span>
         <button class="ffab-bk-clear" data-act="basket-clear">clear</button>
       </div>` +
      basket
        .map(
          (b, i) => `
      <div class="ffab-bk-row">
        <div class="ffab-bk-main">
          <span class="ffab-bk-label">${escapeHtml(b.label)}</span>
          <span class="ffab-bk-sel">${escapeHtml(b.selector)}</span>
        </div>
        <button class="ffab-bk-x" data-act="basket-del" data-i="${i}" title="Remove from basket">✕</button>
      </div>`
        )
        .join("");

    box.querySelectorAll("button").forEach((b) =>
      b.addEventListener("click", async () => {
        if (b.dataset.act === "basket-clear") basket = [];
        else basket.splice(+b.dataset.i, 1);
        await save();
        render();
      })
    );
  }

  /* ---------------- region screenshots (drawer) ---------------- */

  /* Thumbnails + per-shot notes. The PNG travels inside the record (storage,
     JSON export, paste-back Load), so a shot taken on one machine shows up
     with its note wherever the record is loaded. Notes persist debounced and
     never trigger a re-render while focused — typing must not fight render(). */
  function renderShots() {
    const box = $("ffab-dr-shots");
    box.classList.toggle("ffab-hidden", !shots.length);
    if (!shots.length) {
      box.innerHTML = "";
      return;
    }
    box.innerHTML =
      `<div class="ffab-sh-head">
         <span class="ffab-sh-title">📷 Region screenshots (${shots.length})</span>
         <button class="ffab-sh-clear" data-act="shots-clear">clear</button>
       </div>` +
      shots
        .map(
          (s, i) => `
      <div class="ffab-shot-row">
        <img class="ffab-shot-img" data-act="shot-zoom" data-i="${i}" src="${shotUrl(s)}" alt="region ${i + 1}" title="Click to draw on this screenshot">
        <div class="ffab-shot-main">
          <span class="ffab-shot-meta">${Math.round(s.rect.width)}×${Math.round(s.rect.height)} · ${escapeHtml(s.url)}</span>
          <input class="ffab-shot-note" data-i="${i}" placeholder="What should the agent notice here?" value="${escapeHtml(s.note)}">
        </div>
        <button class="ffab-bk-x" data-act="shot-copy" data-i="${i}" title="Copy the image — paste it into a chat">📋</button>
        <button class="ffab-bk-x" data-act="shot-del" data-i="${i}" title="Delete screenshot">✕</button>
      </div>`
        )
        .join("");

    box.querySelectorAll("button").forEach((b) =>
      b.addEventListener("click", async () => {
        if (b.dataset.act === "shot-copy") {
          const i = +b.dataset.i;
          shotBlob(shots[i], (bl) => {
            if (!bl) return;
            writeImageToClipboard(bl).then((ok) => flashButton(b, ok ? "✓ Copied" : "⚠ Failed", ok));
          });
          return; // nothing about the record changed
        }
        if (b.dataset.act === "shot-del") shots.splice(+b.dataset.i, 1);
        else if (b.dataset.act === "shots-clear") shots = [];
        await save();
        render();
      })
    );
    box.querySelectorAll(".ffab-shot-img").forEach((img) =>
      img.addEventListener("click", () => openEditor(+img.dataset.i))
    );
    box.querySelectorAll(".ffab-shot-note").forEach((inp) =>
      inp.addEventListener("input", () => {
        shots[+inp.dataset.i].note = inp.value;
        syncClearAll();
        clearTimeout(inp.__ffabSave);
        inp.__ffabSave = setTimeout(save, 300);
      })
    );
  }

  /* ---------------- screenshot annotator ---------------- */

  // Click a screenshot thumbnail to draw on it: pen, arrow, rectangle, or a
  // text label, in a few colors and widths. Marks persist in the record as
  // vectors (the capture stays pristine) and composite over it for display
  // and export — so a label stays editable: click it to change the words,
  // even in a later session, and undo reaches back across sessions.
  let editing = null; // shots index while the editor is open
  let edState = null; // { natW, natH, kx, ky, srcDisp, marks, tool, color, width }
  let edDrawing = null; // the mark being drawn right now
  let edTextBox = null; // drag rectangle sizing a text label (text tool)
  let edTextRestore = null; // the label being edited, to put back on Escape
  let edMoving = null; // { mark, start, snap } while the move tool drags a mark

  /* The composite (image + marks) rendered for thumbnails and export. Cached
     per session: marks live in the record alongside the PRISTINE capture, so
     they can be edited (text especially) and re-exported without drift. */
  const shotCache = new Map();

  function primeShot(s) {
    if (!s || !Array.isArray(s.marks) || !s.marks.length) return;
    if (shotCache.has(s)) return;
    const img = new Image();
    img.onload = () => {
      if (shotCache.has(s)) return;
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0);
      for (const m of s.marks) edDrawMark(ctx, m, 1, 1, img);
      shotCache.set(s, c.toDataURL("image/png"));
      render();
    };
    img.src = s.image;
  }

  function shotUrl(s) {
    return shotCache.get(s) || s.image;
  }

  /* Marks are stored in the image's NATURAL coordinates (they must survive
     display scaling); the editor works in display coordinates. */
  function edToNatural(m, sx, sy) {
    const c = (p) => [p[0] * sx, p[1] * sy];
    const out = { tool: m.tool, color: m.color, width: m.width * sx };
    if (m.points) out.points = m.points.map(c);
    if (m.from) {
      out.from = c(m.from);
      out.to = c(m.to);
    }
    if (m.at) out.at = c(m.at);
    if (m.text != null) out.text = m.text;
    return out;
  }

  function edToDisplay(m, kx, ky) {
    const c = (p) => [p[0] * kx, p[1] * ky];
    const out = { tool: m.tool, color: m.color, width: m.width * kx };
    if (m.points) out.points = m.points.map(c);
    if (m.from) {
      out.from = c(m.from);
      out.to = c(m.to);
    }
    if (m.at) out.at = c(m.at);
    if (m.text != null) out.text = m.text;
    return out;
  }

  // Per-tool one-liner so the toolbar always says what the tool expects next.
  const ED_HINTS = {
    move: "Drag a drawn mark to reposition it",
    pen: "Drag on the image to draw",
    arrow: "Drag from where → to what you're pointing at",
    rect: "Drag around the area to box it",
    blur: "Drag over what to hide",
    text: "Drag a box for the label — Enter commits (click a label to edit it)",
  };

  function openEditor(i) {
    const s = shots[i];
    if (!s) return;
    const probe = new Image();
    probe.onload = () => {
      const maxW = innerWidth - 60;
      const maxH = innerHeight - 120; // leave room for the toolbar
      const k = Math.min(maxW / probe.naturalWidth, maxH / probe.naturalHeight, 1);
      const w = Math.max(1, Math.round(probe.naturalWidth * k));
      const h = Math.max(1, Math.round(probe.naturalHeight * k));
      const kx = w / probe.naturalWidth;
      const ky = h / probe.naturalHeight;
      const img = $("ffab-ed-img");
      img.src = shotUrl(s);
      img.style.width = `${w}px`;
      img.style.height = `${h}px`;
      const c = $("ffab-ed-canvas");
      c.width = w;
      c.height = h;
      c.style.cursor = "crosshair";
      const disp = document.createElement("canvas"); // display-sized copy the blur tool can sample
      disp.width = w;
      disp.height = h;
      disp.getContext("2d").drawImage(probe, 0, 0, w, h);
      edState = {
        natW: probe.naturalWidth,
        natH: probe.naturalHeight,
        kx,
        ky,
        srcDisp: disp,
        marks: Array.isArray(s.marks) ? s.marks.map((m) => edToDisplay(m, kx, ky)) : [],
        tool: "pen",
        color: "#e5484d",
        width: 3,
      };
      edDrawing = null;
      edTextBox = null;
      edTextRestore = null;
      edMoving = null;
      edRedraw();
      $("ffab-ed-hint").textContent = ED_HINTS[edState.tool];
      show($("ffab-editor"));
      editing = i;
    };
    probe.onerror = () => {};
    probe.src = s.image; // the pristine capture — marks overlay it in the editor
  }

  function closeEditor() {
    hide($("ffab-editor"));
    hide($("ffab-ed-text"));
    editing = null;
    edState = null;
    edDrawing = null;
    edTextBox = null;
    edTextRestore = null;
    edMoving = null;
  }

  function edPos(e) {
    const r = $("ffab-ed-canvas").getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  /* One mark, drawn at any scale: kx/ky map editor (display) coordinates to
     the image's natural size for the Save-time composite; 1/1 while editing.
     `src` is the UN-annotated image at the matching scale — the blur tool
     samples it to pixelate its region. */
  function edDrawMark(ctx, m, kx, ky, src) {
    const k = (kx + ky) / 2;
    ctx.strokeStyle = m.color;
    ctx.fillStyle = m.color;
    ctx.lineWidth = m.width * k;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (m.tool === "pen") {
      ctx.beginPath();
      m.points.forEach(([x, y], i) => (i ? ctx.lineTo(x * kx, y * ky) : ctx.moveTo(x * kx, y * ky)));
      ctx.stroke();
    } else if (m.tool === "arrow") {
      const [x1, y1] = [m.from[0] * kx, m.from[1] * ky];
      const [x2, y2] = [m.to[0] * kx, m.to[1] * ky];
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      const ang = Math.atan2(y2 - y1, x2 - x1);
      const head = (10 + m.width * 2) * k;
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - head * Math.cos(ang - 0.45), y2 - head * Math.sin(ang - 0.45));
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - head * Math.cos(ang + 0.45), y2 - head * Math.sin(ang + 0.45));
      ctx.stroke();
    } else if (m.tool === "rect") {
      const x = Math.min(m.from[0], m.to[0]) * kx;
      const y = Math.min(m.from[1], m.to[1]) * ky;
      const w = Math.abs(m.to[0] - m.from[0]) * kx;
      const h = Math.abs(m.to[1] - m.from[1]) * ky;
      if (w < 2 || h < 2) return;
      ctx.strokeRect(x, y, w, h);
    } else if (m.tool === "blur") {
      const x = Math.min(m.from[0], m.to[0]) * kx;
      const y = Math.min(m.from[1], m.to[1]) * ky;
      const w = Math.abs(m.to[0] - m.from[0]) * kx;
      const h = Math.abs(m.to[1] - m.from[1]) * ky;
      if (w < 4 || h < 4 || !src) return;
      // Pixelate: downscale the region to a handful of blocks, then upscale
      // with smoothing off — reads as redaction, unlike a smear.
      const tw = Math.max(1, Math.round(w / 14));
      const th = Math.max(1, Math.round(h / 14));
      const t = document.createElement("canvas");
      t.width = tw;
      t.height = th;
      t.getContext("2d").drawImage(src, x, y, w, h, 0, 0, tw, th);
      const smooth = ctx.imageSmoothingEnabled;
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(t, 0, 0, tw, th, x, y, w, h);
      ctx.imageSmoothingEnabled = smooth;
      ctx.save();
      ctx.strokeStyle = "rgba(20,24,45,0.35)"; // a hair of definition on the boundary
      ctx.lineWidth = Math.max(1, k);
      ctx.strokeRect(x, y, w, h);
      ctx.restore();
    } else if (m.tool === "text") {
      const size = 14 * k;
      ctx.font = `600 ${size}px -apple-system, "Segoe UI", Roboto, sans-serif`;
      const tw = ctx.measureText(m.text).width;
      const pad = 4 * k;
      ctx.save();
      ctx.fillStyle = "rgba(255,255,255,0.92)";
      ctx.fillRect(m.at[0] * kx - pad, m.at[1] * ky - size, tw + pad * 2, size + 8 * k);
      ctx.restore();
      ctx.fillStyle = m.color;
      ctx.fillText(m.text, m.at[0] * kx, m.at[1] * ky);
    }
  }

  function edRedraw() {
    const c = $("ffab-ed-canvas");
    const ctx = c.getContext("2d");
    ctx.clearRect(0, 0, c.width, c.height);
    for (const m of edState.marks) edDrawMark(ctx, m, 1, 1, edState.srcDisp);
    if (edTextBox) {
      // live preview of the label box being dragged
      ctx.save();
      ctx.strokeStyle = "rgba(79,70,229,0.85)";
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(
        Math.min(edTextBox.from[0], edTextBox.to[0]),
        Math.min(edTextBox.from[1], edTextBox.to[1]),
        Math.abs(edTextBox.to[0] - edTextBox.from[0]),
        Math.abs(edTextBox.to[1] - edTextBox.from[1])
      );
      ctx.restore();
    }
    if (edMoving) {
      // selection outline around the mark being moved
      const b = edMarkBounds(edMoving.mark);
      ctx.save();
      ctx.strokeStyle = "rgba(79,70,229,0.9)";
      ctx.lineWidth = 1;
      ctx.setLineDash([5, 3]);
      ctx.strokeRect(b.x - 5, b.y - 5, b.w + 10, b.h + 10);
      ctx.restore();
    }
  }

  /* ---- move tool: hit-test + translate ---- */

  function distToSegment(p, a, b) {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    let t = len2 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
  }

  function edMarkBounds(m) {
    if (m.tool === "pen") {
      let x0 = Infinity,
        y0 = Infinity,
        x1 = -Infinity,
        y1 = -Infinity;
      for (const [x, y] of m.points) {
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
      return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    }
    if (m.tool === "text") {
      const ctx = $("ffab-ed-canvas").getContext("2d");
      ctx.font = '600 14px -apple-system, "Segoe UI", Roboto, sans-serif';
      return { x: m.at[0] - 4, y: m.at[1] - 14, w: ctx.measureText(m.text).width + 8, h: 22 };
    }
    const x = Math.min(m.from[0], m.to[0]);
    const y = Math.min(m.from[1], m.to[1]);
    return { x, y, w: Math.abs(m.to[0] - m.from[0]), h: Math.abs(m.to[1] - m.from[1]) };
  }

  /* Which mark owns this point — topmost (last drawn) first. Strokes and
     arrows grab by proximity to their line; boxes/labels grab anywhere
     inside their bounds. */
  function edHitMark(p) {
    for (let i = edState.marks.length - 1; i >= 0; i--) {
      const m = edState.marks[i];
      if (m.tool === "pen") {
        let hit = m.points.length === 1 && Math.hypot(p[0] - m.points[0][0], p[1] - m.points[0][1]) <= 8;
        for (let s = 0; !hit && s + 1 < m.points.length; s++) {
          if (distToSegment(p, m.points[s], m.points[s + 1]) <= 8) hit = true;
        }
        if (hit) return m;
      } else if (m.tool === "arrow") {
        if (distToSegment(p, m.from, m.to) <= 8) return m;
      } else {
        const b = edMarkBounds(m);
        if (p[0] >= b.x - 6 && p[0] <= b.x + b.w + 6 && p[1] >= b.y - 6 && p[1] <= b.y + b.h + 6) return m;
      }
    }
    return null;
  }

  function edTranslate(m, src, dx, dy) {
    const t = (pt) => [pt[0] + dx, pt[1] + dy];
    if (m.points) m.points = src.points.map(t);
    if (m.from) {
      m.from = t(src.from);
      m.to = t(src.to);
    }
    if (m.at) m.at = t(src.at);
  }

  function onEdDown(e) {
    if (editing == null || !edState) return;
    if (e.target !== $("ffab-ed-canvas")) return;
    if (edState.tool === "move") {
      e.preventDefault();
      try {
        e.target.setPointerCapture(e.pointerId);
      } catch {
        /* synthetic events carry no active pointer — mouse still works */
      }
      const hit = edHitMark(edPos(e));
      if (hit) {
        edState.marks.splice(edState.marks.indexOf(hit), 1);
        edState.marks.push(hit); // a moved mark comes to the front
        edMoving = { mark: hit, start: edPos(e), snap: JSON.parse(JSON.stringify(hit)) };
      }
      return;
    }
    if (edState.tool === "text") {
      // drag a box to size the label; a plain click keeps the auto-width flow
      commitEdText(); // settle any open input first — blur ordering is unreliable
      e.preventDefault(); // keep focus on the label input: the pointerdown default would steal it back
      edTextBox = { from: edPos(e), to: edPos(e) };
      edRedraw();
      return;
    }
    e.preventDefault();
    try {
      e.target.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic events carry no active pointer — mouse still works */
    }
    const p = edPos(e);
    edDrawing =
      edState.tool === "pen"
        ? { tool: "pen", color: edState.color, width: edState.width, points: [p] }
        : { tool: edState.tool, color: edState.color, width: edState.width, from: p, to: p };
    edState.marks.push(edDrawing);
    edRedraw();
  }

  function onEdMove(e) {
    if (!edDrawing && !edTextBox && !edMoving) return;
    e.preventDefault();
    const p = edPos(e);
    if (edMoving) {
      edTranslate(edMoving.mark, edMoving.snap, p[0] - edMoving.start[0], p[1] - edMoving.start[1]);
    } else if (edTextBox) edTextBox.to = p;
    else if (edDrawing.tool === "pen") edDrawing.points.push(p);
    else edDrawing.to = p;
    edRedraw();
  }

  function onEdUp(e) {
    if (edTextBox && edState) {
      const b = edTextBox;
      edTextBox = null;
      const w = Math.abs(b.to[0] - b.from[0]);
      const h = Math.abs(b.to[1] - b.from[1]);
      // a real drag sizes the label box; a plain click only reopens an
      // existing label for editing — creating text requires the drag
      if (w < 8 && h < 8) placeTextInput(b.from, null);
      else placeTextInput([Math.min(b.from[0], b.to[0]), Math.min(b.from[1], b.to[1])], Math.max(60, Math.round(w)));
      edRedraw();
      return;
    }
    if (edMoving && e && typeof e.clientX === "number") {
      // the release point is the drag's final position — some input stacks
      // don't fire a move at the same spot first
      const p = edPos(e);
      edTranslate(edMoving.mark, edMoving.snap, p[0] - edMoving.start[0], p[1] - edMoving.start[1]);
      edRedraw();
    }
    edDrawing = null;
    edMoving = null;
  }

  /* Open the label input at `p` ([x,y] display coords). `width` (from a
     drag) fixes the input to exactly that size; null auto-sizes. A plain
     click (width null) on an existing label reopens it for editing; on empty
     canvas it does nothing — text is created by dragging a box. */
  function placeTextInput(p, width) {
    const inp = $("ffab-ed-text");
    const ctx = $("ffab-ed-canvas").getContext("2d");
    ctx.font = '600 14px -apple-system, "Segoe UI", Roboto, sans-serif';
    const hit =
      width == null
        ? edState.marks.findIndex(
            (m) =>
              m.tool === "text" &&
              p[0] >= m.at[0] - 6 &&
              p[0] <= m.at[0] + ctx.measureText(m.text).width + 8 &&
              p[1] >= m.at[1] - 18 &&
              p[1] <= m.at[1] + 10
          )
        : -1;
    if (hit !== -1) {
      const mark = edState.marks.splice(hit, 1)[0]; // lifted out: commit re-inserts, Escape puts it back
      edTextRestore = mark;
      inp.dataset.x = mark.at[0];
      inp.dataset.y = mark.at[1];
      inp.style.left = `${mark.at[0]}px`;
      inp.style.top = `${Math.max(0, mark.at[1] - 16)}px`;
      inp.value = mark.text;
      inp.dataset.fixedw = "";
    } else if (width != null) {
      edTextRestore = null;
      inp.dataset.x = p[0];
      inp.dataset.y = p[1];
      inp.style.left = `${p[0]}px`;
      inp.style.top = `${Math.max(0, p[1] - 16)}px`;
      inp.value = "";
      inp.dataset.fixedw = String(width);
    } else {
      return; // plain click on empty canvas — drag a box to create a label
    }
    edAutoSize(inp);
    show(inp);
    inp.focus();
    if (edTextRestore) inp.select();
    if (document.activeElement !== inp) inp.focus(); // some browsers need a second nudge
  }

  function edAutoSize(inp) {
    if (inp.dataset.fixedw) {
      inp.style.width = `${inp.dataset.fixedw}px`; // dragged box: the input keeps exactly that size
      return;
    }
    inp.style.width = `${Math.max(80, 24 + inp.value.length * 8)}px`;
  }

  function commitEdText() {
    const inp = $("ffab-ed-text");
    if (inp.classList.contains("ffab-hidden") || !edState) return;
    const t = inp.value.trim();
    const at = [+inp.dataset.x, +inp.dataset.y];
    const color = edTextRestore ? edTextRestore.color : edState.color;
    const restore = edTextRestore;
    edTextRestore = null;
    hide(inp);
    if (t) edState.marks.push({ tool: "text", color, at, text: t });
    else if (restore) edState.marks.push(restore); // emptied an existing label — keep the old words
    edRedraw();
  }

  async function saveEditor() {
    const i = editing;
    if (i == null || !edState) return;
    const s = shots[i];
    const state = edState; // closeEditor nulls it — capture first
    closeEditor();
    if (!s) return;
    s.marks = state.marks.map((m) => edToNatural(m, 1 / state.kx, 1 / state.ky));
    shotCache.delete(s); // the composite is stale — re-render from the pristine image
    primeShot(s);
    shotBlob(s, async (b) => {
      if (!b) return;
      const ok = await writeImageToClipboard(b);
      const hintEl = $("ffab-ed-hint"); // honest about the clipboard outcome
      hintEl.textContent = ok ? "💾 Saved — image on clipboard, paste it into the chat" : "💾 Saved — clipboard image blocked; use the shot's 📋 button or 📷 png";
    });
    await save();
    render();
  }

  const edCanvas = $("ffab-ed-canvas");
  edCanvas.addEventListener("pointerdown", onEdDown, true);
  edCanvas.addEventListener("pointermove", onEdMove, true);
  edCanvas.addEventListener("pointerup", onEdUp, true);
  const edTextInput = $("ffab-ed-text");
  // Enter commits, Escape cancels/restores, and clicking away (toolbar, another
  // mark) commits too — the label is never lost to a stray click.
  edTextInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") commitEdText();
    else if (e.key === "Escape") {
      hide(edTextInput);
      if (edTextRestore && edState) {
        edState.marks.push(edTextRestore);
        edTextRestore = null;
        edRedraw();
      }
    }
  });
  edTextInput.addEventListener("blur", commitEdText);
  edTextInput.addEventListener("input", () => edAutoSize(edTextInput));

  document.querySelectorAll("#ffab-editor [data-ed]").forEach((b) =>
    b.addEventListener("click", () => {
      if (!edState) return;
      commitEdText(); // an open label must land in marks before undo/clear/save
      const act = b.dataset.ed;
      if (act === "move" || act === "pen" || act === "arrow" || act === "rect" || act === "blur" || act === "text") {
        edState.tool = act;
        edTextBox = null;
        edMoving = null;
        $("ffab-ed-hint").textContent = ED_HINTS[act];
        document
          .querySelectorAll("#ffab-editor [data-ed].ffab-ed-tool")
          .forEach((x) => x.classList.toggle("ffab-on", x === b));
        edCanvas.style.cursor = act === "move" ? "move" : "crosshair";
      } else if (act === "undo") {
        edState.marks.pop();
        edRedraw();
      } else if (act === "clear") {
        edState.marks = [];
        edRedraw();
      } else if (act === "cancel") {
        closeEditor();
      } else if (act === "save") {
        saveEditor();
      }
    })
  );
  document.querySelectorAll("#ffab-editor [data-color]").forEach((b) =>
    b.addEventListener("click", () => {
      if (!edState) return;
      edState.color = b.dataset.color;
      document
        .querySelectorAll("#ffab-editor [data-color]")
        .forEach((x) => x.classList.toggle("ffab-on", x === b));
    })
  );
  document.querySelectorAll("#ffab-editor [data-w]").forEach((b) =>
    b.addEventListener("click", () => {
      if (!edState) return;
      edState.width = +b.dataset.w;
      document.querySelectorAll("#ffab-editor [data-w]").forEach((x) => x.classList.toggle("ffab-on", x === b));
    })
  );

  /* ---------------- pill / drawer wiring ---------------- */

  // The toolbar button puts only the pill on the page; the drawer opens from the
  // pill and from nowhere else. Both are gone on page load, so the host page is
  // untouched until the reviewer asks for the pill.
  $("ffab-fab").addEventListener("click", () => {
    // While picking, a pill click means "cancel" rather than "toggle the drawer".
    if (pickMode) {
      // …except a finished multi-run: those picks would be lost on the way to
      // the drawer, so the pill click lands them in the popover instead, as Esc does.
      const targets = pickMode === "multi" && pendingTargets.length;
      stopPicking();
      if (targets) openPopover(lastPointer.x, lastPointer.y);
      else setDrawerOpen(true);
      return;
    }
    setDrawerOpen(!isDrawerOpen());
  });
  // Clear all from the pill itself: a ✕ rides on the pill whenever there is
  // something to clear, and asks in place (the pill swaps to ✓/✕) before the
  // wipe — the same explicit confirm the drawer uses, no dialog.
  let pillAsk = false;
  function syncPillClear() {
    const any = !!(annotations.length || basket.length || steps.length || review.trim() || notes.length || shots.length);
    $("ffab-fab-clear").classList.toggle("ffab-hidden", !any || !!pickMode || pillAsk);
  }
  $("ffab-fab-clear").addEventListener("click", (e) => {
    e.stopPropagation(); // the pill's own click toggles the drawer
    pillAsk = true;
    $("ffab-fab").classList.add("ffab-asking");
    syncPillClear();
  });
  $("ffab-fab-ask-no").addEventListener("click", (e) => {
    e.stopPropagation();
    pillAsk = false;
    $("ffab-fab").classList.remove("ffab-asking");
    syncPillClear();
  });
  $("ffab-fab-ask-yes").addEventListener("click", async (e) => {
    e.stopPropagation();
    pillAsk = false;
    $("ffab-fab").classList.remove("ffab-asking");
    await clearEverything();
    syncPillClear();
    flashButton($("ffab-fab-label"), "✓ Cleared", true);
  });
  $("ffab-dr-close").addEventListener("click", () => setDrawerOpen(false));
  // A press anywhere outside the UI (drawer, pill, popover, markers…) puts the
  // drawer away; the pill stays as the way back in. UI presses are let through
  // so their own handlers run first (the pill toggles, a marker opens), and
  // while picking the drawer is hidden anyway so the guard above exits early.
  document.addEventListener("mousedown", (e) => {
    if (!isDrawerOpen() || inUI(e.target)) return;
    setDrawerOpen(false);
  });
  $("ffab-dr-pick").addEventListener("click", () =>
    pickMode === "remark" ? stopPicking() : startPicking("remark")
  );
  $("ffab-dr-multi").addEventListener("click", () =>
    pickMode === "multi" ? stopPicking() : startPicking("multi")
  );
  $("ffab-dr-del").addEventListener("click", () =>
    pickMode === "remove" ? stopPicking() : startPicking("remove")
  );
  $("ffab-dr-step").addEventListener("click", () =>
    pickMode === "step" ? stopPicking() : startPicking("step")
  );
  $("ffab-dr-shot").addEventListener("click", () =>
    pickMode === "region" ? stopPicking() : startPicking("region")
  );
  // On-page indicators, two independent switches: the number badges and the
  // element outlines. Off hides that layer but leaves the drawer untouched —
  // the choices persist across pages and restarts.
  $("ffab-dr-showbadge").addEventListener("change", persistIndicators);
  $("ffab-dr-showbox").addEventListener("change", persistIndicators);
  async function persistIndicators() {
    showBadges = $("ffab-dr-showbadge").checked;
    showOutlays = $("ffab-dr-showbox").checked;
    try {
      await browser.storage.local.set({ [settingsKey]: { showBadges, showOutlays } });
    } catch {
      /* preference lost for the session — the toggles still work */
    }
    render();
  }
  // The review is typed straight into the static box: the words live in `review`
  // as they are typed (so Copy/export is never stale), and persistence is
  // debounced so a sentence is not one storage write per keystroke.
  let reviewSaveTimer = null;
  $("ffab-dr-review-note").addEventListener("input", (e) => {
    review = e.target.value;
    syncClearAll();
    clearTimeout(reviewSaveTimer);
    reviewSaveTimer = setTimeout(save, 300);
  });
  $("ffab-dr-review-note").addEventListener("blur", () => {
    clearTimeout(reviewSaveTimer);
    save();
  });
  // Page notes: Enter (or Add) commits a comment about the page itself.
  const addPageNote = async () => {
    const inp = $("ffab-dr-note-input");
    const text = inp.value.trim();
    if (!text) return;
    notes.push({ text, at: new Date().toISOString(), url: location.href, page: pageKey, title: pageTitle() });
    inp.value = "";
    await save();
    render();
  };
  $("ffab-dr-note-add-btn").addEventListener("click", addPageNote);
  $("ffab-dr-note-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault(); // a single-line input — Enter commits, never newlines
      addPageNote();
    }
  });
  $("ffab-dr-sel-add").addEventListener("click", async () => {
    const sel = $("ffab-dr-sel-input").value.trim();
    if (!sel) return;
    let el = null;
    try {
      el = document.querySelector(sel);
    } catch {
      /* fall through — attach anyway with a placeholder label */
    }
    pendingTarget = el
      ? { selector: sel, ...(await describeElement(el)) }
      : { selector: sel, page: pageKey, docCtx: "(selector from Inspector)", label: "element (not currently rendered)", content: "" };
    pendingTargets = [];
    $("ffab-dr-sel-input").value = "";
    openPopover(innerWidth / 2 - 170, innerHeight / 2 - 150);
  });

  /** True when the drawer (the panel itself, not the pill) is visible. */
  function isDrawerOpen() {
    return !$("ffab-drawer").classList.contains("ffab-hidden");
  }

  /** Open/close the drawer alone — the pill stays put as the way back in. */
  function setDrawerOpen(open) {
    if (open) {
      show($("ffab-drawer"));
      show($("ffab-fab")); // the pill is the drawer's handle, so it is always there
    } else {
      hide($("ffab-drawer"));
      closeAsk(); // closing the drawer must never strand the confirm chip
      closeFmt(); // …or the format chooser
      closeLoadBox();
      stopPicking(); // closing the drawer should never strand the picker armed
    }
  }

  function onRuntimeMessage(msg) {
    // Toolbar button: bring out the pill by itself, or put everything away.
    if (msg.type === "ffab:toggle") {
      if (isPillVisible()) {
        setDrawerOpen(false);
        hide($("ffab-fab"));
      } else {
        setDrawerOpen(false);
        show($("ffab-fab"));
      }
    }
    // A pick made inside a subframe, forwarded by the background. The
    // descriptor's coordinates are frame-local, so the popover goes where the
    // cursor last was in THIS document — over the iframe element.
    if (msg.type === "ffab:relay-pick" && pickMode) {
      if (pickMode === "remove") {
        addBasketEntry(msg.target);
      } else if (pickMode === "step") {
        addStepEntry(msg.target);
      } else if (pickMode === "multi") {
        addMultiEntry(msg.target);
      } else {
        pendingTarget = msg.target;
        stopPicking();
        openPopover(lastPointer.x, lastPointer.y);
      }
    }
  }
  browser.runtime.onMessage.addListener(onRuntimeMessage);
  console.error(`ffab: armed v${browser.runtime.getManifest().version} on ${location.href}`);

  /** True when the pill is on the page. */
  function isPillVisible() {
    return !$("ffab-fab").classList.contains("ffab-hidden");
  }

  /* ---------------- brief export ---------------- */

  function feedbackText() {
    const open = annotations.filter((a) => a.status === "open");
    const L = [
      `# UI feedback — ${document.title || location.host}`,
      `Site: ${siteKey} · Page: ${pageKey}`,
      `Exported: ${new Date().toLocaleString()} · ${open.length} open remark(s), ${annotations.length} total` +
        (steps.length ? ` · ${steps.length} step(s) to reproduce` : "") +
        (basket.length ? ` · ${basket.length} element(s) to remove` : "") +
        (notes.length ? ` · ${notes.length} page note(s)` : "") +
        (shots.length ? ` · ${shots.length} screenshot(s)` : ""),
      "",
    ];
    // The run that got the reviewer here comes first, so the agent reads the
    // journey before the individual requests.
    if (steps.length) {
      L.push(`## Steps to reproduce`, "");
      steps.forEach((s, i) =>
        L.push(
          `${i + 1}. ${s.label} — \`${s.selector}\`${s.component ? ` — ⚛ \`${s.component}\`${s.source ? ` (${s.source})` : ""}` : ""}${s.html ? ` — \`${s.html}\`` : ""}`
        ));
      L.push("");
      if (review.trim()) L.push("Review:", review.trim(), "");
    }
    if (notes.length) {
      // Page-level comments, no element attached — each is prefixed with the
      // H1 (or title) and path of the page it was written on, so notes from
      // different screens of the site stay attributable. Continuation lines
      // are indented so multi-line notes stay one list item.
      L.push(`## Page notes`, "");
      notes.forEach((n) => {
        const text = String(n.text).replace(/\n/g, "\n  ");
        const w = noteWhere(n);
        L.push(
          w
            ? `- **${w.name}**${w.path && w.name !== w.path ? ` (${w.path})` : ""}: ${text}`
            : `- ${text}`
        );
      });
      L.push("");
    }
    if (!annotations.length) L.push("(no remarks)");
    annotations.forEach((a) => {
      L.push(`## ${a.num}. [${a.status.toUpperCase()}] ${a.label}`);
      L.push(`- Where: ${a.docCtx}`);
      L.push(`- Selector: \`${a.selector}\``);
      // The element fingerprint and its place in the page — together they
      // disambiguate siblings that share a class, which the bare selector
      // and label cannot.
      if (a.html) L.push(`- Element: \`${a.html}\``);
      if (a.path) L.push(`- Path: \`${a.path}\``);
      if (a.component) L.push(`- Component: \`${a.component}\`${a.source ? ` — ${a.source}` : ""}`);
      else if (a.source) L.push(`- Source: \`${a.source}\``);
      if (a.content) L.push(`- Currently shows: "${a.content}"`);
      L.push("", "Requested change:", a.note, "");
    });
    if (basket.length) {
      L.push(`## Remove these elements`, "");
      basket.forEach((b) => {
        L.push(`- \`${b.selector}\`${b.label ? ` — ${b.label}` : ""}${b.html ? ` — \`${b.html}\`` : ""}`);
      });
      L.push("");
    }
    if (shots.length) {
      // The brief references each shot by relative file name using real
      // markdown image syntax — keep the PNGs next to the .md (Save → md
      // lands them in the same folder automatically) and any viewer renders
      // the images inline. No base64: the files stay attachable and the
      // brief stays small enough to paste into a chat.
      L.push(`## Screenshots`, "");
      L.push(
        `The \`![](…)\` references below resolve when the PNG files sit in the same folder as this brief — Save → 📝 md downloads both together. The annotated image also lands on the clipboard whenever a shot is saved.`,
        ""
      );
      shots.forEach((s, i) => {
        const name = shotFileName(i);
        L.push(
          `${i + 1}. ${s.note || "(no note)"} — ${Math.round(s.rect.width)}×${Math.round(s.rect.height)} · ${s.url}`
        );
        L.push(`   ![${(s.note || `screenshot ${i + 1}`).replace(/[[\]]/g, "")}](${name})`);
      });
      L.push("");
    }
    L.push(
      "---",
      "_Generated by the Feedback for LLM Firefox extension. Act on OPEN remarks; RESOLVED ones are done._"
    );
    return L.join("\n");
  }

  function copyFeedback() {
    const t = feedbackText();
    // No dialog: the button that was clicked reports the result itself, so the
    // page never gets a modal to dismiss and the reviewer keeps clicking.
    const report = (ok) =>
      flashButton(
        $("ffab-dr-copy"),
        ok ? (shots.length ? "✓ Copied + image" : "✓ Copied") : "⚠ Copy failed",
        ok
      );
    const copyText = () =>
      navigator.clipboard?.writeText
        ? navigator.clipboard.writeText(t).then(() => report(true), () => report(legacyCopy(t)))
        : report(legacyCopy(t));
    const first = shots[0];
    if (first && navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
      // One clipboard item carrying the brief AND the first screenshot, so a
      // single paste can deliver text + image together: text/plain for plain
      // editors, text/html with the image inline for rich ones, image/png for
      // chats that prefer the picture. Types a browser refuses fail the whole
      // write — degrade html+text, then text only.
      const html =
        `<meta charset="utf-8"><div style="font:13px/1.5 monospace;white-space:pre-wrap">` +
        escapeHtml(t).replace(/\n/g, "<br>") +
        `</div><p><img src="${shotUrl(first)}"></p>`;
      shotBlob(first, (png) => {
        if (!png) return copyText();
        const tryWrite = (types) => navigator.clipboard.write([new ClipboardItem(types)]);
        tryWrite({
          "text/plain": new Blob([t], { type: "text/plain" }),
          "text/html": new Blob([html], { type: "text/html" }),
          "image/png": png,
        })
          .then(() => report(true), () =>
            tryWrite({
              "text/plain": new Blob([t], { type: "text/plain" }),
              "text/html": new Blob([html], { type: "text/html" }),
            }).then(() => report(true), () => copyText())
          );
      });
    } else {
      copyText();
    }
    // The brief only REFERENCES screenshot files — put them in Downloads in
    // the same motion, so pasting the brief into a chat is always followed by
    // attachable files instead of a forgotten second step.
    if (shots.length) downloadShotFiles(null);
  }

  /** Say what just happened on the button that caused it, then put its label back. */
  function flashButton(btn, label, ok) {
    if (!btn.dataset.label) btn.dataset.label = btn.textContent;
    btn.textContent = label;
    btn.classList.add(ok ? "ffab-flash-ok" : "ffab-flash-bad");
    clearTimeout(btn.__ffabFlash);
    btn.__ffabFlash = setTimeout(() => {
      btn.textContent = btn.dataset.label;
      btn.classList.remove("ffab-flash-ok", "ffab-flash-bad");
    }, 1600);
  }

  function legacyCopy(text) {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }

  function downloadFeedback() {
    const blob = new Blob([feedbackText()], { type: "text/markdown" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `feedback-${location.hostname}-${new Date().toISOString().slice(0, 10)}.md`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  /* Screenshot file names are shared between the brief's references and the
     png save option, so the names a reviewer attaches match what the agent
     reads — no date, so a brief copied today matches files saved tomorrow. */
  function shotFileName(i) {
    return `feedback-${location.hostname || "page"}-shot-${i + 1}.png`;
  }

  /* Put an image on the system clipboard — a Ctrl+V in the chat then pastes
   the actual picture (what agents can see), not a file name.
   Path 1: the async ClipboardItem API (Chrome, recent Firefox). Path 2, the
   fallback that still works where image ClipboardItems are refused: select an
   off-screen <img> and execCommand("copy") — the same mechanism as the
   browser's native "Copy Image". Returns whether anything was written. */
  async function writeImageToClipboard(blob) {
    try {
      if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        return true;
      }
    } catch {
      /* fall through to the selection trick */
    }
    try {
      const url = await new Promise((res, rej) => {
        const r = new FileReader();
        r.onload = () => res(r.result);
        r.onerror = rej;
        r.readAsDataURL(blob);
      });
      const img = document.createElement("img");
      img.src = url;
      img.style.cssText = "position:fixed;left:-10000px;top:0;";
      document.body.appendChild(img);
      const sel = getSelection();
      const prev = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
      const range = document.createRange();
      range.selectNode(img);
      sel.removeAllRanges();
      sel.addRange(range);
      const ok = document.execCommand("copy");
      sel.removeAllRanges();
      if (prev) sel.addRange(prev);
      img.remove();
      return ok;
    } catch {
      return false;
    }
  }

  /* The annotated composite of a shot as a PNG blob (pristine capture +
     marks), for the clipboard and the png files. */
  function shotBlob(s, done) {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0);
      for (const m of s.marks || []) edDrawMark(ctx, m, 1, 1, img);
      c.toBlob((b) => done(b), "image/png");
    };
    img.src = s.image;
  }

  /* Every shot as a real PNG file (annotated composite), ready to attach to
     a chat — the one way an agent can actually SEE the screenshot.
     `reportBtn` (optional) flashes the outcome on a drawer button. */
  function downloadShotFiles(reportBtn) {
    shots.forEach((s, i) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement("canvas");
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        const ctx = c.getContext("2d");
        ctx.drawImage(img, 0, 0);
        for (const m of s.marks || []) edDrawMark(ctx, m, 1, 1, img);
        c.toBlob((blob) => {
          if (!blob) return;
          const a = document.createElement("a");
          a.href = URL.createObjectURL(blob);
          a.download = shotFileName(i);
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(a.href), 5000);
        }, "image/png");
      };
      img.src = s.image;
    });
    if (reportBtn) flashButton(reportBtn, `✓ Saved ${shots.length} image${shots.length === 1 ? "" : "s"}`, true);
  }

  $("ffab-dr-copy").addEventListener("click", copyFeedback);
  // Destructive actions (Clear all) ask in place
  // with an explicit ✓/✕ pair instead of confirm() — Firefox stops showing
  // dialogs for a page that has already shown a few, and a suppressed confirm()
  // returns false with nothing on screen to explain it.
  let askInvoker = null; // button the chip is standing in for
  let askYes = null; // what ✓ runs

  function askConfirm(invokerId, yes) {
    closeAsk();
    askInvoker = invokerId;
    askYes = yes;
    $(invokerId).classList.add("ffab-hidden");
    $("ffab-dr-ask").classList.remove("ffab-hidden");
  }

  function closeAsk() {
    $("ffab-dr-ask").classList.add("ffab-hidden");
    if (askInvoker) $(askInvoker).classList.remove("ffab-hidden");
    askInvoker = null;
    askYes = null;
  }

  $("ffab-dr-ask-yes").addEventListener("click", () => {
    const yes = askYes;
    closeAsk();
    if (yes) yes();
  });
  $("ffab-dr-ask-no").addEventListener("click", closeAsk);

  async function clearEverything() {
    annotations = [];
    basket = [];
    steps = [];
    shots = [];
    review = "";
    notes = [];
    seq = 1;
    $("ffab-dr-review-note").value = "";
    await save();
    render();
  }

  $("ffab-dr-clear").addEventListener("click", () => {
    const empty = !annotations.length && !basket.length && !steps.length && !review.trim() && !notes.length && !shots.length;
    if (empty) return;
    askConfirm("ffab-dr-clear", clearEverything);
  });

  /* ---------------- feedback export / load ---------------- */

  // One Save button, two formats: the button swaps in place for a md/json
  // pair (same slot, so the row never re-wraps). Markdown is the brief for
  // reading; JSON is the full record, loadable again later.
  function openFmt() {
    $("ffab-dr-save").classList.add("ffab-hidden");
    $("ffab-dr-fmt").classList.remove("ffab-hidden");
  }

  function closeFmt() {
    $("ffab-dr-fmt").classList.add("ffab-hidden");
    $("ffab-dr-save").classList.remove("ffab-hidden");
  }

  $("ffab-dr-save").addEventListener("click", () => {
    if (!$("ffab-dr-fmt").classList.contains("ffab-hidden")) return closeFmt(); // toggle back
    closeAsk();
    openFmt();
  });

  $("ffab-dr-fmt-md").addEventListener("click", () => {
    closeFmt();
    downloadFeedback();
    // The brief embeds its shots by relative file name — land the PNGs in the
    // same motion so the saved folder renders the images inline.
    if (shots.length) downloadShotFiles(null);
  });

  $("ffab-dr-fmt-json").addEventListener("click", () => {
    closeFmt();
    const rec = {
      app: "feedback-for-llm",
      format: 1,
      exported: new Date().toISOString(),
      pageKey,
      site: siteKey,
      annotations,
      seq,
      basket,
      steps,
      review,
      notes,
      shots,
    };
    const blob = new Blob([JSON.stringify(rec, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `feedback-${location.hostname || "page"}-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  });

  $("ffab-dr-fmt-png").addEventListener("click", () => {
    closeFmt();
    if (shots.length) downloadShotFiles($("ffab-dr-save"));
  });

  $("ffab-dr-load").addEventListener("click", () => {
    const box = $("ffab-dr-loadbox");
    const open = box.classList.contains("ffab-hidden");
    if (!open) return closeLoadBox();
    closeAsk();
    box.classList.remove("ffab-hidden");
    const empty = !annotations.length && !basket.length && !steps.length && !review.trim() && !shots.length;
    $("ffab-dr-loadnote").textContent = empty
      ? "Paste the feedback JSON below."
      : "Loading replaces the current feedback on this page.";
    setTimeout(() => $("ffab-dr-loadtext").focus(), 50);
  });

  $("ffab-dr-load-cancel").addEventListener("click", closeLoadBox);

  $("ffab-dr-load-go").addEventListener("click", async () => {
    try {
      await applyLoadedRecord(JSON.parse($("ffab-dr-loadtext").value));
      closeLoadBox();
      flashButton($("ffab-dr-load"), "✓ Loaded", true);
    } catch {
      flashButton($("ffab-dr-load-go"), "⚠ Not a feedback JSON", false);
    }
  });

  function closeLoadBox() {
    $("ffab-dr-loadbox").classList.add("ffab-hidden");
    $("ffab-dr-loadtext").value = "";
  }

  // Shared by every load path: validate and adopt a record. Sets dirty and
  // loaded so the async storage load() can never lay the old record back over
  // this, and so save() actually writes. Entries without a `page` (records
  // exported before the site scope) are stamped from their recorded context,
  // falling back to this page — a pasted review is reviewed where it lands.
  async function applyLoadedRecord(rec) {
    if (!rec || !Array.isArray(rec.annotations)) throw new Error("not a feedback record");
    annotations = rec.annotations;
    basket = Array.isArray(rec.basket) ? rec.basket : [];
    steps = Array.isArray(rec.steps) ? rec.steps : [];
    shots = Array.isArray(rec.shots) ? rec.shots : [];
    notes = Array.isArray(rec.notes) ? rec.notes : [];
    shots.forEach(primeShot);
    review = typeof rec.review === "string" ? rec.review : "";
    for (const e of [...annotations, ...basket, ...steps])
      if (!e.page) e.page = pageFromDocCtx(e.docCtx) || pageKey;
    for (const s of shots) if (!s.page) s.page = pageOfUrl(s.url);
    seq =
      typeof rec.seq === "number"
        ? rec.seq
        : annotations.reduce((m, a) => Math.max(m, a.num || 0), 0) + 1;
    dirty = true; // the async load() must not lay storage back over this
    loaded = true;
    $("ffab-dr-review-note").value = review;
    await save();
    render();
  }

  /* ---------------- helpers ---------------- */

  function escapeHtml(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  // Reinstate the surface the previous instance had open, so an update landing in
  // an open tab swaps the buttons underneath the user instead of closing the panel.
  if (reopenDrawer) setDrawerOpen(true);
  else if (reopenPill) show($("ffab-fab"));

  /* Retire this instance when the script is injected again into this page
   * (extension update, or the background's on-demand injection): drop every
   * listener we registered plus our UI, so exactly one live ffab:toggle
   * listener exists per page and stale nodes never shadow new ones. */

  function teardown() {
    try {
      browser.runtime.onMessage.removeListener(onRuntimeMessage);
    } catch {
      // the extension context is already gone — nothing to remove
    }
    document.removeEventListener("mousemove", onPickHover, true);
    document.removeEventListener("mousedown", onPickMousedown, true);
    document.removeEventListener("click", onPickClick, true);
    document.removeEventListener("mousedown", onRegionDown, true);
    document.removeEventListener("mousemove", onRegionMove, true);
    document.removeEventListener("mouseup", onRegionUp, true);
    document.removeEventListener("keydown", onKeydown);
    document.removeEventListener("scroll", queueMarkers, { capture: true });
    removeEventListener("resize", queueMarkers);
    document
      .querySelectorAll(UI.map((id) => `#${id}`).join(", "))
      .forEach((el) => el.remove());
    document.body?.classList.remove("ffab-annotating", "ffab-removing", "ffab-stepping");
    if (window.__ffabTeardown === teardown) delete window.__ffabTeardown;
  }
  window.__ffabTeardown = teardown;

  load();
})();
