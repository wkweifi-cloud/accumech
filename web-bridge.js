/* Accumech Tasks — phone/web runtime.
   Provides the same window.desktop bridge the Windows app has, backed by IndexedDB on the phone and
   the same Google Drive appDataFolder file (accumech-store.json) the computer syncs to.
   Merge rule (same as the computer): per document, the newest timestamp wins; deletions are tombstones. */
(function () {
  const CFG_KEY = "acc-web-cfg", SYNC_NAME = "accumech-store.json";
  const DRV = "https://www.googleapis.com/drive/v3/files", UPL = "https://www.googleapis.com/upload/drive/v3/files", GM = "https://gmail.googleapis.com/gmail/v1/users/me";
  const SCOPES = "https://www.googleapis.com/auth/drive.appdata https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/userinfo.email";
  const MODELS = { quick: ["claude-haiku-5-5", "claude-haiku-4-5"], default: ["claude-sonnet-5-5", "claude-sonnet-4-5"], complex: ["claude-opus-5-5", "claude-opus-4-5", "claude-sonnet-5-5"] };
  const VERSION = (window.ACC_WEB && window.ACC_WEB.version) || "web";
  const fail = (code, message) => ({ code, message });
  const cfg = (() => { try { return JSON.parse(localStorage.getItem(CFG_KEY) || "{}"); } catch { return {}; } })();
  const saveCfg = () => { try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch {} };
  const clientId = () => cfg.clientId || (window.ACC_WEB && window.ACC_WEB.clientId) || "";

  /* ---------- IndexedDB ---------- */
  const idb = new Promise((res, rej) => { const r = indexedDB.open("accumech", 1); r.onupgradeneeded = () => { r.result.createObjectStore("kv"); }; r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const kvGet = async (k) => { const d = await idb; return new Promise((res) => { const q = d.transaction("kv").objectStore("kv").get(k); q.onsuccess = () => res(q.result); q.onerror = () => res(undefined); }); };
  const kvSet = async (k, v) => { const d = await idb; return new Promise((res) => { const t = d.transaction("kv", "readwrite"); t.objectStore("kv").put(v, k); t.oncomplete = () => res(true); t.onerror = () => res(false); }); };
  let store = { docs: {} };
  const loaded = kvGet("store").then((s) => { if (s && s.docs) store = s; });
  let persistT = null; const persist = () => { clearTimeout(persistT); persistT = setTimeout(() => kvSet("store", store), 150); };
  const liveMap = () => { const m = {}; for (const [k, v] of Object.entries(store.docs)) if (!v.del) m[k] = v.d; return m; };

  /* ---------- status ---------- */
  const status = { online: navigator.onLine, syncing: false, lastSync: cfg.lastSync || null, syncError: null };
  const statusL = [], replaceL = [];
  const tokenOk = () => !!cfg.token && cfg.tokenExp > Date.now() + 60000;
  const pub = () => ({ ...status, platform: "web", version: VERSION, oauth: !!cfg.email && !!clientId(), tokenOk: tokenOk(), googleEmail: cfg.email || null,
    connected: tokenOk(), mailReady: false, syncReady: !!cfg.email, syncFolder: "", gtEnabled: false, gtAllLists: false, googleClientId: clientId(), hasSecret: false,
    hasClaudeKey: !!cfg.anthropicKey, claudeModel: cfg.claudeModel || "", autostart: false, outbox: 0 });
  const push = () => statusL.forEach((f) => { try { f(pub()); } catch {} });
  addEventListener("online", () => { status.online = true; push(); syncSoon(1000); });
  addEventListener("offline", () => { status.online = false; push(); });

  /* ---------- Google sign-in (OAuth implicit flow, redirect — works in Safari and home-screen apps) ---------- */
  function readRedirect() {
    if (location.hash && /[#&]error=/.test(location.hash)) { history.replaceState(null, "", location.pathname + location.search); status.syncError = "needs_reauth"; return; }
    if (!location.hash || !/access_token=/.test(location.hash)) return;
    const p = new URLSearchParams(location.hash.slice(1));
    const st = p.get("state"); if (st && st !== sessionStorage.getItem("acc-oauth-state") && st !== cfg.oauthState) return;
    cfg.token = p.get("access_token"); cfg.tokenExp = Date.now() + (+p.get("expires_in") || 3600) * 1000; cfg.authFails = 0; saveCfg();
    history.replaceState(null, "", location.pathname + location.search);
  }
  readRedirect();
  function signIn(silent) {
    if (!clientId()) throw fail("tool_error", "أدخل Google Client ID أولاً من الإعدادات");
    const state = Math.random().toString(36).slice(2); cfg.oauthState = state; saveCfg(); try { sessionStorage.setItem("acc-oauth-state", state); } catch {}
    const q = new URLSearchParams({ client_id: clientId(), redirect_uri: location.origin + location.pathname, response_type: "token", scope: SCOPES, include_granted_scopes: "true", state });
    if (silent && cfg.email) { q.set("prompt", "none"); q.set("login_hint", cfg.email); } else if (cfg.email) q.set("login_hint", cfg.email);
    location.assign("https://accounts.google.com/o/oauth2/v2/auth?" + q);
  }
  async function gapi(method, url, body, opt = {}) {
    if (!tokenOk()) throw fail("needs_reauth", "token");
    const r = await fetch(url, { method, headers: { authorization: "Bearer " + cfg.token, ...(body && !opt.raw ? { "content-type": "application/json" } : {}), ...(opt.headers || {}) }, body: body == null ? undefined : opt.raw ? body : JSON.stringify(body) });
    if (r.status === 401) { cfg.token = null; saveCfg(); throw fail("needs_reauth", "expired"); }
    if (!r.ok) { let m = r.status + ""; try { const j = await r.json(); m = j.error?.message || m; } catch {} throw fail("upstream_error", m); }
    if (opt.blob) return r.blob();
    const t = await r.text(); try { return JSON.parse(t); } catch { return t; }
  }
  async function whoAmI() { if (cfg.email) return; try { const u = await gapi("GET", "https://www.googleapis.com/oauth2/v3/userinfo"); cfg.email = u.email; saveCfg(); } catch {} }

  /* ---------- Drive sync ---------- */
  const driveFind = async (q) => (await gapi("GET", DRV + "?" + new URLSearchParams({ spaces: "appDataFolder", q, fields: "files(id,name,modifiedTime,size)", pageSize: "1000" }))).files || [];
  async function driveCreate(name, blob, mime) {
    const fd = new FormData();
    fd.append("metadata", new Blob([JSON.stringify({ name, parents: ["appDataFolder"] })], { type: "application/json" }));
    fd.append("file", blob instanceof Blob ? blob : new Blob([blob], { type: mime }));
    return gapi("POST", UPL + "?uploadType=multipart", fd, { raw: true });
  }
  const driveUpdate = (id, blob, mime) => gapi("PATCH", `${UPL}/${id}?uploadType=media`, blob, { raw: true, headers: { "content-type": mime } });
  function merge(remote) {
    let localChanged = false, remoteNeeds = false; const rd = (remote && remote.docs) || {};
    for (const [k, v] of Object.entries(rd)) { const l = store.docs[k]; if (!l || v.ts > l.ts) { store.docs[k] = v; localChanged = true; } }
    for (const [k, v] of Object.entries(store.docs)) { const r = rd[k]; if (!r || v.ts > r.ts) remoteNeeds = true; }
    const cutoff = Date.now() - 60 * 864e5; for (const [k, v] of Object.entries(store.docs)) if (v.del && v.ts < cutoff) delete store.docs[k];
    if (localChanged) { persist(); const m = liveMap(); replaceL.forEach((f) => { try { f(m); } catch {} }); }
    return remoteNeeds;
  }
  let syncing = false, again = false, syncT = null;
  const syncSoon = (ms = 4000) => { clearTimeout(syncT); syncT = setTimeout(syncNow, ms); };
  async function syncNow() {
    await loaded;
    if (!cfg.email && !tokenOk()) return pub();
    if (!navigator.onLine) { status.online = false; push(); return pub(); }
    if (!tokenOk()) { status.syncError = "needs_reauth"; push(); return pub(); }
    if (syncing) { again = true; return pub(); }
    syncing = true; status.syncing = true; push();
    try {
      await whoAmI();
      const files = await driveFind(`name='${SYNC_NAME}'`);
      let remote = { docs: {} };
      if (files[0]) { const j = await gapi("GET", `${DRV}/${files[0].id}?alt=media`); remote = typeof j === "string" ? JSON.parse(j) : j; }
      if (merge(remote) || !files[0]) {
        const blob = new Blob([JSON.stringify({ docs: store.docs, by: "iphone", at: Date.now() })], { type: "application/json" });
        files[0] ? await driveUpdate(files[0].id, blob, "application/json") : await driveCreate(SYNC_NAME, blob, "application/json");
      }
      await flushAssets();
      status.lastSync = cfg.lastSync = Date.now(); status.syncError = null; status.online = true; saveCfg();
    } catch (e) { status.syncError = e.code === "needs_reauth" ? "needs_reauth" : (e.message || String(e)).slice(0, 200); }
    finally { syncing = false; status.syncing = false; push(); if (again) { again = false; syncSoon(1500); } }
    return pub();
  }

  /* ---------- photos: stored in Drive as asset-<file>, shown from a local cache ---------- */
  const assetUrls = new Map();
  async function assetBlob(file) {
    let b = await kvGet("asset:" + file); if (b) return b;
    if (!tokenOk()) return null;
    const f = (await driveFind(`name='asset-${file}'`))[0]; if (!f) return null;
    b = await gapi("GET", `${DRV}/${f.id}?alt=media`, null, { blob: true }); await kvSet("asset:" + file, b); return b;
  }
  async function showAsset(el, attr) {
    const u = el.getAttribute(attr); const file = u.replace(/^asset:\/\/f\//, ""); el.setAttribute("data-asset", file);
    if (assetUrls.has(file)) { el.setAttribute(attr, assetUrls.get(file)); return; }
    el.setAttribute(attr, "data:image/gif;base64,R0lGODlhAQABAAAAACw=");
    try { const b = await assetBlob(file); if (b) { const url = URL.createObjectURL(b); assetUrls.set(file, url); el.setAttribute(attr, url); } } catch {}
  }
  const fixAssets = (root) => { (root.querySelectorAll ? root.querySelectorAll('img[src^="asset://"],a[href^="asset://"]') : []).forEach((el) => showAsset(el, el.tagName === "A" ? "href" : "src")); };
  new MutationObserver((ms) => { for (const m of ms) m.addedNodes.forEach((n) => { if (n.nodeType === 1) { if (/^asset:/.test(n.getAttribute?.("src") || "")) showAsset(n, "src"); fixAssets(n); } }); })
    .observe(document.documentElement, { childList: true, subtree: true });
  async function flushAssets() {
    const q = (await kvGet("asset-queue")) || []; const left = [];
    for (const file of q) { const b = await kvGet("asset:" + file); if (!b) continue; try { if (!(await driveFind(`name='asset-${file}'`))[0]) await driveCreate("asset-" + file, b, b.type || "image/jpeg"); } catch { left.push(file); } }
    await kvSet("asset-queue", left);
  }

  /* ---------- Gmail (send only — scanning info@ runs on the computer) ---------- */
  const b64 = (s) => { const bytes = new TextEncoder().encode(s); let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(bin); };
  const encWord = (s) => /^[\x00-\x7F]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`;
  async function gmail(tool, input) {
    if (tool !== "send_message") throw fail("tool_error", "فحص البريد وتصنيفه يعمل على الكمبيوتر، والنتائج تظهر هنا بعد المزامنة");
    if (!tokenOk()) throw fail("needs_reauth", "سجّل الدخول بـ Google من الإعدادات");
    const B = "alt_" + Math.random().toString(36).slice(2);
    const mime = [`To: ${(input.to || []).join(", ")}`, ...(input.cc?.length ? [`Cc: ${input.cc.join(", ")}`] : []), `Subject: ${encWord(input.subject || "")}`, "MIME-Version: 1.0",
      `Content-Type: multipart/alternative; boundary="${B}"`, "", `--${B}`, "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64(input.body || ""),
      `--${B}`, "Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64(input.htmlBody || `<pre>${(input.body || "").replace(/</g, "&lt;")}</pre>`), `--${B}--`].join("\r\n");
    const raw = b64(mime).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const r = await gapi("POST", `${GM}/messages/send`, { raw, ...(input.replyThreadId ? { threadId: input.replyThreadId } : {}) });
    return { id: r.id, threadId: r.threadId, viewUrl: `https://mail.google.com/mail/u/0/#all/${r.threadId}` };
  }

  /* ---------- Claude API (optional key kept on this phone) ---------- */
  async function claude({ input, modelTier = "default", maxTokens = 4000 }) {
    if (!cfg.anthropicKey) throw fail("not_granted", "no_key");
    if (!navigator.onLine) throw fail("upstream_error", "offline");
    const messages = typeof input === "string" ? [{ role: "user", content: input }] : input;
    let last; for (const model of cfg.claudeModel ? [cfg.claudeModel] : MODELS[modelTier] || MODELS.default) {
      const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": cfg.anthropicKey, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" }, body: JSON.stringify({ model, max_tokens: maxTokens, messages }) });
      const j = await r.json().catch(() => ({}));
      if (r.ok) return { text: (j.content || []).map((c) => c.text || "").join(""), truncated: j.stop_reason === "max_tokens", model };
      last = j.error?.message || r.status; if (r.status === 401) throw fail("not_granted", "bad_key"); if (r.status !== 404 && r.status !== 400) break;
    }
    throw fail("upstream_error", String(last));
  }

  window.desktop = {
    platform: "web",
    async dbLoad() { await loaded; return liveMap(); },
    async dbWrite(path, data) { await loaded; const prev = store.docs[path]?.d; if (data && prev?.gtask && !data.gtask) data.gtask = prev.gtask;
      store.docs[path] = data === null ? { d: null, ts: Date.now(), del: true } : { d: data, ts: Date.now() }; persist(); syncSoon(); return true; },
    async status() { status.online = navigator.onLine; return pub(); },
    async setConfig(o) { if ("anthropicKey" in o) cfg.anthropicKey = o.anthropicKey || null; if ("claudeModel" in o) cfg.claudeModel = o.claudeModel || ""; if ("googleClientId" in o) cfg.clientId = (o.googleClientId || "").trim(); saveCfg(); push(); return pub(); },
    async googleConnect() { signIn(false); return pub(); },
    async googleDisconnect() { cfg.token = null; cfg.email = null; saveCfg(); push(); return pub(); },
    async mailSet() { throw fail("tool_error", "على الجوال يُستخدم تسجيل الدخول بـ Google"); },
    async mailClear() { return pub(); },
    async syncFolder() { throw fail("tool_error", "غير متاح على الجوال"); },
    async xlsxExport() { throw fail("tool_error", "تصدير Excel متاح على الكمبيوتر"); },
    async xlsxRead() { throw fail("tool_error", "استيراد Excel متاح على الكمبيوتر"); },
    gmail, claude, syncNow,
    async assetPut(bytes, type) { const ext = type === "image/png" ? ".png" : ".jpg", file = (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2)) + ext;
      const blob = new Blob([bytes], { type: type || "image/jpeg" }); await kvSet("asset:" + file, blob); assetUrls.set(file, URL.createObjectURL(blob));
      const q = (await kvGet("asset-queue")) || []; q.push(file); await kvSet("asset-queue", q); syncSoon(1500);
      return { id: file, file, url: "asset://f/" + file, sizeBytes: bytes.byteLength, contentType: type || "image/jpeg" }; },
    async assetDel() { return true; },
    async saveFile(filename, bytes) { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([bytes])); a.download = filename; document.body.appendChild(a); a.click(); a.remove(); return filename; },
    async localGet(k) { try { return JSON.parse(localStorage.getItem("acc-l-" + k)); } catch { return null; } },
    async localSet(k, v) { try { localStorage.setItem("acc-l-" + k, JSON.stringify(v)); } catch {} return true; },
    async openExternal(u) { window.open(u, "_blank"); return true; },
    onStatus(fn) { statusL.push(fn); },
    onReplace(fn) { replaceL.push(fn); },
    signIn,
  };

  // keep in step: sync on open, every 2 minutes while open, and when the app comes back to the front
  loaded.then(() => {
    if (!tokenOk() && cfg.email && navigator.onLine && Date.now() - (cfg.lastSilent || 0) > 5 * 60000) { cfg.lastSilent = Date.now(); saveCfg(); signIn(true); return; }
    syncSoon(800);
  });
  setInterval(() => { if (document.visibilityState === "visible") syncNow(); }, 120000);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") { if (!tokenOk() && cfg.email && navigator.onLine && Date.now() - (cfg.lastSilent || 0) > 5 * 60000) { cfg.lastSilent = Date.now(); saveCfg(); signIn(true); } else syncSoon(500); } });
  if ("serviceWorker" in navigator) addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
})();
