import { esc } from "../kernel/esc.js";
import { buildNaiTagExtractSystemPrompt } from "../kernel/rphub-prompts.js";

export function getNaiBaseUrl(token) {
  const t = String(token || "").trim();
  if (t.toUpperCase().startsWith("STA1N")) return "https://nai.sta1n.cn";
  return "https://std.loliyc.com";
}

function clampNaiSteps(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 1) return 28;
  return Math.min(28, Math.max(1, Math.round(n)));
}

export function mountNaiImageDriver({ kernel, ui, naiCache }) {
  let naiMode = "canary";
  let lastDebugLog = [];
  let generating = false;

  function logDebug(stage, detail = {}) {
    const entry = { t: new Date().toLocaleTimeString("zh-CN", { hour12: false }), stage, ...detail };
    lastDebugLog.unshift(entry);
    if (lastDebugLog.length > 40) lastDebugLog.pop();
    const stEl = document.getElementById("s-img-dbg-stage");
    const bdEl = document.getElementById("s-img-dbg-body");
    if (stEl) stEl.textContent = stage;
    if (bdEl) bdEl.textContent = JSON.stringify(lastDebugLog.slice(0, 8), null, 2);
  }

  function setQueueStatus(text) {
    const el = document.getElementById("avatar-queue-status");
    if (el) el.textContent = text || "头像生成中...";
  }

  function setLoading(on) {
    const el = document.getElementById("avatar-loading");
    if (el) el.classList.toggle("hidden", !on);
  }

  async function getNaiToken() {
    const domVal = document.getElementById("s-img-key")?.value?.trim();
    if (domVal) return domVal;
    const secs = (await kernel.kv.get("secrets", "keys")) || {};
    return String((naiMode === "rphub" ? secs.imgKeyRphub : secs.imgKey) || secs.imgKey || "").trim();
  }

  function readNaiParams(promptText) {
    const size = document.getElementById("s-nai-size")?.value || "竖图";
    const width = Number(document.getElementById("s-nai-w")?.value || 832);
    const height = Number(document.getElementById("s-nai-h")?.value || 1216);
    return {
      mode: naiMode,
      model: document.getElementById("s-nai-model")?.value || "nai-diffusion-4-5-full",
      prompt: String(promptText || "").trim(),
      negativePrompt: document.getElementById("s-nai-neg")?.value || "",
      size,
      width,
      height,
      steps: clampNaiSteps(document.getElementById("s-nai-steps")?.value || 28),
      scale: Number(document.getElementById("s-nai-scale")?.value || 6),
      cfg: Number(document.getElementById("s-nai-cfg")?.value || 0),
      sampler: document.getElementById("s-nai-sampler")?.value || "k_dpmpp_2m_sde",
      artist: document.getElementById("s-prof-artist")?.value || "",
      noise_schedule: document.getElementById("s-nai-noise")?.value || "karras",
      seed: String(document.getElementById("s-nai-seed")?.value || "").trim(),
      nocache: Number(document.getElementById("s-nai-nc")?.value || 0),
    };
  }

  function buildGenerateUrl(token, params) {
    const ps = {
      tag: params.prompt,
      token,
      model: params.model,
      artist: params.artist || "",
      size: params.size === "custom" ? `${params.width}x${params.height}` : params.size,
      steps: params.steps,
      scale: params.scale,
      cfg: params.cfg,
      sampler: params.sampler,
      negative: params.negativePrompt,
      nocache: params.nocache,
      noise_schedule: params.noise_schedule,
    };
    if (params.seed) ps.seed = params.seed;
    const qs = Object.entries(ps)
      .filter(([, v]) => v !== "" && v !== null && v !== undefined)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join("&");
    return `${getNaiBaseUrl(token)}/generate?${qs}`;
  }

  async function applyAvatarBytes(card, bytes, mime = "image/png") {
    const res = await kernel.cards.setAvatar(card.id, card.rev, bytes, mime);
    // Native binary Blob is already persisted via kernel.cards.setAvatar -> kernel.blobs.put
    ui.setActiveCard(res.card);
    return res;
  }

  async function generateNaiAvatar(promptText) {
    const tag = String(promptText || "").trim();
    const card = ui.getActiveCard();
    if (!card || !tag) return null;
    if (generating) {
      ui.toast("正在生图中，请稍候", "info");
      return null;
    }

    const params = readNaiParams(tag);
    generating = true;
    setLoading(true);
    try {
      // 1. Check local CAS cache FIRST (0 Anlas / 0 network call on fixed-seed hit!)
      if (!params.nocache && naiCache) {
        setQueueStatus("检查本地 NAI 缓存...");
        const hit = await naiCache.lookup(params);
        if (hit?.bytes) {
          logDebug("cache-hit", { hash: hit.item.blobHash, hits: hit.item.hits, seed: params.seed });
          await applyAvatarBytes(card, hit.bytes, hit.item.mime || "image/png");
          ui.toast("⚡ 命中本地 NAI 缓存（0 额度秒出）", "success");
          return hit;
        }
      }

      // 2. Cache miss -> real NAI gateway fetch
      const token = await getNaiToken();
      if (!token) {
        ui.toast("请先在「工坊设置 → 生图配置」填写生图密钥", "error");
        return null;
      }

      const url = buildGenerateUrl(token, params);
      logDebug("fetch-start", { mode: naiMode, model: params.model, seed: params.seed || "random" });
      setQueueStatus("生图请求已提交，排队生成中...");

      let resp = null;
      if (naiMode === "rphub" && token.toUpperCase().startsWith("STA1N")) {
        try {
          setQueueStatus("RP-Hub 流式生图排队中...");
          const sr = await fetch(`${getNaiBaseUrl(token)}/v1/chat/completions`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: JSON.stringify({
              model: `[2K]${params.model}:${params.sampler}`,
              stream: false,
              messages: [{ role: "user", content: params.prompt }],
              nai: { size: params.size, scale: params.scale, cfg: params.cfg, negative: params.negativePrompt, sampler: params.sampler },
            }),
          });
          if (sr.ok) {
            const sd = await sr.json().catch(() => null);
            const content = String(sd?.choices?.[0]?.message?.content || "");
            const imgUrlM = content.match(/https?:\/\/[^\s)"'<>]+\.(?:png|jpg|jpeg|webp)(?:\?[^\s)"'<>]*)?/i);
            if (imgUrlM) {
              setQueueStatus("RP-Hub 已出图，正在拉取并写入本地缓存...");
              resp = await fetch(imgUrlM[0], { cache: "no-store" });
            }
          }
        } catch {}
        if (!resp || !resp.ok) {
          setQueueStatus("RP-Hub 流式通道异常，自动降级 GET 直连生图...");
          resp = await fetch(url, { cache: "no-store" });
        }
      } else {
        resp = await fetch(url, { cache: "no-store" });
      }
      if (!resp.ok) {
        const errTxt = await resp.text().catch(() => resp.statusText);
        logDebug("fetch-error", { status: resp.status, detail: errTxt.slice(0, 140) });
        throw new Error(`NAI 生图失败 (${resp.status}): ${errTxt.slice(0, 80)}`);
      }

      setQueueStatus("图片已返回，正在写入本地 CAS 缓存...");
      const ct = resp.headers.get("content-type") || "image/png";
      const bytes = new Uint8Array(await resp.arrayBuffer());
      if (!bytes.byteLength) throw new Error("返回图片为空");

      // 3. Auto-save into local CAS Gallery Cache + set as active avatar
      if (naiCache) {
        await naiCache.put({
          bytes,
          mime: ct.includes("image/") ? ct.split(";")[0] : "image/png",
          cardId: card.id,
          cardName: card.data.name || "未命名",
          source: "nai-cache",
          fav: false,
          params,
        });
      }
      await applyAvatarBytes(card, bytes, ct.includes("image/") ? ct.split(";")[0] : "image/png");
      logDebug("done", { size: bytes.byteLength, cached: true });
      ui.toast("头像生成完成并已写入画廊本地缓存", "success");
      return { hit: false, bytes };
    } catch (err) {
      logDebug("error", { message: err.message });
      ui.toast(err.message || "生图失败", "error");
      return null;
    } finally {
      generating = false;
      setLoading(false);
    }
  }

  async function extractAndGenerate() {
    const card = ui.getActiveCard();
    if (!card) return;
    const targetCardId = card.id;
    const samePromptMode = !!document.getElementById("s-same-prompt")?.checked;
    const prevPrompt = String(card.data.extensions?.cw_avatar_prompt || "").trim();

    if (samePromptMode && prevPrompt) {
      const tags = prevPrompt.split(",").map((s) => s.trim()).filter(Boolean);
      if (tags.length >= 2) {
        const idx = Math.floor(Math.random() * (tags.length - 1));
        [tags[idx], tags[idx + 1]] = [tags[idx + 1], tags[idx]];
        const shuffled = tags.join(", ");
        const next = structuredClone(card.data);
        next.extensions = next.extensions || {};
        next.extensions.cw_avatar_prompt = shuffled;
        const updated = await kernel.cards.commit(card.id, card.rev, next, { reason: "avatar-prompt-reroll", skipSnapshot: true });
        ui.setActiveCard(updated);
        await generateNaiAvatar(shuffled);
        return;
      }
    }

    try {
      setLoading(true);
      setQueueStatus("正在调用 AI 提取生图关键词...");
      const exts = (await kernel.kv.get("presets", "ext_prompts")) || [];
      const sys = buildNaiTagExtractSystemPrompt(exts.find((p) => p.enabled)?.content || "");
      const resp = await kernel.ai.invoke({
        stream: false,
        messages: [
          { role: "system", content: sys },
          { role: "user", content: `${card.data.name || ""}\n${card.data.description || ""}\n${card.data.personality || ""}`.slice(0, 1200) },
        ],
      });
      const tags = String(resp.output || resp.text || "").replace(/^```[\w-]*\s*/i, "").replace(/\s*```$/i, "").replace(/\r?\n/g, ", ").trim();
      if (!tags) throw new Error("未提取到有效生图关键词");
      const cur = await kernel.cards.read(targetCardId);
      if (!cur) { setLoading(false); return; }
      const next = structuredClone(cur.data);
      next.extensions = next.extensions || {};
      next.extensions.cw_avatar_prompt = tags;
      const updated = await kernel.cards.commit(cur.id, cur.rev, next, { reason: "avatar-prompt-extract", skipSnapshot: true });
      if (ui.getActiveCard()?.id === targetCardId) ui.setActiveCard(updated);
      logDebug("extract-ok", { tags: tags.slice(0, 120) });
      setLoading(false);
      if (ui.getActiveCard()?.id === targetCardId) await generateNaiAvatar(tags);
      else ui.toast("已为原角色保存生图关键词（当前已切换至其他角色，已取消跨卡生图）", "info");
    } catch (err) {
      setLoading(false);
      logDebug("extract-error", { message: err.message });
      ui.toast(`关键词提取失败：${err.message}`, "error");
    }
  }

  async function checkKeyBalance() {
    const skey = await getNaiToken();
    if (!skey) return ui.toast("请先输入生图密钥", "error");
    const info = document.getElementById("s-key-info");
    try {
      const r = await fetch(`${getNaiBaseUrl(skey)}/api/api/getUser`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toUserId: skey }),
      });
      const d = await r.json();
      if (d.status === "ok" && info) {
        info.classList.remove("hidden");
        info.innerHTML =
          d.type === "std"
            ? `<div style="font-size:13px"><b>余额: </b>${esc(d.data?.value)} / ${esc(d.data?.total)}<br><b>描述: </b>${esc(d.data?.desc || "")}</div>`
            : `<div style="font-size:13px"><b>渠道: </b>NovelAI<br><b>点数: </b>${esc(d.data?.value)}<br><b>到期: </b>${esc(d.data?.end_date || "")}</div>`;
        logDebug("check-key-ok", { type: d.type, value: d.data?.value });
        ui.toast("密钥余额查询成功", "success");
      } else {
        throw new Error(d.data || "查询失败");
      }
    } catch (err) {
      logDebug("check-key-error", { message: err.message });
      ui.toast(`查询失败：${err.message}`, "error");
    }
  }

  async function mergeTokenBalance() {
    const targetToken = document.getElementById("s-merge-target")?.value?.trim();
    const sourceToken = document.getElementById("s-merge-source")?.value?.trim();
    const btn = document.getElementById("s-merge-btn");
    const resEl = document.getElementById("s-merge-result");
    if (!targetToken || !sourceToken) return ui.toast("请填写保留额度密钥与被融合密钥", "error");
    if (targetToken === sourceToken) return ui.toast("两个密钥不能相同", "error");
    if (btn) { btn.disabled = true; btn.textContent = "融合中..."; }
    try {
      const isSta1n = targetToken.toUpperCase().startsWith("STA1N");
      if (isSta1n) {
        const r = await fetch(`${getNaiBaseUrl(targetToken)}/api/me/merge`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: sourceToken, targetToken }),
        });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || d.message || "融合失败");
        if (document.getElementById("s-merge-source")) document.getElementById("s-merge-source").value = "";
        if (resEl) { resEl.classList.remove("hidden"); resEl.textContent = `已融合 ${d.amount || 0} 点额度`; }
        const ik = document.getElementById("s-img-key"); if (ik && !ik.value.trim()) ik.value = targetToken;
        ui.toast(`已融合 ${d.amount || 0} 点额度`, "success");
      } else {
        const r2 = await fetch("https://std.loliyc.com/api/api/combine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: targetToken, from: sourceToken }),
        });
        const d2 = await r2.json();
        if (d2.status !== "ok") throw new Error(d2.data || "STD 融合失败");
        if (document.getElementById("s-merge-source")) document.getElementById("s-merge-source").value = "";
        if (resEl) { resEl.classList.remove("hidden"); resEl.textContent = "STD 密钥融合成功"; }
        ui.toast("STD 密钥融合成功", "success");
      }
    } catch (err) {
      ui.toast(err.message || "融合失败", "error");
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = "确认融合"; }
    }
  }

  document.addEventListener("click", async (e) => {
    const actEl = e.target.closest("[data-action]");
    if (!actEl) return;
    const act = actEl.dataset.action;
    if (act === "set-nai-mode") {
      naiMode = actEl.dataset.val || "canary";
      await kernel.kv.set("image", "nai_mode", naiMode);
      const c = document.getElementById("s-nai-mode-canary");
      const r = document.getElementById("s-nai-mode-rphub");
      if (c) { c.classList.toggle("btn-p", naiMode === "canary"); c.classList.toggle("btn-o", naiMode !== "canary"); }
      if (r) { r.classList.toggle("btn-p", naiMode === "rphub"); r.classList.toggle("btn-o", naiMode !== "rphub"); }
      ui.toast(`生图模式已切换为 ${naiMode === "rphub" ? "RP-Hub" : "Canary"}`, "info");
    } else if (act === "check-key") {
      await checkKeyBalance();
    } else if (act === "merge-confirm") {
      await mergeTokenBalance();
    } else if (act === "extract-avatar") {
      await extractAndGenerate();
    } else if (act === "copy-img-debug") {
      await navigator.clipboard?.writeText(JSON.stringify(lastDebugLog, null, 2)).catch(() => {});
      ui.toast("已复制生图调试日志", "success");
    }
  });

  if (typeof window !== "undefined") {
    window.CWNaiDriver = Object.freeze({ generateNaiAvatar, extractAndGenerate, checkKeyBalance, mergeTokenBalance });
  }
  return { generateNaiAvatar, extractAndGenerate, checkKeyBalance, mergeTokenBalance };
}
