// Desktop runtime: provides the same claude.use(...) capabilities the page uses on claude.ai,
// backed by the local store, Gmail/Drive via Google, and the Claude API.
(function () {
  const D = window.desktop;
  if (!D) return;
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const parentOf = (p) => p.split("/").slice(0, -1).join("/");
  let store = new Map();
  const listeners = new Set();
  const meta = { fromCache: false, hasPendingWrites: false };
  const docSnap = (path) => { const v = store.get(path); return { id: path.split("/").pop(), exists: v !== undefined, data: () => (v === undefined ? undefined : v), metadata: meta }; };
  const collSnap = (c) => { const docs = [...store.keys()].filter((k) => parentOf(k) === c).sort().map(docSnap); return { docs, size: docs.length, empty: !docs.length, docChanges: () => [], metadata: meta }; };
  const emit = (l) => { try { l.next(l.kind === "coll" ? collSnap(l.path) : docSnap(l.path)); } catch (e) { console.error(e); } };
  const notify = (path) => listeners.forEach((l) => { if ((l.kind === "coll" && parentOf(path) === l.path) || (l.kind === "doc" && l.path === path)) emit(l); });
  const ready = D.dbLoad().then((m) => { store = new Map(Object.entries(m)); });
  // writes not yet confirmed by the main process win over a full replace that was computed before them
  const pending = new Map();
  const write = async (path, data) => { const tok = {}; pending.set(path, { tok, data }); try { await D.dbWrite(path, data); } finally { setTimeout(() => { if (pending.get(path)?.tok === tok) pending.delete(path); }, 200); } };
  D.onReplace((m) => { store = new Map(Object.entries(m)); for (const [p, w] of pending) { if (w.data === null) store.delete(p); else store.set(p, clone(w.data)); } listeners.forEach(emit); });

  function docRef(path) {
    return {
      id: path.split("/").pop(), path,
      async get() { await ready; return docSnap(path); },
      async set(data) { store.set(path, clone(data)); notify(path); await write(path, clone(data)); },
      async update(data) { const cur = store.get(path); if (!cur) throw { code: "invalid_argument", message: "missing" }; const n = { ...cur, ...clone(data) }; store.set(path, n); notify(path); await write(path, n); },
      async delete() { store.delete(path); notify(path); await write(path, null); },
      onSnapshot(next, error) { const l = { kind: "doc", path, next, error }; listeners.add(l); ready.then(() => setTimeout(() => emit(l), 0)); return () => listeners.delete(l); },
      collection(sub) { return collRef(path + "/" + sub); },
    };
  }
  function collRef(path) {
    const self = {
      path,
      doc(id) { return docRef(path + "/" + (id || Date.now().toString(36) + Math.random().toString(36).slice(2, 8))); },
      async add(data) { const r = self.doc(); await r.set(data); return r; },
      async get() { await ready; return collSnap(path); },
      onSnapshot(next, error) { const l = { kind: "coll", path, next, error }; listeners.add(l); ready.then(() => setTimeout(() => emit(l), 0)); return () => listeners.delete(l); },
      where() { return self; }, orderBy() { return self; }, limit() { return self; },
    };
    return self;
  }
  const db = { doc: docRef, collection: collRef };

  const mcp = {
    async callTool(server, tool, input) {
      if (server !== "Gmail") throw { code: "server_not_connected", message: server };
      const payload = await D.gmail(tool, input);
      return { content: [], payload };
    },
  };

  function parseJSON(text) {
    try { return JSON.parse(text); } catch {}
    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/); if (fence) { try { return JSON.parse(fence[1]); } catch {} }
    const a = Math.min(...["{", "["].map((c) => { const i = text.indexOf(c); return i < 0 ? Infinity : i; }));
    const b = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
    if (a < Infinity && b > a) { try { return JSON.parse(text.slice(a, b + 1)); } catch {} }
    throw { code: "invalid_json", message: "no json", text };
  }
  async function sample(input, opts = {}) {
    const r = await D.claude({ input, modelTier: opts.modelTier || "default" });
    if (!r.text.trim()) throw { code: "empty_completion", message: "empty" };
    if (opts.onText) try { opts.onText({ text: r.text, delta: r.text }); } catch {}
    return { text: r.text, truncated: !!r.truncated, modelTierApplied: opts.modelTier || "default" };
  }
  sample.json = async (input, opts = {}) => {
    const add = "\n\nأجب بقيمة JSON صالحة فقط، دون أي نص قبلها أو بعدها.";
    const inp = typeof input === "string" ? input + add : input.map((m, i) => (i === input.length - 1 ? { ...m, content: m.content + add } : m));
    const { text } = await sample(inp, { ...opts, onText: undefined });
    return parseJSON(text);
  };
  sample.limits = async () => ({ maxPromptBytes: 262144, modelTiers: ["default", "complex", "quick"] });

  const assets = {
    async upload(blob) { const bytes = new Uint8Array(await blob.arrayBuffer()); return D.assetPut(bytes, blob.type || "image/jpeg"); },
    async delete(id) { return D.assetDel(id); },
    async list() { return { assets: [], usage: {} }; },
  };
  const downloads = {
    async save({ filename, data }) { const blob = data instanceof Blob ? data : new Blob([data]); return D.saveFile(filename, new Uint8Array(await blob.arrayBuffer())); },
  };
  const user = { id: async () => "owner", isOwner: async () => true, canEdit: async () => true, can: async () => true };

  const caps = { db, mcp, sample, assets, downloads, user };
  window.claude = { use: async (name) => { if (name === "db") await ready; return caps[name] ?? null; } };
})();
