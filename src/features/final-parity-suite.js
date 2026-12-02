import { esc } from "../kernel/esc.js";
import { migrateLegacyPayload } from "../storage/legacy-mount.js";


export async function searchTavilyWeb({ kernel, query }) {
  const webOn = !!document.getElementById("s-tool-web-enabled")?.checked;
  if (!webOn || !query) return "";
  const domKey = document.getElementById("s-tool-tavily-key")?.value?.trim();
  const secs = (await kernel.kv.get("secrets", "keys")) || {};
  const apiKey = domKey || secs.tavilyKey || "";
  if (!apiKey) return "";
  try {
    const resp = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_key: apiKey, query: String(query).slice(0, 300), max_results: 4, search_depth: "basic" }),
    });
    if (!resp.ok) return "";
    const data = await resp.json();
    const results = Array.isArray(data.results) ? data.results : [];
    if (!results.length) return "";
    return results.map((r, i) => `[${i + 1}] ${r.title || ""} (${r.url || ""})\n${String(r.content || "").slice(0, 260)}`).join("\n\n");
  } catch {
    return "";
  }
}


export async function runTavilyActiveToolLoop({ kernel, messages, stream = true, signal, onChunk, onStatus }) {
  const webOn = !!document.getElementById("s-tool-web-enabled")?.checked;
  const domKey = document.getElementById("s-tool-tavily-key")?.value?.trim();
  const secs = (await kernel.kv.get("secrets", "keys")) || {};
  const apiKey = domKey || secs.tavilyKey || "";

  const convo = messages.map((m) => ({ ...m }));
  if (webOn && apiKey) {
    convo[0] = {
      ...convo[0],
      content: convo[0].content + '\n如需实时联网查阅资料或抓取网页，可输出 <tool_web_add:关键词或URL>（追加）或 <tool_web_cover:关键词或URL>（覆盖），系统将返回检索结果后继续生成。',
    };
  }

  let lastResp = null;
  for (let turn = 1; turn <= 4; turn++) {
    lastResp = await kernel.ai.invoke({ messages: convo, stream, signal, onChunk });
    const out = String(lastResp.output || lastResp.text || "");
    if (!webOn || !apiKey) break;
    const toolRe = /<tool_web_(add|cover):([^>]+)>/gi;
    const calls = [...out.matchAll(toolRe)];
    if (!calls.length) break;

    const results = [];
    for (const c of calls) {
      const mode = c[1].toLowerCase();
      const q = c[2].trim();
      if (onStatus) onStatus(`联网检索 (${turn}/4): ${q.slice(0, 32)}...`);
      try {
        const urls = q.match(/https?:\/\/[^\s,，]+/g);
        if (urls && urls.length) {
          const r = await fetch("https://api.tavily.com/extract", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ api_key: apiKey, urls: urls.slice(0, 6), extract_depth: "advanced" }),
          });
          const d = await r.json();
          const txt = (d.results || []).map((x) => `[${x.url}]\n${String(x.raw_content || "").slice(0, 600)}`).join("\n\n");
          results.push(`<active_tool_result mode="${mode}" status="ok">${txt || "无正文"}</active_tool_result>`);
        } else {
          const r = await fetch("https://api.tavily.com/search", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ api_key: apiKey, query: q, max_results: 6, search_depth: "advanced" }),
          });
          const d = await r.json();
          const txt = (d.results || []).map((x, i) => `[${i + 1}] ${x.title} (${x.url})\n${String(x.content || "").slice(0, 300)}`).join("\n\n");
          results.push(`<active_tool_result mode="${mode}" status="ok">${txt || "无结果"}</active_tool_result>`);
        }
      } catch (err) {
        results.push(`<active_tool_result mode="${mode}" status="error">${err.message}</active_tool_result>`);
      }
    }
    convo.push({ role: "assistant", content: out });
    convo.push({ role: "user", content: results.join("\n\n") + "\n请基于以上检索结果继续完成最终输出。" });
  }
  return lastResp;
}

async function readLegacyBrowserIdb(dbName = "CharacterWorkshopDB") {
  if (typeof indexedDB === "undefined") return null;
  return new Promise((resolve) => {
    const req = indexedDB.open(dbName);
    let createdFresh = false;
    req.onupgradeneeded = () => { createdFresh = true; };
    req.onerror = () => resolve(null);
    req.onsuccess = async () => {
      const db = req.result;
      if (createdFresh || !db.objectStoreNames.length) {
        db.close();
        try { indexedDB.deleteDatabase(dbName); } catch {}
        resolve(null);
        return;
      }
      const readAll = (storeName) =>
        new Promise((res) => {
          if (!db.objectStoreNames.contains(storeName)) return res([]);
          try {
            const r = db.transaction(storeName, "readonly").objectStore(storeName).getAll();
            r.onsuccess = () => res(r.result || []);
            r.onerror = () => res([]);
          } catch { res([]); }
        });
      const characters = await readAll("characters");
      const snapshots = await readAll("snapshots");
      db.close();
      resolve({ characters, snapshots });
    };
  });
}

export function mountFinalParitySuite({ kernel, ui }) {
  // 1. Tags Chip UI (#c-tags-wrap + #c-tags-input)
  function renderTags(card) {
    const wrap = document.getElementById("c-tags-wrap");
    const inp = document.getElementById("c-tags-input");
    if (!wrap || !inp) return;
    wrap.querySelectorAll(".tag-chip-v2").forEach((n) => n.remove());
    const tags = Array.isArray(card?.data?.tags) ? card.data.tags : [];
    for (const tag of tags) {
      const chip = document.createElement("span");
      chip.className = "tag-chip-v2";
      chip.style.cssText =
        "display:inline-flex;align-items:center;gap:4px;padding:3px 8px;border-radius:99px;background:var(--bg-inset);border:1px solid var(--bd);font-size:12px;color:var(--tx);";
      chip.innerHTML = `<span>${esc(tag)}</span><button type="button" data-action="remove-tag" data-tag="${esc(tag)}" style="background:none;border:none;color:var(--tx3);cursor:pointer;font-size:13px;line-height:1;padding:0 2px;">×</button>`;
      wrap.insertBefore(chip, inp);
    }
  }

  const tagsInput = document.getElementById("c-tags-input");
  if (tagsInput) {
    tagsInput.addEventListener("keydown", async (e) => {
      if (e.key !== "Enter" && e.key !== "," && e.key !== "，") return;
      e.preventDefault();
      const raw = tagsInput.value.replace(/[,，]/g, "").trim();
      if (!raw) return;
      const card = ui.getActiveCard();
      if (!card) return;
      const next = structuredClone(card.data);
      const list = Array.isArray(next.tags) ? next.tags : [];
      if (!list.includes(raw)) {
        list.push(raw);
        next.tags = list;
        const updated = await kernel.cards.commit(card.id, card.rev, next, { reason: "tag-add" });
        ui.setActiveCard(updated);
        renderTags(updated);
      }
      tagsInput.value = "";
    });
  }

  document.addEventListener("click", async (e) => {
    const rmBtn = e.target.closest("[data-action='remove-tag']");
    if (!rmBtn) return;
    const tag = rmBtn.dataset.tag;
    const card = ui.getActiveCard();
    if (!card) return;
    const next = structuredClone(card.data);
    next.tags = (Array.isArray(next.tags) ? next.tags : []).filter((t) => t !== tag);
    const updated = await kernel.cards.commit(card.id, card.rev, next, { reason: "tag-remove" });
    ui.setActiveCard(updated);
    renderTags(updated);
  });

  kernel.events.on("card:committed", async () => {
    const cur = ui.getActiveCard();
    if (cur) renderTags(cur);
  });
  setTimeout(() => renderTags(ui.getActiveCard()), 150);

  // 2. Legacy 1.x Read-Only Migration Card inside #sp-settings
  const spSettings = document.getElementById("sp-settings");
  if (spSettings && !document.getElementById("legacy-migrate-card")) {
    const cardEl = document.createElement("div");
    cardEl.id = "legacy-migrate-card";
    cardEl.className = "card-flat";
    cardEl.style.cssText = "margin-top:10px;padding:12px;display:flex;flex-direction:column;gap:8px;";
    cardEl.innerHTML = `
      <div style="font-size:13px;font-weight:700;">旧版 1.x 数据只读迁移</div>
      <div style="font-size:12px;color:var(--tx2);">检测同源旧版 CharacterWorkshopDB 中的角色卡与快照并安全导入 Canary（绝不修改或删除旧库）。</div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
        <button class="btn btn-p btn-sm" id="btn-legacy-migrate" type="button">检测并迁移旧版数据</button>
        <span id="legacy-migrate-stat" style="font-size:12px;color:var(--tx3);"></span>
      </div>
    `;
    spSettings.appendChild(cardEl);

    cardEl.querySelector("#btn-legacy-migrate").addEventListener("click", async () => {
      const stat = cardEl.querySelector("#legacy-migrate-stat");
      stat.textContent = "正在只读扫描旧版数据库...";
      try {
        const legacyData = await readLegacyBrowserIdb("CharacterWorkshopDB");
        if (!legacyData || (!legacyData.characters.length && !legacyData.snapshots.length)) {
          stat.textContent = "未检测到旧版 1.x 数据";
          ui.toast("未在当前浏览器源检测到旧版 1.x 数据", "info");
          return;
        }
        const report = await migrateLegacyPayload(legacyData, kernel);
        stat.textContent = `已迁移 ${report.migratedCards} 张角色卡、${report.migratedSnapshots} 条快照`;
        ui.toast(`旧版迁移完成：${report.migratedCards} 张角色卡`, "success");
      } catch (err) {
        stat.textContent = `迁移失败：${err.message}`;
        ui.toast(`旧版迁移失败：${err.message}`, "error");
      }
    });
  }

  return { renderTags };
}
