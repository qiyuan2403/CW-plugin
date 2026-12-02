(function () {
  if (!window.CWPluginHost) throw new Error("CWPluginHost not found");

  // Eruda-inspired 5-tab Mobile DevTools Console plugin (Console / Network+XHR / Elements / Storage / Info)
  window.CWPluginHost.register("mobile-console", function activateMobileConsole(ctx) {
    const logs = [];
    const netLogs = [];
    let activeTab = "console";
    let levelFilter = "all";
    let logQuery = "";

    function esc(s) {
      return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }

    function fmtArg(a) {
      if (typeof a === "string") return a.slice(0, 1000);
      try { return JSON.stringify(a).slice(0, 1000); } catch { return String(a).slice(0, 1000); }
    }

    function pushLog(lvl, msg) {
      logs.push({ lvl, time: new Date().toLocaleTimeString("zh-CN", { hour12: false }), msg: String(msg).slice(0, 1200) });
      if (logs.length > 200) logs.shift();
      if (modal.classList.contains("open") && activeTab === "console") renderBody();
    }

    const origConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    ["log", "info", "warn", "error"].forEach((lvl) => {
      console[lvl] = function (...args) {
        pushLog(lvl, args.map(fmtArg).join(" "));
        return origConsole[lvl].apply(console, args);
      };
    });

    const onWinErr = (ev) => pushLog("error", `Uncaught: ${ev.message || ev.error}`);
    const onRej = (ev) => pushLog("error", `Rejection: ${ev.reason}`);
    window.addEventListener("error", onWinErr);
    window.addEventListener("unhandledrejection", onRej);

    const origFetch = window.fetch;
    window.fetch = async function (input, init) {
      const url = typeof input === "string" ? input : input?.url || String(input);
      const method = (init?.method || "GET").toUpperCase();
      const t0 = performance.now();
      try {
        const res = await origFetch.apply(window, arguments);
        netLogs.unshift({ type: "fetch", method, url, status: res.status, ms: Math.round(performance.now() - t0) });
        if (netLogs.length > 80) netLogs.pop();
        if (modal.classList.contains("open") && activeTab === "network") renderBody();
        return res;
      } catch (err) {
        netLogs.unshift({ type: "fetch", method, url, status: "ERR", ms: Math.round(performance.now() - t0) });
        throw err;
      }
    };

    const origXhrOpen = XMLHttpRequest.prototype.open;
    const origXhrSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      this._mcMeta = { method: String(method || "GET").toUpperCase(), url: String(url || "") };
      return origXhrOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      const t0 = performance.now();
      this.addEventListener("loadend", () => {
        if (this._mcMeta) {
          netLogs.unshift({ type: "xhr", method: this._mcMeta.method, url: this._mcMeta.url, status: this.status, ms: Math.round(performance.now() - t0) });
          if (netLogs.length > 80) netLogs.pop();
        }
      });
      return origXhrSend.apply(this, arguments);
    };

    const fab = document.createElement("button");
    fab.type = "button";
    fab.id = "mc-fab-btn";
    fab.textContent = "Dev";
    fab.style.cssText =
      "position:fixed;right:14px;bottom:152px;z-index:9990;width:42px;height:42px;border-radius:99px;border:1px solid var(--bd);background:var(--accent);color:#fff;font-size:12px;font-weight:700;cursor:pointer;box-shadow:0 6px 16px rgba(0,0,0,0.22);";
    document.body.appendChild(fab);

    const modal = document.createElement("div");
    modal.className = "modal-backdrop";
    modal.id = "modal-mobile-console";
    modal.setAttribute("role", "dialog");
    modal.innerHTML = `
      <div class="modal-box" style="max-width:650px;max-height:85vh;display:flex;flex-direction:column;">
        <div class="modal-header">
          <div class="modal-title">移动调试控制台 · Eruda 风格</div>
          <button class="btn btn-o btn-sm" type="button" data-action="close-modal">关闭</button>
        </div>
        <div class="modal-body" style="display:flex;flex-direction:column;gap:8px;overflow-y:auto;">
          <div style="display:flex;gap:4px;overflow-x:auto;padding:4px;border-radius:var(--r-md);background:var(--bg-inset);border:1px solid var(--bd);">
            <button class="btn btn-sm mc-tab" data-mc-tab="console" type="button" style="flex:1;white-space:nowrap;">Console</button>
            <button class="btn btn-sm mc-tab" data-mc-tab="network" type="button" style="flex:1;white-space:nowrap;">Network</button>
            <button class="btn btn-sm mc-tab" data-mc-tab="elements" type="button" style="flex:1;white-space:nowrap;">Elements</button>
            <button class="btn btn-sm mc-tab" data-mc-tab="storage" type="button" style="flex:1;white-space:nowrap;">Storage</button>
            <button class="btn btn-sm mc-tab" data-mc-tab="info" type="button" style="flex:1;white-space:nowrap;">Info</button>
          </div>
          <div id="mc-body" style="display:flex;flex-direction:column;gap:8px;"></div>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    async function renderBody() {
      modal.querySelectorAll(".mc-tab").forEach((b) => {
        const on = b.dataset.mcTab === activeTab;
        b.classList.toggle("btn-p", on);
        b.classList.toggle("btn-o", !on);
      });
      const box = modal.querySelector("#mc-body");
      if (activeTab === "console") {
        const list = logs.filter((l) => (levelFilter === "all" || l.lvl === levelFilter) && (!logQuery || l.msg.toLowerCase().includes(logQuery)));
        box.innerHTML = `
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
            ${["all", "log", "warn", "error"].map((l) => `<button class="btn btn-xs ${levelFilter === l ? "btn-p" : "btn-o"}" data-mc-lvl="${l}" type="button">${l.toUpperCase()}</button>`).join("")}
            <input class="input input-sm" id="mc-log-q" value="${esc(logQuery)}" placeholder="过滤日志..." style="flex:1;min-width:90px;" />
            <button class="btn btn-o btn-xs" id="mc-clear" type="button">清空</button>
          </div>
          <div class="mono" style="min-height:140px;max-height:36vh;overflow:auto;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-inset);font-size:11px;">
            ${list.length ? list.map((l) => `<div style="padding:5px 8px;border-bottom:1px solid var(--bd);word-break:break-word;color:${l.lvl === "error" ? "var(--err)" : "var(--tx)"};">[${l.time}] [${l.lvl}] ${esc(l.msg)}</div>`).join("") : `<div style="padding:12px;color:var(--tx3);">控制台为空</div>`}
          </div>
          <div style="display:flex;gap:6px;">
            <input class="input mono" id="mc-eval-in" placeholder="输入 JS 表达式求值..." style="flex:1;min-width:0;" />
            <button class="btn btn-p btn-sm" id="mc-eval-run" type="button" style="flex-shrink:0;">执行</button>
          </div>`;
        box.querySelector("#mc-log-q")?.addEventListener("input", (ev) => { logQuery = ev.target.value.trim().toLowerCase(); renderBody(); });
      } else if (activeTab === "network") {
        box.innerHTML = netLogs.length
          ? netLogs.map((n) => `<div class="mono" style="padding:6px 8px;border:1px solid var(--bd);border-radius:var(--r-md);font-size:11px;word-break:break-all;"><strong>${esc(n.method)}</strong> (${n.type}) [${esc(n.status)}] ${n.ms}ms · ${esc(n.url)}</div>`).join("")
          : `<div style="padding:14px;text-align:center;color:var(--tx3);font-size:12px;">暂无 fetch / XHR 网络请求记录</div>`;
      } else if (activeTab === "elements") {
        const nodes = document.querySelectorAll("*").length;
        const modalsOpen = [...document.querySelectorAll(".modal-backdrop.open")].map((m) => m.id);
        box.innerHTML = `
          <div class="mono" style="padding:10px;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-card);font-size:12px;line-height:1.7;">
            DOM 总节点数：<strong>${nodes}</strong><br/>
            当前活动标签页：<strong>${esc(document.querySelector(".tab-item.active")?.textContent?.trim() || "-")}</strong><br/>
            打开中的弹窗：<strong>${esc(modalsOpen.join(", ") || "无")}</strong>
          </div>`;
      } else if (activeTab === "storage") {
        const metas = await ctx.cards.listMeta();
        const plugins = window.CWPluginHost.list();
        const lsKeys = Object.keys(localStorage || {});
        box.innerHTML = `
          <div class="mono" style="padding:10px;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-card);font-size:12px;line-height:1.7;">
            角色卡总数：<strong>${metas.length}</strong><br/>
            已注册插件：<strong>${plugins.map((p) => `${p.id}(${p.active ? "启" : "停"})`).join(", ")}</strong><br/>
            localStorage 键：<strong>${esc(lsKeys.join(", ") || "无")}</strong>
          </div>`;
      } else if (activeTab === "info") {
        const vv = window.visualViewport;
        const mem = performance?.memory ? `${(performance.memory.usedJSHeapSize / 1048576).toFixed(1)} MB` : "不支持";
        box.innerHTML = `
          <div class="mono" style="padding:10px;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-card);font-size:12px;line-height:1.7;word-break:break-all;">
            URL：<strong>${esc(location.href)}</strong><br/>
            视口 / DPR：<strong>${window.innerWidth}×${window.innerHeight} @ ${window.devicePixelRatio || 1}x</strong><br/>
            VisualViewport：<strong>${vv ? `${Math.round(vv.width)}×${Math.round(vv.height)}` : "-"}</strong><br/>
            在线状态 / JS 堆：<strong>${navigator.onLine ? "在线" : "离线"} · ${mem}</strong><br/>
            UA：${esc(navigator.userAgent)}
          </div>`;
      }
    }

    const onClick = async (e) => {
      const t = e.target;
      if (t === fab) { modal.classList.add("open"); await renderBody(); }
      else if (t.closest("[data-mc-tab]")) { activeTab = t.closest("[data-mc-tab]").dataset.mcTab; await renderBody(); }
      else if (t.closest("[data-mc-lvl]")) { levelFilter = t.closest("[data-mc-lvl]").dataset.mcLvl; await renderBody(); }
      else if (t.id === "mc-clear") { logs.length = 0; await renderBody(); }
      else if (t.id === "mc-eval-run") {
        const expr = modal.querySelector("#mc-eval-in")?.value?.trim();
        if (!expr) return;
        try {
          const val = (0, eval)(expr);
          console.log(">", expr, "=>", val);
        } catch (err) {
          console.error(">", expr, "=>", err.message);
        }
        await renderBody();
      }
    };
    document.addEventListener("click", onClick);

    ctx.registerDisposable(() => {
      console.log = origConsole.log;
      console.info = origConsole.info;
      console.warn = origConsole.warn;
      console.error = origConsole.error;
      window.fetch = origFetch;
      XMLHttpRequest.prototype.open = origXhrOpen;
      XMLHttpRequest.prototype.send = origXhrSend;
      window.removeEventListener("error", onWinErr);
      window.removeEventListener("unhandledrejection", onRej);
    });
    ctx.registerDisposable(() => document.removeEventListener("click", onClick));
    ctx.registerDisposable(() => fab.remove());
    ctx.registerDisposable(() => modal.remove());

    return { logs, netLogs };
  });
})();
