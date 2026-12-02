import { esc } from "../kernel/esc.js";
import { createNaiCache } from "./nai-cache.js";


function fmtSize(n) {
  if (!n) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(2)} MB`;
}

export function mountAvatarSeedGallery({ kernel, ui }) {
  const naiCache = createNaiCache({ kernel, maxUnstarred: 80 });
  if (typeof window !== "undefined") window.CWNaiCache = naiCache;

  let ahModal = null;
  let sdModal = null;
  let filter = "all";
  let searchQ = "";
  let gallery = [];
  let seeds = [];
  let activeObjUrls = [];

  function revokeObjUrls() {
    for (const u of activeObjUrls) URL.revokeObjectURL(u);
    activeObjUrls = [];
  }

  async function loadData() {
    try {
      gallery = await naiCache.list();
      const s = await kernel.kv.get("media", "seed_list");
      if (Array.isArray(s)) seeds = s;
    } catch {}
  }

  async function saveSeeds() {
    await kernel.kv.set("media", "seed_list", seeds);
  }

  function ensureAhModal() {
    if (ahModal) return ahModal;
    ahModal = document.createElement("div");
    ahModal.className = "modal-backdrop";
    ahModal.id = "modal-ah";
    ahModal.setAttribute("role", "dialog");
    ahModal.innerHTML = `
      <div class="modal-box" style="max-width:650px;max-height:88vh;display:flex;flex-direction:column;">
        <div class="modal-header">
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="modal-title">头像画廊 · NAI 本地缓存</span>
            <span id="ah-cache-stat" class="mono" style="font-size:11px;padding:2px 8px;border-radius:99px;background:var(--bg-inset);border:1px solid var(--bd);color:var(--accent);">0 张</span>
          </div>
          <button class="btn btn-o btn-sm" id="ah-close" type="button" data-action="close-modal">关闭</button>
        </div>
        <div class="modal-body" id="ah-body" style="display:flex;flex-direction:column;gap:10px;overflow-y:auto;">
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn btn-p btn-sm" id="ah-save-cur" type="button">收藏当前头像</button>
            <button class="btn btn-o btn-sm" id="ah-import-png" type="button">导入 PNG 入缓存</button>
            <button class="btn btn-o btn-sm" id="ah-prune" type="button">清理未星标缓存</button>
            <input type="file" id="ah-file" accept="image/png,image/webp,image/jpeg" multiple style="display:none;" />
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
            <button class="btn btn-xs" id="ah-f-all" data-ah-f="all" type="button">全部</button>
            <button class="btn btn-xs" id="ah-f-nai" data-ah-f="nai" type="button">NAI 缓存</button>
            <button class="btn btn-xs" id="ah-f-cur" data-ah-f="cur" type="button">当前角色</button>
            <button class="btn btn-xs" id="ah-f-fav" data-ah-f="fav" type="button">仅星标</button>
            <input class="input input-sm" id="ah-search" placeholder="搜 Prompt / Seed / 角色..." style="flex:1;min-width:130px;" />
          </div>
          <div id="ah-grid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(145px,1fr));gap:10px;"></div>
        </div>
      </div>
    `;
    document.body.appendChild(ahModal);

    ahModal.querySelector("#ah-search").addEventListener("input", (e) => {
      searchQ = e.target.value.trim().toLowerCase();
      renderGallery();
    });

    ahModal.querySelector("#ah-file").addEventListener("change", async (e) => {
      const files = [...(e.target.files || [])];
      if (!files.length) return;
      const card = ui.getActiveCard();
      for (const f of files) {
        const buf = new Uint8Array(await f.arrayBuffer());
        await naiCache.put({
          bytes: buf,
          mime: f.type || "image/png",
          cardId: card?.id || "",
          cardName: card?.data?.name || f.name.replace(/\.[^.]+$/, ""),
          source: "nai-cache",
          fav: false,
          params: { prompt: f.name.replace(/\.[^.]+$/, ""), seed: "" },
        });
      }
      e.target.value = "";
      await loadData();
      await renderGallery();
      ui.toast(`已入库 ${files.length} 张图片至本地 CAS 缓存`);
    });

    ahModal.addEventListener("click", async (e) => {
      if (e.target.id === "ah-close") {
        revokeObjUrls();
        return;
      }
      const fBtn = e.target.closest("[data-ah-f]");
      if (fBtn) {
        filter = fBtn.dataset.ahF;
        await renderGallery();
        return;
      }
      if (e.target.id === "ah-import-png") {
        ahModal.querySelector("#ah-file")?.click();
        return;
      }
      if (e.target.id === "ah-prune") {
        const n = await naiCache.pruneUnstarred();
        await loadData();
        await renderGallery();
        ui.toast(`已清理 ${n} 条未星标缓存（星标收藏已保留）`);
        return;
      }
      if (e.target.id === "ah-save-cur") {
        const card = ui.getActiveCard();
        let bytes = null;
        if (card?.avatarHash) {
          const cached = await kernel.kv.get("blobs_cache", card.avatarHash);
          if (Array.isArray(cached)) bytes = new Uint8Array(cached);
        }
        if (!bytes) {
          const img = document.querySelector("#avatar-preview img, #c-avatar-img");
          if (img?.src?.startsWith("data:image")) {
            const bin = atob(img.src.split(",")[1] || "");
            bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          }
        }
        if (!bytes) return ui.toast("当前角色尚未上传或生成图片头像", "err");
        await naiCache.put({
          bytes,
          mime: "image/png",
          cardId: card?.id || "",
          cardName: card?.data?.name || "未命名",
          source: "manual",
          fav: true,
          params: { seed: String(document.getElementById("s-nai-seed")?.value || "") },
        });
        await loadData();
        await renderGallery();
        ui.toast("已将当前头像以 CAS 二进制写入画廊缓存");
        return;
      }
      const actBtn = e.target.closest("[data-ah-act]");
      if (!actBtn) return;
      const id = actBtn.dataset.id;
      const item = gallery.find((x) => x.id === id);
      if (!item) return;
      const act = actBtn.dataset.ahAct;
      if (act === "fav") {
        await naiCache.toggleFav(id);
        await loadData();
        await renderGallery();
      } else if (act === "del") {
        await naiCache.remove(id);
        await loadData();
        await renderGallery();
      } else if (act === "detail") {
        let det = ahModal.querySelector("#ah-detail-overlay");
        if (!det) {
          det = document.createElement("div");
          det.id = "ah-detail-overlay";
          det.style.cssText = "border:1px solid var(--bd);border-radius:var(--r-md);padding:10px 12px;background:var(--bg-inset);display:flex;flex-direction:column;gap:8px;";
          ahModal.querySelector("#ah-body").insertBefore(det, ahModal.querySelector("#ah-grid"));
        }
        const paramRows = [
          ["角色", item.cardName || "未命名"],
          ["模型", item.model || "-"],
          ["尺寸", item.width && item.height ? `${item.width}×${item.height}` : "-"],
          ["步数 / Scale", `${item.steps || "-"} / ${item.scale || "-"}`],
          ["Seed", item.seed || "随机"],
          ["缓存命中", `${item.hits || 0} 次 · ${fmtSize(item.size)}`],
        ].map(([k, v]) => `<div style="display:flex;justify-content:space-between;font-size:12px;"><span style="color:var(--tx3);">${k}</span><span class="mono">${esc(v)}</span></div>`).join("");
        det.innerHTML = `
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong style="font-size:13px;">生成参数详情</strong>
            <button class="btn btn-o btn-xs" type="button" id="ah-det-close">收起</button>
          </div>
          ${paramRows}
          ${item.prompt ? `<div class="mono" style="font-size:11px;padding:6px 8px;border-radius:6px;background:var(--bg-card);border:1px solid var(--bd);word-break:break-word;">${esc(item.prompt)}</div>` : ""}
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn btn-p btn-xs" type="button" data-ah-act="regen" data-id="${esc(item.id)}">原参数重绘</button>
            <button class="btn btn-o btn-xs" type="button" data-ah-act="copy-param" data-id="${esc(item.id)}">复制参数</button>
            ${item.seed ? `<button class="btn btn-o btn-xs" type="button" data-ah-act="save-seed" data-id="${esc(item.id)}">收藏 Seed</button>` : ""}
          </div>`;
        det.querySelector("#ah-det-close").onclick = () => det.remove();
      } else if (act === "copy-param") {
        const txt = `Model: ${item.model || "-"}\nSize: ${item.width || 832}x${item.height || 1216}\nSteps: ${item.steps || 28}\nScale: ${item.scale || 6}\nSeed: ${item.seed || "-"}\nPrompt: ${item.prompt || ""}`;
        await navigator.clipboard?.writeText(txt).catch(() => {});
        ui.toast("已复制完整 NAI 生成参数");
      } else if (act === "regen") {
        if (!item.prompt) return ui.toast("该图片无 Prompt 记录，无法重绘", "err");
        if (item.seed && document.getElementById("s-nai-seed")) document.getElementById("s-nai-seed").value = item.seed;
        ahModal.classList.remove("open");
        if (window.CWNaiDriver?.generateNaiAvatar) await window.CWNaiDriver.generateNaiAvatar(item.prompt);
      } else if (act === "save-seed") {
        if (!item.seed) return;
        if (!seeds.some((s) => s.seed === item.seed)) {
          seeds.unshift({ id: `sd_${Date.now()}`, seed: item.seed, note: item.cardName || "来自画廊", createdAt: Date.now() });
          await saveSeeds();
        }
        ui.toast(`已收藏 Seed ${item.seed} 到管理器`);
      } else if (act === "copy-p") {
        const txt = [item.prompt, item.seed ? `Seed: ${item.seed}` : ""].filter(Boolean).join("\n");
        await navigator.clipboard?.writeText(txt || "(无提示词元数据)").catch(() => {});
        ui.toast("已复制 Prompt / Seed");
      } else if (act === "dl") {
        const bytes = await naiCache.readBytes(item);
        if (!bytes) return ui.toast("缓存二进制已失效", "err");
        const url = URL.createObjectURL(new Blob([bytes], { type: item.mime || "image/png" }));
        const a = document.createElement("a");
        a.href = url;
        a.download = `${item.cardName || "nai"}-${item.seed || item.id}.png`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } else if (act === "apply") {
        const card = ui.getActiveCard();
        const bytes = await naiCache.readBytes(item);
        if (!card || !bytes) return ui.toast("无法读取缓存图片", "err");
        const res = await kernel.cards.setAvatar(card.id, card.rev, bytes, item.mime || "image/png");
        // Native binary Blob is already persisted via kernel.cards.setAvatar -> kernel.blobs.put
        ui.setActiveCard(res.card);
        ui.toast("已从本地缓存应用为当前头像");
      }
    });

    return ahModal;
  }

  async function renderGallery() {
    revokeObjUrls();
    const curId = ui.getActiveCard()?.id;
    const totalBytes = gallery.reduce((s, x) => s + Number(x.size || 0), 0);
    const statEl = ahModal.querySelector("#ah-cache-stat");
    if (statEl) statEl.textContent = `${gallery.length} 张 · ${fmtSize(totalBytes)}`;

    ahModal.querySelectorAll("[data-ah-f]").forEach((b) => {
      const on = b.dataset.ahF === filter;
      b.classList.toggle("btn-p", on);
      b.classList.toggle("btn-o", !on);
    });

    const list = gallery.filter((x) => {
      if (filter === "nai" && x.source !== "nai-cache") return false;
      if (filter === "cur" && x.cardId !== curId) return false;
      if (filter === "fav" && !x.fav) return false;
      if (searchQ) {
        const hay = `${x.cardName || ""} ${x.prompt || ""} ${x.seed || ""} ${x.model || ""}`.toLowerCase();
        if (!hay.includes(searchQ)) return false;
      }
      return true;
    });

    const grid = ahModal.querySelector("#ah-grid");
    if (!list.length) {
      grid.innerHTML = `<div style="grid-column:1/-1;padding:20px;text-align:center;color:var(--tx3);font-size:13px;">画廊暂无匹配图片。NAI 生图后会自动写入本地 CAS 缓存，同 Prompt + Seed 命中直接 0 额度秒出。</div>`;
      return;
    }

    const cards = [];
    for (const it of list) {
      const bytes = await naiCache.readBytes(it);
      let imgSrc = (typeof it.dataUrl === "string" && /^data:image\//i.test(it.dataUrl)) ? it.dataUrl : "";
      if (bytes) {
        imgSrc = URL.createObjectURL(new Blob([bytes], { type: it.mime || "image/png" }));
        activeObjUrls.push(imgSrc);
      }
      const badge = it.source === "nai-cache" ? `NAI${it.hits ? ` · 命中${it.hits}` : ""}` : "收藏";
      cards.push(`
        <div style="border:1px solid var(--bd);border-radius:var(--r-md);overflow:hidden;background:var(--bg-card);display:flex;flex-direction:column;">
          <div style="position:relative;">
            <img src="${esc(imgSrc)}" alt="${esc(it.cardName)}" style="width:100%;aspect-ratio:3/4;object-fit:cover;background:var(--bg-inset);display:block;" />
            <span style="position:absolute;top:6px;left:6px;font-size:10px;padding:1px 6px;border-radius:99px;background:rgba(15,23,42,0.72);color:#fff;">${esc(badge)}</span>
            ${it.size ? `<span class="mono" style="position:absolute;bottom:6px;right:6px;font-size:10px;padding:1px 5px;border-radius:6px;background:rgba(15,23,42,0.68);color:#fff;">${fmtSize(it.size)}</span>` : ""}
          </div>
          <div style="padding:6px 8px;display:flex;flex-direction:column;gap:4px;">
            <div style="font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(it.cardName || "未命名")}</div>
            ${it.seed ? `<div class="mono" style="font-size:10px;color:var(--tx3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">Seed: ${esc(it.seed)}</div>` : ""}
            ${it.prompt ? `<div style="font-size:10px;color:var(--tx2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(it.prompt)}</div>` : ""}
            <div style="display:flex;gap:3px;flex-wrap:wrap;margin-top:2px;">
              <button class="btn btn-p btn-xs" type="button" data-ah-act="apply" data-id="${esc(it.id)}" style="flex:1;">设为头像</button>
              <button class="btn btn-o btn-xs" type="button" data-ah-act="fav" data-id="${esc(it.id)}">${it.fav ? "★" : "☆"}</button>
              <button class="btn btn-o btn-xs" type="button" data-ah-act="detail" data-id="${esc(it.id)}" title="查看参数/重绘">详</button><button class="btn btn-o btn-xs" type="button" data-ah-act="copy-p" data-id="${esc(it.id)}" title="复制提示词/Seed">词</button>
              <button class="btn btn-o btn-xs" type="button" data-ah-act="dl" data-id="${esc(it.id)}" title="下载原图">下</button>
              <button class="btn btn-o btn-xs" type="button" data-ah-act="del" data-id="${esc(it.id)}" style="color:var(--err);">删</button>
            </div>
          </div>
        </div>`);
    }
    grid.innerHTML = cards.join("");
  }

  function ensureSdModal() {
    if (sdModal) return sdModal;
    sdModal = document.createElement("div");
    sdModal.className = "modal-backdrop";
    sdModal.id = "modal-sd";
    sdModal.setAttribute("role", "dialog");
    sdModal.innerHTML = `
      <div class="modal-box" style="max-width:520px;max-height:82vh;display:flex;flex-direction:column;">
        <div class="modal-header">
          <div class="modal-title">Seed 管理器</div>
          <button class="btn btn-o btn-sm" id="sd-close" type="button" data-action="close-modal">关闭</button>
        </div>
        <div class="modal-body" id="sd-body" style="display:flex;flex-direction:column;gap:10px;overflow-y:auto;">
          <div style="display:flex;gap:6px;">
            <input class="input mono" id="sd-new-val" placeholder="输入 Seed 数值..." style="flex:1;" />
            <input class="input" id="sd-new-note" placeholder="备注（如画风）" style="flex:1;" />
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn btn-p btn-sm" id="sd-add-cur" type="button">收藏 Seed</button>
            <button class="btn btn-o btn-sm" id="sd-gen-rand" type="button">生成随机 Seed</button>
          </div>
          <div id="sd-list" style="display:flex;flex-direction:column;gap:6px;"></div>
        </div>
      </div>
    `;
    document.body.appendChild(sdModal);

    sdModal.querySelector("#sd-gen-rand").addEventListener("click", () => {
      sdModal.querySelector("#sd-new-val").value = String(Math.floor(Math.random() * 4294967295));
    });
    sdModal.querySelector("#sd-add-cur").addEventListener("click", async () => {
      const val = sdModal.querySelector("#sd-new-val").value.trim();
      const note = sdModal.querySelector("#sd-new-note").value.trim() || "常用 Seed";
      if (!val) return ui.toast("请输入或随机生成一个 Seed", "err");
      seeds.unshift({ id: `sd_${Date.now()}`, seed: val, note, createdAt: Date.now() });
      await saveSeeds();
      sdModal.querySelector("#sd-new-val").value = "";
      sdModal.querySelector("#sd-new-note").value = "";
      renderSeeds();
      ui.toast("已收藏 Seed");
    });

    sdModal.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-sd-act]");
      if (!btn) return;
      const item = seeds.find((x) => x.id === btn.dataset.id);
      if (!item) return;
      if (btn.dataset.sdAct === "use") {
        const inp = document.getElementById("s-nai-seed");
        if (inp) { inp.value = item.seed; inp.dispatchEvent(new Event("input", { bubbles: true })); }
        sdModal.classList.remove("open");
        ui.toast(`已将 Seed ${item.seed} 写入生图配置`);
      } else if (btn.dataset.sdAct === "copy") {
        await navigator.clipboard?.writeText(item.seed).catch(() => {});
        ui.toast(`已复制 Seed: ${item.seed}`);
      } else if (btn.dataset.sdAct === "del") {
        seeds = seeds.filter((x) => x.id !== item.id);
        await saveSeeds();
        renderSeeds();
      }
    });

    return sdModal;
  }

  function renderSeeds() {
    const box = sdModal.querySelector("#sd-list");
    if (!seeds.length) {
      box.innerHTML = `<div style="padding:14px;text-align:center;color:var(--tx3);font-size:12px;">暂无收藏 Seed</div>`;
      return;
    }
    box.innerHTML = seeds
      .map(
        (s) => `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-card);">
          <div>
            <strong class="mono" style="font-size:13px;">${esc(s.seed)}</strong>
            <span style="font-size:12px;color:var(--tx2);margin-left:8px;">${esc(s.note)}</span>
          </div>
          <div style="display:flex;gap:4px;">
            <button class="btn btn-p btn-xs" type="button" data-sd-act="use" data-id="${esc(s.id)}">使用</button><button class="btn btn-o btn-xs" type="button" data-sd-act="copy" data-id="${esc(s.id)}">复制</button>
            <button class="btn btn-o btn-xs" type="button" data-sd-act="del" data-id="${esc(s.id)}" style="color:var(--err);">删</button>
          </div>
        </div>`
      )
      .join("");
  }

  const basicPane = document.getElementById("pane-basic");
  if (basicPane && !document.getElementById("ah-btn")) {
    const bar = document.createElement("div");
    bar.style.cssText = "display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap;";
    bar.innerHTML = `<button type="button" id="ah-btn" class="btn btn-o btn-sm">头像画廊</button><button type="button" id="sd-open-btn" class="btn btn-o btn-sm">Seed 管理器</button>`;
    basicPane.insertBefore(bar, basicPane.firstChild);
    bar.querySelector("#ah-btn").addEventListener("click", async () => {
      ensureAhModal();
      await loadData();
      await renderGallery();
      ahModal.classList.add("open");
    });
    bar.querySelector("#sd-open-btn").addEventListener("click", async () => {
      ensureSdModal();
      await loadData();
      renderSeeds();
      sdModal.classList.add("open");
    });
  }

  return naiCache;
}
