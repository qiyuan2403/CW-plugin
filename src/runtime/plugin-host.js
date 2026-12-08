const RESTRICTED_PLUGIN_KV_NAMESPACES = new Set(["secrets", "plugins", "ai", "system", "ext_api"]);

function assertPluginKvAccess(pluginId, ns) {
  const trimmed = String(ns || "").trim();
  const norm = trimmed.toLowerCase();
  if (RESTRICTED_PLUGIN_KV_NAMESPACES.has(norm)) throw new Error(`KV_ACCESS_DENIED: ${norm} namespace is restricted`);
  if (norm.startsWith("plugin:") && trimmed !== `plugin:${String(pluginId)}`) throw new Error(`KV_ACCESS_DENIED: cross-plugin namespace ${trimmed} is restricted`);
}

const serializeCardForSandbox = (card) => card ? { id: card.id, rev: card.rev, avatarHash: card.avatarHash || "", meta: structuredClone(card.meta), data: structuredClone(card.data) } : null;

export function createPluginHost(kernel) {
  const registry = new Map(), workspaces = new Map();
  let uiBridge = null, activeWorkspaceId = null;
  let persistChain = Promise.resolve();
  let registerCollector = null;
  let scopedRestoreTarget = null;

  const withPersistLock = (fn) => {
    const next = persistChain.catch(() => {}).then(fn);
    persistChain = next.then(() => {}, () => {});
    return next;
  };

  async function readManifestUnlocked() {
    const v2 = await kernel.kv.get("plugins", "manifest_v2");
    if (Array.isArray(v2)) return v2;
    // One-time transparent migration from legacy monolithic kv("plugins", "installed")
    const legacy = await kernel.kv.get("plugins", "installed");
    if (!Array.isArray(legacy) || !legacy.length) return [];
    const manifest = [];
    for (const item of legacy) {
      if (!item?.id || !item?.code) continue;
      await kernel.kv.set("plugins", `code:${item.id}`, String(item.code));
      manifest.push({ id: String(item.id), active: item.active !== false, sandboxed: !!item.sandboxed, savedAt: item.savedAt || Date.now() });
    }
    await kernel.kv.set("plugins", "manifest_v2", manifest);
    return manifest;
  }

  async function writeManifestUnlocked(manifest) {
    await kernel.kv.set("plugins", "manifest_v2", manifest);
  }

  const setMainWrapVisible = (visible) => {
    if (typeof document === "undefined") return;
    const el = document.querySelector(".main-wrap");
    if (el) el.style.display = visible ? "" : "none";
  };

  function switchWorkspace(wsId) {
    if (wsId && activeWorkspaceId === wsId && workspaces.has(wsId)) return true;
    const hadActive = !!activeWorkspaceId;
    if (activeWorkspaceId && activeWorkspaceId !== wsId) {
      const prev = workspaces.get(activeWorkspaceId);
      if (prev) {
        prev.container.style.display = "none";
        prev.btn?.classList.remove("active");
        prev.btn?.setAttribute("aria-pressed", "false");
        try { prev.onDeactivate?.(); } catch {}
      }
      activeWorkspaceId = null;
    }
    if (!wsId) { setMainWrapVisible(true); kernel.events.emit("workspace:changed", { id: null }); return false; }
    const next = workspaces.get(wsId);
    if (!next) { setMainWrapVisible(true); if (hadActive) kernel.events.emit("workspace:changed", { id: null }); return false; }
    setMainWrapVisible(false);
    next.container.style.display = "flex";
    next.btn?.classList.add("active");
    next.btn?.setAttribute("aria-pressed", "true");
    activeWorkspaceId = wsId;
    try { next.onActivate?.(); } catch {}
    kernel.events.emit("workspace:changed", { id: wsId });
    return true;
  }

  function createWorkspaceApi(pluginId, track) {
    return Object.freeze({
      getActiveCard: () => uiBridge?.getActiveCard?.() || null,
      selectCard: (id) => (uiBridge?.selectCard ? uiBridge.selectCard(id) : Promise.resolve(null)),
      toast: (msg, type) => uiBridge?.toast?.(msg, type),
      openModal: (id) => uiBridge?.openModal?.(id),
      closeModal: (id) => uiBridge?.closeModal?.(id),
      getActiveWorkspaceId: () => activeWorkspaceId,
      switchToForm: () => switchWorkspace(null),
      mountWorkspace(spec = {}) {
        const wsId = String(spec.id || `${pluginId}:workspace`), label = String(spec.label || pluginId);
        if (typeof document === "undefined") {
          return Object.freeze({ id: wsId, container: null, activate: () => false, deactivate: () => false, toggle: () => false, isActive: () => false });
        }
        const container = document.createElement("section");
        container.className = "cw-plugin-workspace";
        container.dataset.pluginWorkspace = wsId;
        container.style.cssText = "display:none;flex:1;min-height:0;width:100%;overflow:hidden;flex-direction:column;background:var(--bg);color:var(--tx);";
        (document.getElementById("app") || document.body).appendChild(container);

        let btn = null;
        const modeBtn = document.getElementById("mode-toggle");
        if (modeBtn?.parentNode) {
          btn = document.createElement("button");
          btn.type = "button"; btn.className = "mode-pill cw-ws-pill"; btn.dataset.pluginWorkspaceBtn = wsId;
          btn.title = String(spec.title || `切换到 ${label}`); btn.setAttribute("aria-pressed", "false"); btn.textContent = label;
          modeBtn.parentNode.insertBefore(btn, modeBtn.nextSibling);
        }

        const wsRec = { id: wsId, pluginId, container, btn, onActivate: spec.onActivate, onDeactivate: spec.onDeactivate };
        workspaces.set(wsId, wsRec);
        const onBtnClick = () => switchWorkspace(activeWorkspaceId === wsId ? null : wsId);
        btn?.addEventListener("click", onBtnClick);
        if (typeof spec.mount === "function") spec.mount(container);

        track(() => {
          if (workspaces.get(wsId) === wsRec) {
            if (activeWorkspaceId === wsId) switchWorkspace(null);
            workspaces.delete(wsId);
          }
          btn?.removeEventListener("click", onBtnClick);
          btn?.remove(); container.remove();
        });
        if (spec.defaultActive) switchWorkspace(wsId);
        return Object.freeze({
          id: wsId, container,
          activate: () => switchWorkspace(wsId),
          deactivate: () => (activeWorkspaceId === wsId ? switchWorkspace(null) : false),
          toggle: () => switchWorkspace(activeWorkspaceId === wsId ? null : wsId),
          isActive: () => activeWorkspaceId === wsId,
        });
      },
    });
  }

  function createContext(pluginId, handles) {
    const track = (fn) => { if (typeof fn === "function") handles.push(fn); return fn; };
    return Object.freeze({
      pluginId, cards: kernel.cards, patch: kernel.patch, worldbook: kernel.worldbook, verify: kernel.verify,
      rphubSource: kernel.rphubSource, workspaces: kernel.workspaces, skills: kernel.skills,
      snapshots: kernel.snapshots, search: kernel.search, utils: kernel.utils, blobs: kernel.blobs, ai: kernel.ai,
      ui: createWorkspaceApi(pluginId, track),
      kv: Object.freeze({
        get(a, b) { return arguments.length >= 2 ? (assertPluginKvAccess(pluginId, a), kernel.kv.get(String(a).trim(), b)) : kernel.kv.get(`plugin:${pluginId}`, a); },
        set(a, b, c) { return arguments.length >= 3 ? (assertPluginKvAccess(pluginId, a), kernel.kv.set(String(a).trim(), b, c)) : kernel.kv.set(`plugin:${pluginId}`, a, b); },
        delete(a, b) { return arguments.length >= 2 ? (assertPluginKvAccess(pluginId, a), kernel.kv.delete(String(a).trim(), b)) : kernel.kv.delete(`plugin:${pluginId}`, a); },
      }),
      on: (ev, fn) => track(kernel.events.on(ev, fn)),
      events: Object.freeze({ on: (ev, fn) => track(kernel.events.on(ev, fn)), emit: (ev, payload) => kernel.events.emit(ev, payload) }),
      registerHook: (name, fn) => track(kernel.events.addHook(name, fn)),
      registerDisposable: (fn) => track(fn),
    });
  }

  const disposeHandles = (handles) => {
    for (let i = handles.length - 1; i >= 0; i--) { try { handles[i](); } catch {} }
    handles.length = 0;
  };

  function deactivate(id) {
    const entry = registry.get(id);
    if (!entry) return false;
    const was = entry.active || !!entry.activatingPromise;
    entry.gen += 1; entry.activatingPromise = null;
    disposeHandles(entry.handles);
    entry.active = false; entry.exports = null;
    return was;
  }

  function register(id, activateFn) {
    const pid = String(id || "").trim();
    if (!pid || typeof activateFn !== "function") throw new Error("Plugin register requires (id, activateFn)");
    if (scopedRestoreTarget && pid !== scopedRestoreTarget && registry.has(pid)) return pid;
    if (registry.has(pid)) deactivate(pid);
    registry.set(pid, { id: pid, activateFn, active: false, handles: [], exports: null, sandboxed: false, gen: 0, activatingPromise: null, lastError: null });
    if (registerCollector) registerCollector.add(pid);
    return pid;
  }

  function registerSandboxed(id, sourceCode) {
    const pid = String(id || "").trim();
    if (!pid || typeof sourceCode !== "string") throw new Error("registerSandboxed requires (id, sourceCode)");
    const wrappedSource = `"use strict"; return (async () => {\n${sourceCode}\n})();`;

    const buildRpcHandlers = (ctx) => ({
      "cards.listMeta": () => ctx.cards.listMeta(),
      "cards.read": async (cid) => serializeCardForSandbox(await ctx.cards.read(cid)),
      "worldbook.query": (cid, kw) => ctx.worldbook.query(cid, kw),
      "worldbook.simulate": (cid, txt, opts) => ctx.worldbook.simulate(cid, txt, opts),
      "verify.card": (cid, opts) => ctx.verify.card(cid, opts),
      "verify.regex": (cid, txt) => ctx.verify.regex(cid, txt),
      "verify.promptStack": (cid, txt, opts) => ctx.verify.promptStack(cid, txt, opts),
      "rphubSource.status": () => ctx.rphubSource.status(),
      "rphubSource.search": (q, opts) => ctx.rphubSource.search(q, opts),
      "workspaces.list": () => ctx.workspaces.list(),
      "workspaces.getActive": () => ctx.workspaces.getActive(),
      "workspaces.searchRefs": (q, opts) => ctx.workspaces.searchRefs(q, opts),
      "skills.list": () => ctx.skills.list(),
      "skills.getCatalog": () => ctx.skills.getCatalog(),
      "skills.load": (name) => ctx.skills.load(name),
      "kv.get": (k) => ctx.kv.get(k),
      "kv.set": (k, v) => ctx.kv.set(k, v),
      "kv.delete": (k) => ctx.kv.delete(k),
      "ui.toast": (m, t) => { ctx.ui.toast(m, t); return true; },
    });

    const activateSandboxed = (ctx) => new Promise((resolve, reject) => {
      const rpc = buildRpcHandlers(ctx);
      if (typeof document === "undefined" || typeof window === "undefined") {
        const api = { pluginId: pid };
        for (const [k, fn] of Object.entries(rpc)) {
          const [ns, m] = k.split(".");
          (api[ns] ||= {})[m] = fn;
        }
        for (const k of Object.keys(api)) if (api[k] && typeof api[k] === "object") Object.freeze(api[k]);
        try { Promise.resolve(new Function("cw", wrappedSource)(Object.freeze(api))).then(() => resolve({ sandboxed: true, mode: "node-proxy" }), reject); }
        catch (err) { reject(err); }
        return;
      }

      const token = `${pid}_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
      const iframe = document.createElement("iframe");
      iframe.setAttribute("sandbox", "allow-scripts");
      iframe.style.display = "none";
      iframe.dataset.cwSandboxPlugin = pid;

      let settled = false;
      const finish = (ok, val) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        ok ? resolve(val) : reject(val);
      };
      const timer = setTimeout(() => finish(false, new Error(`Sandboxed plugin activation timeout: ${pid}`)), 15000);

      const onMsg = async (ev) => {
        if (ev.source !== iframe.contentWindow || !ev.data || ev.data.token !== token) return;
        const msg = ev.data;
        if (msg.type === "cw:sandbox:ready") return finish(true, { sandboxed: true, mode: "iframe-rpc", iframe });
        if (msg.type === "cw:sandbox:error") return finish(false, new Error(msg.error || "Sandboxed plugin error"));
        if (msg.type === "cw:sandbox:rpc") {
          const { reqId, method, args = [] } = msg;
          try {
            if (!Object.prototype.hasOwnProperty.call(rpc, method)) throw new Error(`Disallowed sandbox RPC method: ${method}`);
            const result = await rpc[method](...args);
            iframe.contentWindow?.postMessage({ token, type: "cw:sandbox:res", reqId, ok: true, result }, "*");
          } catch (err) {
            iframe.contentWindow?.postMessage({ token, type: "cw:sandbox:res", reqId, ok: false, error: String(err?.message || err) }, "*");
          }
        }
      };

      window.addEventListener("message", onMsg);
      ctx.registerDisposable(() => { clearTimeout(timer); window.removeEventListener("message", onMsg); try { iframe.remove(); } catch {} finish(false, new Error(`Sandboxed plugin deactivated: ${pid}`)); });

      const escScript = (v) => JSON.stringify(v).replace(/<\/script/gi, "<\\/script");
      const methodsJson = escScript(Object.keys(rpc));
      iframe.srcdoc = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval';"></head><body><script>(function(){"use strict";const T=${escScript(token)};let seq=0;const P=new Map();window.addEventListener("message",e=>{const d=e.data;if(!d||d.token!==T||d.type!=="cw:sandbox:res")return;const p=P.get(d.reqId);if(!p)return;P.delete(d.reqId);d.ok?p.resolve(d.result):p.reject(new Error(d.error||"RPC error"));});const call=(m,...a)=>new Promise((resolve,reject)=>{const reqId=++seq;P.set(reqId,{resolve,reject});parent.postMessage({token:T,type:"cw:sandbox:rpc",reqId,method:m,args:a},"*");});const cw={pluginId:${escScript(pid)}};for(const k of ${methodsJson}){const[n,m]=k.split(".");(cw[n]||(cw[n]={}))[m]=(...a)=>call(k,...a);}for(const k of Object.keys(cw))if(typeof cw[k]==="object")Object.freeze(cw[k]);Object.freeze(cw);(async()=>{try{await(new Function("cw",${escScript(wrappedSource)}))(cw);parent.postMessage({token:T,type:"cw:sandbox:ready"},"*");}catch(err){parent.postMessage({token:T,type:"cw:sandbox:error",error:String(err&&err.message||err)},"*");}})();})();<\/script></body></html>`;
      document.body.appendChild(iframe);
    });
    register(pid, activateSandboxed);
    const entry = registry.get(pid);
    if (entry) entry.sandboxed = true;
    return pid;
  }

  async function activate(id) {
    const entry = registry.get(id);
    if (!entry) throw new Error(`Plugin not found: ${id}`);
    if (entry.active) return entry.exports;
    if (entry.activatingPromise) return entry.activatingPromise;
    const myGen = ++entry.gen, localHandles = [];
    entry.handles = localHandles;
    const ctx = createContext(id, localHandles);
    let p = null;
    p = (async () => {
      try {
        await Promise.resolve();
        if (registry.get(id) !== entry || entry.gen !== myGen) { disposeHandles(localHandles); return null; }
        const exportsVal = (await entry.activateFn(ctx)) || null;
        if (registry.get(id) !== entry || entry.gen !== myGen) { disposeHandles(localHandles); return null; }
        entry.exports = exportsVal; entry.active = true;
        return entry.exports;
      } catch (err) {
        disposeHandles(localHandles);
        if (registry.get(id) === entry && entry.gen === myGen) { entry.active = false; entry.exports = null; }
        throw err;
      } finally {
        if (entry.activatingPromise === p) entry.activatingPromise = null;
      }
    })();
    entry.activatingPromise = p;
    return p;
  }

  async function install(rawCode, { useSandbox = false, forcedId = "" } = {}) {
    const code = String(rawCode || "").replace(/^\uFEFF/, "").trim().replace(/^<script[^>]*>\s*/i, "").replace(/\s*<\/script>$/i, "").trim();
    if (!code) return [];
    const isHostShellPlugin = /\bCWPluginHost\s*\.\s*register\s*\(/.test(code);
    if (useSandbox && isHostShellPlugin) {
      throw new Error("沙盒模式已开启，已拦截请求主壳权限的 CWPluginHost 插件；如确认信任，请取消勾选沙盒模式后重试");
    }
    const runSandboxed = Boolean(useSandbox);
    return withPersistLock(async () => {
      const prevActiveWsId = activeWorkspaceId;
      const prevActiveWsPlugin = prevActiveWsId ? (workspaces.get(prevActiveWsId)?.pluginId || null) : null;
      const touched = new Set();
      if (runSandboxed) {
        const pid = String(forcedId || "").trim() || `sandbox_${Date.now().toString(36)}`;
        registerSandboxed(pid, code);
        touched.add(pid);
      } else {
        const prevCollector = registerCollector;
        registerCollector = touched;
        try { new Function(code)(); } finally { registerCollector = prevCollector; }
        if (!touched.size && forcedId && registry.has(forcedId)) touched.add(forcedId);
      }
      if (!touched.size) throw new Error("未检测到有效的插件注册（请确认脚本调用了 CWPluginHost.register）");

      // Persist code + manifest atomically per plugin BEFORE activating, so reload is guaranteed durable
      const manifest = await readManifestUnlocked();
      const byId = new Map(manifest.map((x) => [x.id, x]));
      const now = Date.now();
      for (const pid of touched) {
        await kernel.kv.set("plugins", `code:${pid}`, code);
        byId.set(pid, { id: pid, active: true, sandboxed: runSandboxed, savedAt: now });
      }
      await writeManifestUnlocked([...byId.values()]);

      for (const pid of touched) {
        try {
          await activate(pid);
          const e = registry.get(pid);
          if (e) e.lastError = null;
        } catch (err) {
          const e = registry.get(pid);
          if (e) e.lastError = String(err?.message || err);
          // Roll back active flag on activation failure to prevent boot-crash loops
          const rec = byId.get(pid);
          if (rec) { byId.set(pid, { ...rec, active: false }); await writeManifestUnlocked([...byId.values()]); }
          throw err;
        }
      }
      if (prevActiveWsId && prevActiveWsPlugin && touched.has(prevActiveWsPlugin) && workspaces.has(prevActiveWsId) && activeWorkspaceId !== prevActiveWsId) {
        switchWorkspace(prevActiveWsId);
      }
      return [...touched];
    });
  }

  async function setEnabled(id, enabled) {
    const pid = String(id || "").trim();
    if (!pid) return false;
    return withPersistLock(async () => {
      const want = Boolean(enabled);
      if (want) {
        const entry = registry.get(pid);
        if (!entry || typeof entry.activateFn !== "function") {
          const code = await kernel.kv.get("plugins", `code:${pid}`);
          if (!code) throw new Error(`Plugin code not found: ${pid}`);
          const manifest = await readManifestUnlocked();
          const meta = manifest.find((x) => x.id === pid);
          if (meta?.sandboxed) registerSandboxed(pid, code);
          else {
            const prevTarget = scopedRestoreTarget;
            scopedRestoreTarget = pid;
            try { new Function(code)(); } finally { scopedRestoreTarget = prevTarget; }
          }
        }
        await activate(pid);
        const e = registry.get(pid);
        if (e) e.lastError = null;
      } else {
        deactivate(pid);
      }
      const manifest = await readManifestUnlocked();
      const next = manifest.map((x) => (x.id === pid ? { ...x, active: want } : x));
      await writeManifestUnlocked(next);
      return want;
    });
  }

  async function uninstall(id) {
    const pid = String(id || "").trim();
    if (!pid) return false;
    return withPersistLock(async () => {
      deactivate(pid);
      registry.delete(pid);
      const manifest = await readManifestUnlocked();
      await writeManifestUnlocked(manifest.filter((x) => x.id !== pid));
      await kernel.kv.delete("plugins", `code:${pid}`);
      return true;
    });
  }

  async function restoreAll() {
    return withPersistLock(async () => {
      const manifest = await readManifestUnlocked();
      let restored = 0;
      const failed = [];
      for (const item of manifest) {
        const pid = String(item?.id || "").trim();
        if (!pid) continue;
        try {
          const code = await kernel.kv.get("plugins", `code:${pid}`);
          if (!code) throw new Error("插件源码缺失");
          if (item.sandboxed) registerSandboxed(pid, code);
          else {
            const prevTarget = scopedRestoreTarget;
            scopedRestoreTarget = pid;
            try { new Function(code)(); } finally { scopedRestoreTarget = prevTarget; }
          }
          if (item.active !== false) await activate(pid);
          const e = registry.get(pid);
          if (e) e.lastError = null;
          restored++;
        } catch (err) {
          const msg = String(err?.message || err || "恢复失败");
          failed.push({ id: pid, error: msg });
          if (!registry.has(pid)) {
            registry.set(pid, { id: pid, activateFn: null, active: false, handles: [], exports: null, sandboxed: !!item.sandboxed, gen: 0, activatingPromise: null, lastError: msg });
          } else {
            registry.get(pid).lastError = msg;
          }
        }
      }
      return { restored, failed, total: manifest.length };
    });
  }

  async function exportBackup() {
    const manifest = await readManifestUnlocked();
    const out = [];
    for (const item of manifest) {
      const code = await kernel.kv.get("plugins", `code:${item.id}`);
      if (code) out.push({ ...item, code });
    }
    return out;
  }

  async function importBackup(items = []) {
    if (!Array.isArray(items) || !items.length) return 0;
    return withPersistLock(async () => {
      const manifest = await readManifestUnlocked();
      const byId = new Map(manifest.map((x) => [x.id, x]));
      let added = 0;
      for (const item of items) {
        if (!item?.id || !item?.code) continue;
        const pid = String(item.id);
        await kernel.kv.set("plugins", `code:${pid}`, String(item.code));
        byId.set(pid, { id: pid, active: item.active !== false, sandboxed: !!item.sandboxed, savedAt: item.savedAt || Date.now() });
        added++;
      }
      await writeManifestUnlocked([...byId.values()]);
      return added;
    });
  }

  return Object.freeze({
    attachUI: (bridge) => { uiBridge = bridge || null; },
    register, registerSandboxed, activate, deactivate,
    install, setEnabled, uninstall, restoreAll, exportBackup, importBackup,
    unregister: (id) => { deactivate(id); return registry.delete(id); },
    status: (id) => { const e = registry.get(id); return e ? { id: e.id, active: e.active, handles: e.handles.length, lastError: e.lastError || null } : null; },
    list: () => [...registry.values()].map((e) => ({ id: e.id, active: e.active, handles: e.handles.length, sandboxed: !!e.sandboxed, lastError: e.lastError || null })),
    getActiveWorkspaceId: () => activeWorkspaceId,
    switchWorkspace,
  });
}
