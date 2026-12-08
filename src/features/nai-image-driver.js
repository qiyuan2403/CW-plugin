import { esc } from "../kernel/esc.js";
import { effect } from "../runtime/signal.js";
import { buildNaiTagExtractSystemPrompt } from "../kernel/rphub-prompts.js";
import { sanitizeApiKey } from "../runtime/ai-driver.js";

export const isSta1nToken = (token) => String(token || "").trim().toUpperCase().startsWith("STA1N");
export const getNaiBaseUrl = (token) => (isSta1nToken(token) ? "https://nai.sta1n.cn" : "https://std.loliyc.com");
const clampNaiSteps = (v) => { const n = Number(v); return !Number.isFinite(n) || n < 1 ? 28 : Math.min(28, Math.max(1, Math.round(n))); };

export const NAI_CONFIG_DOM_FIELDS = [
  ["s-nai-model", "model", "nai-diffusion-4-5-full"],
  ["s-nai-size", "size", "竖图"],
  ["s-nai-w", "width", "832"],
  ["s-nai-h", "height", "1216"],
  ["s-nai-steps", "steps", "28"],
  ["s-nai-scale", "scale", "6"],
  ["s-nai-cfg", "cfg", "0"],
  ["s-nai-sampler", "sampler", "k_dpmpp_2m_sde"],
  ["s-nai-noise", "noise_schedule", "karras"],
  ["s-nai-neg", "neg", ""],
  ["s-nai-seed", "seed", ""],
  ["s-nai-nc", "nocache", "0"],
];

export function buildNaiGenerateRequest(token, params, customEndpointTemplate = "") {
  const cleanToken = String(token || "").trim();
  const sizeVal = params.size === "custom" ? `${params.width}x${params.height}` : params.size;
  const tpl = String(customEndpointTemplate || "").trim();
  if (tpl && tpl.includes("{prompt}")) {
    const url = tpl.replace(/\{prompt\}/g, encodeURIComponent(params.prompt || ""));
    return {
      kind: "custom-get",
      url,
      init: {
        method: "GET",
        cache: "no-store",
        headers: cleanToken ? { Authorization: `Bearer ${cleanToken}` } : {},
      },
    };
  }
  const baseBody = {
    tag: params.prompt,
    model: params.model,
    artist: params.artist || "",
    size: sizeVal,
    steps: params.steps,
    scale: params.scale,
    cfg: params.cfg,
    sampler: params.sampler,
    negative: params.negativePrompt,
    nocache: params.nocache,
    noise_schedule: params.noise_schedule,
    ...(params.seed ? { seed: params.seed } : {}),
  };
  if (isSta1nToken(cleanToken)) {
    return {
      kind: "sta1n-job",
      url: `${getNaiBaseUrl(cleanToken)}/api/jobs`,
      init: {
        method: "POST",
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cleanToken}`,
        },
        body: JSON.stringify(baseBody),
      },
    };
  }
  return {
    kind: "std-post",
    url: `${getNaiBaseUrl(cleanToken)}/generate`,
    init: {
      method: "POST",
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        ...(cleanToken ? { Token: cleanToken } : {}),
      },
      body: JSON.stringify({
        ...baseBody,
        ...(cleanToken ? { token: cleanToken } : {}),
      }),
    },
  };
}

async function assertValidImageResponse(resp) {
  if (!resp || !resp.ok) {
    const errTxt = await resp?.text?.().catch(() => resp?.statusText || "unknown") || "unknown";
    throw new Error(`NAI 生图失败 (${resp?.status ?? 0}): ${errTxt.slice(0, 120)}`);
  }
  if (resp.headers?.get?.("x-error") === "1") {
    const errTxt = await resp.text?.().catch(() => "") || "server x-error";
    throw new Error(`NAI 生图服务端报错: ${errTxt.replace(/<[^>]+>/g, " ").trim().slice(0, 120)}`);
  }
  const ct = String(resp.headers?.get?.("content-type") || "image/png").toLowerCase();
  if (ct.includes("application/json")) {
    const d = await resp.json?.().catch(() => null);
    const reason = d?.error || d?.detail || d?.data || d?.message || "返回了非图片 JSON 响应";
    throw new Error(`NAI 生图失败: ${typeof reason === "string" ? reason : JSON.stringify(reason).slice(0, 120)}`);
  }
  if (ct.includes("image/svg+xml")) {
    const errTxt = await resp.text?.().catch(() => "") || "";
    throw new Error(`NAI 返回了错误占位 SVG: ${errTxt.replace(/<[^>]+>/g, " ").trim().slice(0, 120)}`);
  }
  const bytes = new Uint8Array(await resp.arrayBuffer());
  if (!bytes.byteLength) throw new Error("返回图片为空");
  const mime = ct.includes("image/") ? ct.split(";")[0].trim() : "image/png";
  return { bytes, mime };
}

export async function executeNaiGeneration({
  token,
  params,
  customEndpointTemplate = "",
  fetchImpl = fetch,
  onStatus = () => {},
  _pollMs = 300,
  _maxPolls = 400,
} = {}) {
  const cleanToken = String(token || "").trim();
  const genReq = buildNaiGenerateRequest(cleanToken, params, customEndpointTemplate);
  if (genReq.kind === "sta1n-job") {
    const baseUrl = getNaiBaseUrl(cleanToken);
    const authHeaders = { Authorization: `Bearer ${cleanToken}` };
    const createResp = await fetchImpl(genReq.url, genReq.init);
    if (!createResp.ok) {
      const errTxt = await createResp.text().catch(() => createResp.statusText);
      throw new Error(`NAI 任务提交失败 (${createResp.status}): ${errTxt.slice(0, 120)}`);
    }
    let job = await createResp.json().catch(() => null);
    if (!job?.id) {
      throw new Error(job?.error || job?.detail || job?.message || "NAI 任务提交失败：未返回任务 ID");
    }
    for (let attempt = 0; attempt < _maxPolls && job.status !== "done"; attempt++) {
      if (job.status === "failed" || job.status === "error" || job.status === "cancelled") {
        throw new Error(job.error || job.message || "生图失败");
      }
      onStatus(
        job.queuePosition
          ? `排队中 · 第 ${job.queuePosition} 个`
          : `生成中 ${Math.round(job.generationProgress?.percent || 0)}%`
      );
      if (_pollMs > 0) await new Promise((r) => setTimeout(r, _pollMs));
      const pollResp = await fetchImpl(`${baseUrl}/api/jobs/${encodeURIComponent(job.id)}`, {
        headers: authHeaders,
        cache: "no-store",
      });
      if (!pollResp.ok) {
        const errTxt = await pollResp.text().catch(() => pollResp.statusText);
        throw new Error(`NAI 任务查询失败 (${pollResp.status}): ${errTxt.slice(0, 120)}`);
      }
      job = await pollResp.json().catch(() => null);
      if (!job) throw new Error("NAI 任务轮询返回无效 JSON");
    }
    if (job.status === "failed" || job.status === "error" || job.status === "cancelled") {
      throw new Error(job.error || job.message || "生图失败");
    }
    if (job.status !== "done") throw new Error("NAI 生图任务超时，请稍后重试");
    onStatus("图片已生成，正在拉取成图...");
    const contentUrl = job.imageUrl
      ? new URL(job.imageUrl, baseUrl).href
      : `${baseUrl}/api/jobs/${encodeURIComponent(job.id)}/content`;
    const imgResp = await fetchImpl(contentUrl, { headers: authHeaders, cache: "no-store" });
    return assertValidImageResponse(imgResp);
  }
  const resp = await fetchImpl(genReq.url, genReq.init);
  return assertValidImageResponse(resp);
}

const NAI_RPHUB_IMAGE_STYLES = [
  ["vertical", "RP-Hub · 韩漫小清新风", "masterpiece, best quality,[[[artist:dishwasher1910]]], {{yd_(orange_maru)}}, [artist:ciloranko], [artist:sho_(sho_lwlw)], [ningen mame], soft lighting,year 2024"],
  ["comicDoujin", "RP-Hub · 动漫同人风", "masterpiece, best quality, very aesthetic, modern Japanese anime, official anime art, anime key visual, anime screencap, soft cel shading, soft anime coloring, smooth color transitions, natural skin tones, restrained color palette, slightly desaturated, muted colors, soft ambient lighting, gentle contrast, subtle gradients, subtle bloom, detailed anime background"],
  ["r18", "RP-Hub · 2.5D唯美风", "0.9::misaka_12003-gou ::, dino_(dinoartforame), wanke, liduke, year 2025, realistic, 4k, -2::green ::, textless version, The image is highly intricate finished drawn. Only the character's face is in anime style, but their body is in realistic style. 1.35::A highly finished photo-style artwork that has lively color, graphic texture, realistic skin surface, and lifelike flesh with little obliques::. 1.63::photorealistic::, 1.63::photo(medium)::, 20::best quality, absurdres, very aesthetic, detailed, masterpiece::,, very aesthetic, masterpiece, no text,"],
  ["anime", "RP-Hub · 日系厚涂风", "1.4::asanagi::,{{{{{artist:asanagi}}}}},1.2::xiaoluo_xl::,1.3::Artist: misaka_12003-gou::,1.2::Artist:shexyo::,0.7::Artist:b.sa_(bbbs)::,1::Artist:qiandaiyiyu::,1.05::artist:natedecock::,1.05::artist:kunaboto::,0.75::artist:kandata_nijou::,1.05::artist:zer0.zer0 ::,1.05::artist:jasony::,0.75::misaka_12003-gou ::, dino_(dinoartforame), wanke, liduke, year 2025, realistic, 4k, -2::green ::, {textless version, The image is highly intricate finished drawn,write realistically,true to life}, 1.35::A highly finished photo-style artwork that has lively color, graphic texture, realistic skin surface, and lifelike flesh with little obliques::, 1.63::photorealistic::, 1.63::photo(medium)::, 2::best quality, absurdres, very aesthetic, detailed, masterpiece::,-4::Muscle definition, abs::"],
  ["galgame", "RP-Hub · GalGame风", "artist:ningen_mame,, noyu_(noyu23386566),, toosaka asagi,, location,\n20::best quality, absurdres, very aesthetic, detailed, masterpiece::,:,, very aesthetic, masterpiece, no text,"],
  ["custom", "RP-Hub · 自定义画风", ""],
];

export function mountNaiImageDriver({ kernel, ui, naiCache, store }) {
  let localNaiMode = "canary", lastDebugLog = [], generating = false;
  const byId = (id) => (typeof document !== "undefined" ? document.getElementById(id) : null);
  const currentMode = () => (store?.naiMode ? store.naiMode.peek() : localNaiMode);

  function logDebug(stage, detail = {}) {
    lastDebugLog.unshift({ t: new Date().toLocaleTimeString("zh-CN", { hour12: false }), stage, ...detail });
    if (lastDebugLog.length > 40) lastDebugLog.pop();
    if (byId("s-img-dbg-stage")) byId("s-img-dbg-stage").textContent = stage;
    if (byId("s-img-dbg-body")) byId("s-img-dbg-body").textContent = JSON.stringify(lastDebugLog.slice(0, 8), null, 2);
  }
  const setQueueStatus = (text) => { if (byId("avatar-queue-status")) byId("avatar-queue-status").textContent = text || "头像生成中..."; };
  const setLoading = (on) => byId("avatar-loading")?.classList.toggle("hidden", !on);

  const syncModeBtns = (mVal) => {
    for (const [id, m] of [["s-nai-mode-canary", "canary"], ["s-nai-mode-rphub", "rphub"]]) {
      const el = byId(id);
      if (el) { el.classList.toggle("btn-p", mVal === m); el.classList.toggle("btn-o", mVal !== m); }
    }
  };
  if (store?.naiMode) {
    effect(() => syncModeBtns(store.naiMode()));
  } else {
    kernel.kv.get("image", "nai_mode").then((saved) => { if (saved === "canary" || saved === "rphub") { localNaiMode = saved; syncModeBtns(saved); } }).catch(() => {});
  }

  const readNaiConfigFromDom = () => {
    const cfg = {};
    for (const [id, key, defVal] of NAI_CONFIG_DOM_FIELDS) {
      const el = byId(id);
      cfg[key] = el ? String(el.value ?? defVal) : String(defVal);
    }
    return cfg;
  };
  const persistNaiConfig = () => kernel.kv.set("nai", "config", readNaiConfigFromDom()).catch(() => {});

  if (typeof document !== "undefined") {
    kernel.kv.get("nai", "config").then((saved) => {
      if (!saved || typeof saved !== "object") return;
      for (const [id, key] of NAI_CONFIG_DOM_FIELDS) {
        const el = byId(id);
        if (el && saved[key] !== undefined && saved[key] !== null) el.value = String(saved[key]);
      }
    }).catch(() => {});
    for (const [id] of NAI_CONFIG_DOM_FIELDS) {
      const el = byId(id);
      if (el) el.addEventListener("change", persistNaiConfig);
    }
  }

  const styleSel = byId("rphub-style-select");
  if (styleSel) {
    styleSel.innerHTML = '<option value="">RP-Hub 画风选择...</option>' + NAI_RPHUB_IMAGE_STYLES.map(([v, l]) => `<option value="rphub:${v}">${esc(l)}</option>`).join("");
    styleSel.addEventListener("change", () => {
      const st = NAI_RPHUB_IMAGE_STYLES.find(([v]) => `rphub:${v}` === styleSel.value);
      if (!st) return;
      const setAndEmit = (id, v) => { const el = byId(id); if (el) { el.value = v; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); } };
      setAndEmit("s-prof-name", st[1]);
      if (st[0] !== "custom") setAndEmit("s-prof-artist", st[2]);
      ui.toast(`已应用画风：${st[1]}`, "info");
    });
  }

  async function getNaiToken() {
    const domVal = byId("s-img-key")?.value;
    if (domVal && domVal.trim()) {
      const cleaned = sanitizeApiKey(domVal, "生图密钥");
      if (byId("s-img-key") && byId("s-img-key").value !== cleaned) byId("s-img-key").value = cleaned;
      return cleaned;
    }
    const secs = (await kernel.kv.get("secrets", "keys")) || {};
    const m = currentMode();
    return sanitizeApiKey((m === "rphub" ? secs.imgKeyRphub : secs.imgKey) || secs.imgKey || secs.imgKeyRphub || "", "生图密钥");
  }

  function readNaiParams(promptText) {
    return {
      mode: currentMode(), model: byId("s-nai-model")?.value || "nai-diffusion-4-5-full",
      prompt: String(promptText || "").trim(), negativePrompt: byId("s-nai-neg")?.value || "",
      size: byId("s-nai-size")?.value || "竖图", width: Number(byId("s-nai-w")?.value || 832), height: Number(byId("s-nai-h")?.value || 1216),
      steps: clampNaiSteps(byId("s-nai-steps")?.value || 28), scale: byId("s-nai-scale")?.value !== "" && byId("s-nai-scale")?.value != null ? Number(byId("s-nai-scale").value) : 6,
      cfg: Number(byId("s-nai-cfg")?.value || 0), sampler: byId("s-nai-sampler")?.value || "k_dpmpp_2m_sde",
      artist: byId("s-prof-artist")?.value || "", noise_schedule: byId("s-nai-noise")?.value || "karras",
      seed: String(byId("s-nai-seed")?.value || "").trim(), nocache: Number(byId("s-nai-nc")?.value || 0),
    };
  }

  async function applyAvatarBytes(card, bytes, mime = "image/png") {
    const latest = (await kernel.cards.read(card.id)) || card;
    const res = await kernel.cards.setAvatar(latest.id, latest.rev, bytes, mime);
    if (ui.getActiveCard?.()?.id === latest.id) ui.setActiveCard(res.card);
    return res;
  }

  async function generateNaiAvatar(promptText) {
    const tag = String(promptText || "").trim(), card = ui.getActiveCard();
    if (!card || !tag) return null;
    if (generating) { ui.toast("正在生图中，请稍候", "info"); return null; }
    const params = readNaiParams(tag);
    generating = true;
    setLoading(true);
    try {
      if (!params.nocache && naiCache) {
        setQueueStatus("检查本地画廊缓存...");
        const hit = await naiCache.lookup(params);
        if (hit?.bytes) {
          logDebug("cache-hit", { hash: hit.item.blobHash, hits: hit.item.hits, seed: params.seed });
          await applyAvatarBytes(card, hit.bytes, hit.item.mime || "image/png");
          ui.toast("已直接复用本地画廊原图（未扣额度）", "success");
          return hit;
        }
      }
      const token = await getNaiToken();
      if (!token) { ui.toast("请先在「工坊设置 → 生图配置」填写生图密钥", "error"); return null; }
      logDebug("fetch-start", { mode: currentMode(), model: params.model, seed: params.seed || "random" });
      setQueueStatus("生图请求已提交，排队生成中...");
      let imgResult = null;
      if (currentMode() === "rphub" && isSta1nToken(token)) {
        try {
          setQueueStatus("RP-Hub 流式生图排队中...");
          const sr = await fetch(`${getNaiBaseUrl(token)}/v1/chat/completions`, {
            method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: JSON.stringify({ model: `[2K]${params.model}:${params.sampler}`, stream: false, messages: [{ role: "user", content: params.prompt }], nai: { size: params.size, scale: params.scale, cfg: params.cfg, negative: params.negativePrompt, sampler: params.sampler } }),
          });
          if (sr.ok) {
            const imgUrlM = String((await sr.json().catch(() => null))?.choices?.[0]?.message?.content || "").match(/https?:\/\/[^\s)"'<>]+\.(?:png|jpg|jpeg|webp)(?:\?[^\s)"'<>]*)?/i);
            if (imgUrlM) {
              setQueueStatus("RP-Hub 已出图，正在拉取并写入本地缓存...");
              const directResp = await fetch(imgUrlM[0], { cache: "no-store" });
              imgResult = await assertValidImageResponse(directResp);
            }
          }
        } catch {}
        if (!imgResult) {
          setQueueStatus("RP-Hub 流式通道异常，自动降级任务队列生图...");
          imgResult = await executeNaiGeneration({ token, params, onStatus: setQueueStatus });
        }
      } else {
        imgResult = await executeNaiGeneration({ token, params, onStatus: setQueueStatus });
      }
      setQueueStatus("图片已生成，正在存入本地画廊...");
      const { bytes, mime } = imgResult;
      if (naiCache) await naiCache.put({ bytes, mime, cardId: card.id, cardName: card.data.name || "未命名", source: "nai-cache", fav: false, params });
      await applyAvatarBytes(card, bytes, mime);
      logDebug("done", { size: bytes.byteLength, cached: true });
      ui.toast("头像已更新并存入本地画廊", "success");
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
    const targetCardId = card.id, prevPrompt = String(card.data.extensions?.cw_avatar_prompt || "").trim();
    if (byId("s-same-prompt")?.checked && prevPrompt) {
      const tags = prevPrompt.split(",").map((s) => s.trim()).filter(Boolean);
      if (tags.length >= 2) {
        const idx = Math.floor(Math.random() * (tags.length - 1));
        [tags[idx], tags[idx + 1]] = [tags[idx + 1], tags[idx]];
        const shuffled = tags.join(", "), next = structuredClone(card.data);
        (next.extensions ||= {}).cw_avatar_prompt = shuffled;
        ui.setActiveCard(await kernel.cards.commit(card.id, card.rev, next, { reason: "avatar-prompt-reroll", skipSnapshot: true }));
        return generateNaiAvatar(shuffled);
      }
    }
    try {
      setLoading(true);
      setQueueStatus("正在调用 AI 提取生图关键词...");
      const exts = (await kernel.kv.get("presets", "ext_prompts")) || [];
      const resp = await kernel.ai.invoke({
        stream: false,
        messages: [
          { role: "system", content: buildNaiTagExtractSystemPrompt(exts.find((p) => p.enabled)?.content || "") },
          { role: "user", content: `${card.data.name || ""}\n${card.data.description || ""}\n${card.data.personality || ""}`.slice(0, 1200) },
        ],
      });
      const tags = String(resp.output || resp.text || "").replace(/^```[\w-]*\s*/i, "").replace(/\s*```$/i, "").replace(/\r?\n/g, ", ").trim();
      if (!tags) throw new Error("未提取到有效生图关键词");
      const cur = await kernel.cards.read(targetCardId);
      if (!cur) return setLoading(false);
      const next = structuredClone(cur.data);
      (next.extensions ||= {}).cw_avatar_prompt = tags;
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
    const info = byId("s-key-info");
    try {
      const d = await (await fetch(`${getNaiBaseUrl(skey)}/api/api/getUser`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ toUserId: skey }) })).json();
      if (d.status !== "ok") throw new Error(d.data || "查询失败");
      if (info) {
        info.classList.remove("hidden");
        info.innerHTML = d.type === "std"
          ? `<div style="font-size:13px"><b>余额: </b>${esc(d.data?.value)} / ${esc(d.data?.total)}<br><b>描述: </b>${esc(d.data?.desc || "")}</div>`
          : `<div style="font-size:13px"><b>渠道: </b>NovelAI<br><b>点数: </b>${esc(d.data?.value)}<br><b>到期: </b>${esc(d.data?.end_date || "")}</div>`;
      }
      logDebug("check-key-ok", { type: d.type, value: d.data?.value });
      ui.toast("密钥余额查询成功", "success");
    } catch (err) {
      logDebug("check-key-error", { message: err.message });
      ui.toast(`查询失败：${err.message}`, "error");
    }
  }

  async function mergeTokenBalance() {
    const targetToken = byId("s-merge-target")?.value?.trim(), sourceToken = byId("s-merge-source")?.value?.trim();
    const btn = byId("s-merge-btn"), resEl = byId("s-merge-result");
    if (!targetToken || !sourceToken) return ui.toast("请填写保留额度密钥与被融合密钥", "error");
    if (targetToken === sourceToken) return ui.toast("两个密钥不能相同", "error");
    if (btn) { btn.disabled = true; btn.textContent = "融合中..."; }
    try {
      const isSta1n = targetToken.toUpperCase().startsWith("STA1N");
      const r = await fetch(isSta1n ? `${getNaiBaseUrl(targetToken)}/api/me/merge` : "https://std.loliyc.com/api/api/combine", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(isSta1n ? { token: sourceToken, targetToken } : { key: targetToken, from: sourceToken }),
      });
      const d = await r.json();
      if (isSta1n ? !r.ok : d.status !== "ok") throw new Error(d.error || d.message || d.data || "融合失败");
      if (byId("s-merge-source")) byId("s-merge-source").value = "";
      const msg = isSta1n ? `已融合 ${d.amount || 0} 点额度` : "STD 密钥融合成功";
      if (resEl) { resEl.classList.remove("hidden"); resEl.textContent = msg; }
      if (isSta1n && byId("s-img-key") && !byId("s-img-key").value.trim()) byId("s-img-key").value = targetToken;
      ui.toast(msg, "success");
    } catch (err) { ui.toast(err.message || "融合失败", "error"); }
    finally { if (btn) { btn.disabled = false; btn.textContent = "确认融合"; } }
  }

  store?.registerActions({
    "set-nai-mode": async (actEl) => {
      const nextMode = actEl?.dataset?.val === "rphub" ? "rphub" : "canary";
      localNaiMode = nextMode;
      store?.naiMode?.set(nextMode);
      await kernel.kv.set("image", "nai_mode", nextMode);
      syncModeBtns(nextMode);
      ui.toast(`生图模式已切换为 ${nextMode === "rphub" ? "RP-Hub" : "Canary"}`, "info");
    },
    "check-key": () => checkKeyBalance(),
    "merge-confirm": () => mergeTokenBalance(),
    "extract-avatar": () => extractAndGenerate(),
    "copy-img-debug": async () => {
      await navigator.clipboard?.writeText(JSON.stringify(lastDebugLog, null, 2)).catch(() => {});
      ui.toast("已复制生图调试日志", "success");
    },
  });

  const api = Object.freeze({ generateNaiAvatar, extractAndGenerate, checkKeyBalance, mergeTokenBalance });
  if (typeof window !== "undefined") window.CWNaiDriver = api;
  return api;
}
