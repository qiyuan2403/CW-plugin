// Imperative Web Plugin Host with OS-style Process Handle Table, Workspace Shell Takeover API, hot-replace register(), and full unregister()

const RESTRICTED_PLUGIN_KV_NAMESPACES = new Set([
  "secrets",
  "plugins",
  "ai",
  "system",
  "ext_api",
]);

function assertPluginKvAccess(pluginId, ns) {
  const normalized = String(ns || "").trim().toLowerCase();
  if (RESTRICTED_PLUGIN_KV_NAMESPACES.has(normalized)) {
    throw new Error(`KV_ACCESS_DENIED: ${normalized} namespace is restricted`);
  }
  if (normalized.startsWith("plugin:") && normalized !== `plugin:${String(pluginId).toLowerCase()}`) {
    throw new Error(`KV_ACCESS_DENIED: cross-plugin namespace ${normalized} is restricted`);
  }
}

function serializeCardForSandbox(card) {
  if (!card) return null;
  return {
    id: card.id,
    rev: card.rev,
    avatarHash: card.avatarHash || "",
    meta: structuredClone(card.meta),
    data: structuredClone(card.data),
  };
}

export function createPluginHost(kernel) {
  const registry = new Map();
  const workspaces = new Map();
  let uiBridge = null;
  let activeWorkspaceId = null;

  function attachUI(bridge) {
    uiBridge = bridge || null;
  }

  function setMainWrapVisible(visible) {
    if (typeof document === "undefined") return;
    const mainWrap = document.querySelector(".main-wrap");
    if (mainWrap) mainWrap.style.display = visible ? "" : "none";
  }

  function switchWorkspace(wsId) {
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

    if (!wsId) {
      setMainWrapVisible(true);
      kernel.events.emit("workspace:changed", { id: null });
      return false;
    }

    const next = workspaces.get(wsId);
    if (!next) {
      setMainWrapVisible(true);
      return false;
    }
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
        const wsId = String(spec.id || `${pluginId}:workspace`);
        const label = String(spec.label || pluginId);
        const title = String(spec.title || `切换到 ${label}`);

        if (typeof document === "undefined") {
          return Object.freeze({
            id: wsId,
            container: null,
            activate: () => false,
            deactivate: () => false,
            toggle: () => false,
            isActive: () => false,
          });
        }

        const appEl = document.getElementById("app") || document.body;
        const container = document.createElement("section");
        container.className = "cw-plugin-workspace";
        container.dataset.pluginWorkspace = wsId;
        container.style.cssText = "display:none;flex:1;min-height:0;width:100%;overflow:hidden;flex-direction:column;background:var(--bg);color:var(--tx);";
        appEl.appendChild(container);

        let btn = null;
        const modeBtn = document.getElementById("mode-toggle");
        if (modeBtn && modeBtn.parentNode) {
          btn = document.createElement("button");
          btn.type = "button";
          btn.className = "mode-pill cw-ws-pill";
          btn.dataset.pluginWorkspaceBtn = wsId;
          btn.title = title;
          btn.setAttribute("aria-pressed", "false");
          btn.textContent = label;
          modeBtn.parentNode.insertBefore(btn, modeBtn.nextSibling);
        }

        const record = { id: wsId, pluginId, container, btn, onActivate: spec.onActivate, onDeactivate: spec.onDeactivate };
        workspaces.set(wsId, record);

        const onBtnClick = () => {
          if (activeWorkspaceId === wsId) switchWorkspace(null);
          else switchWorkspace(wsId);
        };
        btn?.addEventListener("click", onBtnClick);

        if (typeof spec.mount === "function") spec.mount(container);

        const controller = Object.freeze({
          id: wsId,
          container,
          activate: () => switchWorkspace(wsId),
          deactivate: () => (activeWorkspaceId === wsId ? switchWorkspace(null) : false),
          toggle: () => (activeWorkspaceId === wsId ? switchWorkspace(null) : switchWorkspace(wsId)),
          isActive: () => activeWorkspaceId === wsId,
        });

        track(() => {
          if (activeWorkspaceId === wsId) switchWorkspace(null);
          btn?.removeEventListener("click", onBtnClick);
          btn?.remove();
          container.remove();
          workspaces.delete(wsId);
        });

        if (spec.defaultActive) switchWorkspace(wsId);
        return controller;
      },
    });
  }

  function createContext(pluginId, handles) {
    const track = (disposer) => {
      if (typeof disposer === "function") handles.push(disposer);
      return disposer;
    };

    return Object.freeze({
      pluginId,
      cards: kernel.cards,
      patch: kernel.patch,
      worldbook: kernel.worldbook,
      verify: kernel.verify,
      rphubSource: kernel.rphubSource,
      workspaces: kernel.workspaces,
      skills: kernel.skills,
      snapshots: kernel.snapshots,
      blobs: kernel.blobs,
      ai: kernel.ai,
      ui: createWorkspaceApi(pluginId, track),
      kv: Object.freeze({
        get: (keyOrNs, maybeKey) => {
          if (maybeKey !== undefined) {
            assertPluginKvAccess(pluginId, keyOrNs);
            return kernel.kv.get(keyOrNs, maybeKey);
          }
          return kernel.kv.get(`plugin:${pluginId}`, keyOrNs);
        },
        set: (keyOrNs, valOrKey, maybeVal) => {
          if (maybeVal !== undefined) {
            assertPluginKvAccess(pluginId, keyOrNs);
            return kernel.kv.set(keyOrNs, valOrKey, maybeVal);
          }
          return kernel.kv.set(`plugin:${pluginId}`, keyOrNs, valOrKey);
        },
      }),
      on: (ev, fn) => track(kernel.events.on(ev, fn)),
      events: Object.freeze({
        on: (ev, fn) => track(kernel.events.on(ev, fn)),
        emit: (ev, payload) => kernel.events.emit(ev, payload),
      }),
      registerHook(name, fn) {
        return track(kernel.events.addHook(name, fn));
      },
      registerDisposable(fn) {
        return track(fn);
      },
    });
  }

  function disposeHandles(handles) {
    for (let i = handles.length - 1; i >= 0; i--) {
      try { handles[i](); } catch {}
    }
    handles.length = 0;
  }

  function deactivate(id) {
    const entry = registry.get(id);
    if (!entry) return false;
    const wasActiveOrActivating = entry.active || !!entry.activatingPromise;
    entry.gen += 1;
    entry.activatingPromise = null;
    disposeHandles(entry.handles);
    entry.active = false;
    entry.exports = null;
    return wasActiveOrActivating;
  }

  function register(id, activateFn) {
    const pid = String(id || "").trim();
    if (!pid || typeof activateFn !== "function") throw new Error("Plugin register requires (id, activateFn)");
    if (registry.has(pid)) deactivate(pid);
    registry.set(pid, { id: pid, activateFn, active: false, handles: [], exports: null, sandboxed: false, gen: 0, activatingPromise: null });
    return pid;
  }

  function registerSandboxed(id, sourceCode) {
    const pid = String(id || "").trim();
    if (!pid || typeof sourceCode !== "string") throw new Error("registerSandboxed requires (id, sourceCode)");
    const wrappedSource = `"use strict"; return (async () => {\n${sourceCode}\n})();`;
    const activateSandboxed = (ctx) => new Promise((resolve, reject) => {
      if (typeof document === "undefined" || typeof window === "undefined") {
        const safeApi = Object.freeze({
          pluginId: pid,
          cards: {
            listMeta: () => ctx.cards.listMeta(),
            read: async (cid) => serializeCardForSandbox(await ctx.cards.read(cid)),
          },
          worldbook: { query: (cid, kw) => ctx.worldbook.query(cid, kw), simulate: (cid, txt, opts) => ctx.worldbook.simulate(cid, txt, opts) },
          verify: { card: (cid) => ctx.verify.card(cid), regex: (cid, txt) => ctx.verify.regex(cid, txt), promptStack: (cid, txt, opts) => ctx.verify.promptStack(cid, txt, opts) },
          rphubSource: { status: () => ctx.rphubSource.status(), search: (q, opts) => ctx.rphubSource.search(q, opts) },
          workspaces: { list: () => ctx.workspaces.list(), getActive: () => ctx.workspaces.getActive(), searchRefs: (q, opts) => ctx.workspaces.searchRefs(q, opts) },
          skills: { list: () => ctx.skills.list(), getCatalog: () => ctx.skills.getCatalog(), load: (name) => ctx.skills.load(name) },
          kv: { get: (k) => ctx.kv.get(k), set: (k, v) => ctx.kv.set(k, v) },
          ui: { toast: (m, t) => ctx.ui.toast(m, t) },
        });
        try {
          const fn = new Function("cw", wrappedSource);
          Promise.resolve(fn(safeApi)).then(() => resolve({ sandboxed: true, mode: "node-proxy" }), reject);
        } catch (err) { reject(err); }
        return;
      }
      const token = `${pid}_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
      const iframe = document.createElement("iframe");
      iframe.setAttribute("sandbox", "allow-scripts");
      iframe.style.display = "none";
      iframe.dataset.cwSandboxPlugin = pid;

      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`Sandboxed plugin activation timeout: ${pid}`));
      }, 15000);

      const finish = (ok, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ok) resolve(val);
        else reject(val);
      };

      const onMsg = async (ev) => {
        if (ev.source !== iframe.contentWindow) return;
        const msg = ev.data;
        if (!msg || msg.token !== token) return;
        if (msg.type === "cw:sandbox:ready") {
          finish(true, { sandboxed: true, mode: "iframe-rpc", iframe });
          return;
        }
        if (msg.type === "cw:sandbox:error") {
          finish(false, new Error(msg.error || "Sandboxed plugin error"));
          return;
        }
        if (msg.type === "cw:sandbox:rpc") {
          const { reqId, method, args = [] } = msg;
          try {
            let result;
            if (method === "cards.listMeta") result = await ctx.cards.listMeta();
            else if (method === "cards.read") result = serializeCardForSandbox(await ctx.cards.read(args[0]));
            else if (method === "worldbook.query") result = await ctx.worldbook.query(args[0], args[1]);
            else if (method === "worldbook.simulate") result = await ctx.worldbook.simulate(args[0], args[1], args[2]);
            else if (method === "verify.card") result = await ctx.verify.card(args[0]);
            else if (method === "verify.regex") result = await ctx.verify.regex(args[0], args[1]);
            else if (method === "verify.promptStack") result = await ctx.verify.promptStack(args[0], args[1], args[2]);
            else if (method === "rphubSource.status") result = await ctx.rphubSource.status();
            else if (method === "rphubSource.search") result = await ctx.rphubSource.search(args[0], args[1]);
            else if (method === "workspaces.list") result = await ctx.workspaces.list();
            else if (method === "workspaces.getActive") result = await ctx.workspaces.getActive();
            else if (method === "workspaces.searchRefs") result = await ctx.workspaces.searchRefs(args[0], args[1]);
            else if (method === "skills.list") result = await ctx.skills.list();
            else if (method === "skills.getCatalog") result = await ctx.skills.getCatalog();
            else if (method === "skills.load") result = await ctx.skills.load(args[0]);
            else if (method === "kv.get") result = await ctx.kv.get(args[0]);
            else if (method === "kv.set") result = await ctx.kv.set(args[0], args[1]);
            else if (method === "ui.toast") { ctx.ui.toast(args[0], args[1]); result = true; }
            else throw new Error(`Disallowed sandbox RPC method: ${method}`);
            iframe.contentWindow?.postMessage({ token, type: "cw:sandbox:res", reqId, ok: true, result }, "*");
          } catch (err) {
            iframe.contentWindow?.postMessage({ token, type: "cw:sandbox:res", reqId, ok: false, error: String(err?.message || err) }, "*");
          }
        }
      };

      window.addEventListener("message", onMsg);
      ctx.registerDisposable(() => {
        clearTimeout(timer);
        window.removeEventListener("message", onMsg);
        try { iframe.remove(); } catch {}
      });

      const safeBodyJson = JSON.stringify(wrappedSource).replace(/<\/script/gi, "<\\/script");
      iframe.srcdoc = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><script>
        (function(){
          "use strict";
          const TOKEN = ${JSON.stringify(token).replace(/<\/script/gi, "<\\/script")};
          let seq = 0;
          const pending = new Map();
          window.addEventListener("message", (ev) => {
            const d = ev.data;
            if (!d || d.token !== TOKEN || d.type !== "cw:sandbox:res") return;
            const p = pending.get(d.reqId);
            if (!p) return;
            pending.delete(d.reqId);
            if (d.ok) p.resolve(d.result);
            else p.reject(new Error(d.error || "RPC error"));
          });
          function call(method, ...args) {
            return new Promise((resolve, reject) => {
              const reqId = ++seq;
              pending.set(reqId, { resolve, reject });
              parent.postMessage({ token: TOKEN, type: "cw:sandbox:rpc", reqId, method, args }, "*");
            });
          }
          const cw = Object.freeze({
            pluginId: ${JSON.stringify(pid).replace(/<\/script/gi, "<\\/script")},
            cards: Object.freeze({ listMeta: () => call("cards.listMeta"), read: (id) => call("cards.read", id) }),
            worldbook: Object.freeze({ query: (id, kw) => call("worldbook.query", id, kw), simulate: (id, txt, opts) => call("worldbook.simulate", id, txt, opts) }),
            verify: Object.freeze({ card: (id) => call("verify.card", id), regex: (id, txt) => call("verify.regex", id, txt), promptStack: (id, txt, opts) => call("verify.promptStack", id, txt, opts) }),
            rphubSource: Object.freeze({ status: () => call("rphubSource.status"), search: (q, opts) => call("rphubSource.search", q, opts) }),
            workspaces: Object.freeze({ list: () => call("workspaces.list"), getActive: () => call("workspaces.getActive"), searchRefs: (q, opts) => call("workspaces.searchRefs", q, opts) }),
            skills: Object.freeze({ list: () => call("skills.list"), getCatalog: () => call("skills.getCatalog"), load: (name) => call("skills.load", name) }),
            kv: Object.freeze({ get: (k) => call("kv.get", k), set: (k, v) => call("kv.set", k, v) }),
            ui: Object.freeze({ toast: (m, t) => call("ui.toast", m, t) }),
          });
          (async () => {
            try {
              const fn = new Function("cw", ${safeBodyJson});
              await fn(cw);
              parent.postMessage({ token: TOKEN, type: "cw:sandbox:ready" }, "*");
            } catch (err) {
              parent.postMessage({ token: TOKEN, type: "cw:sandbox:error", error: String(err && err.message || err) }, "*");
            }
          })();
        })();
      <\/script></body></html>`;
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

    const myGen = ++entry.gen;
    const localHandles = [];
    entry.handles = localHandles;
    const ctx = createContext(id, localHandles);

    let p = null;
    p = (async () => {
      try {
        await Promise.resolve();
        const exportsVal = (await entry.activateFn(ctx)) || null;
        if (registry.get(id) !== entry || entry.gen !== myGen) {
          disposeHandles(localHandles);
          return null;
        }
        entry.exports = exportsVal;
        entry.active = true;
        return entry.exports;
      } catch (err) {
        disposeHandles(localHandles);
        if (registry.get(id) === entry && entry.gen === myGen) {
          entry.active = false;
          entry.exports = null;
        }
        throw err;
      } finally {
        if (entry.activatingPromise === p) entry.activatingPromise = null;
      }
    })();

    entry.activatingPromise = p;
    return p;
  }

  function unregister(id) {
    deactivate(id);
    return registry.delete(id);
  }

  function status(id) {
    const e = registry.get(id);
    if (!e) return null;
    return { id: e.id, active: e.active, handles: e.handles.length };
  }

  function list() {
    return [...registry.values()].map((e) => ({ id: e.id, active: e.active, handles: e.handles.length, sandboxed: !!e.sandboxed }));
  }

  return Object.freeze({ attachUI, register, registerSandboxed, activate, deactivate, unregister, status, list, switchWorkspace });
}
