const CLOUD_KV_NS = "cloud_sync";
const CLOUD_KV_KEY = "config";
const DEFAULT_GIST_FILENAME = "cw-workshop-backup.json";

function cloudBytesToBase64(bytes) {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < u8.length; i += 0x8000) {
    bin += String.fromCharCode(...u8.subarray(i, Math.min(i + 0x8000, u8.length)));
  }
  return btoa(bin);
}

function cloudBase64ToBytes(b64) {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(String(b64 || ""), "base64"));
  const bin = atob(String(b64 || ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function encodeBasicAuth(username = "", password = "") {
  const raw = `${String(username || "")}:${String(password || "")}`;
  return cloudBytesToBase64(new TextEncoder().encode(raw));
}

export function resolveWebdavUrl(rawUrl, corsProxy = "") {
  const base = String(rawUrl || "").trim();
  if (!base) throw new Error("请填写 WebDAV 文件或目录地址");
  const target = base.endsWith("/") ? `${base}${DEFAULT_GIST_FILENAME}` : base;
  const proxy = String(corsProxy || "").trim();
  if (!proxy) return target;
  if (proxy.includes("{url}")) return proxy.replace("{url}", encodeURIComponent(target));
  if (proxy.endsWith("=") || proxy.endsWith("?")) return `${proxy}${encodeURIComponent(target)}`;
  return `${proxy.replace(/\/+$/, "")}/${target}`;
}

export async function exportFullWorkspaceBundle(kernel) {
  const metas = await kernel.cards.listMeta();
  const cardOrder = [];
  const cards = [];
  const avatars = {};

  for (const m of metas) {
    const full = await kernel.cards.read(m.id);
    if (!full) continue;
    const exported = await kernel.cards.exportRphub(m.id);
    cardOrder.push(m.id);
    cards.push({
      id: full.id,
      name: full.data?.name || m.name || "",
      avatarHash: full.avatarHash || "",
      payload: exported.payload,
    });
    if (full.avatarHash && !avatars[full.avatarHash]) {
      const blob = await kernel.blobs.get(full.avatarHash);
      const rawData = blob?.data || blob?.bytes;
      const u8 = rawData instanceof Uint8Array
        ? rawData
        : (typeof rawData?.arrayBuffer === "function" ? new Uint8Array(await rawData.arrayBuffer()) : null);
      if (u8) {
        avatars[full.avatarHash] = {
          mime: blob.mime || "image/png",
          base64: cloudBytesToBase64(u8),
        };
      }
    }
  }

  const wsList = await kernel.kv.get("workspaces", "list");
  const wsActive = await kernel.kv.get("workspaces", "active");
  const presets = {
    frameworks: await kernel.kv.get("presets", "frameworks"),
    ext_prompts: await kernel.kv.get("presets", "ext_prompts"),
    profiles: await kernel.kv.get("profiles", "list"),
    prompt_lab: await kernel.kv.get("prompt_lab", "segments"),
  };

  return {
    format: "cw-cloud-sync-v1",
    exportedAt: Date.now(),
    cardOrder,
    cards,
    avatars,
    workspaces: {
      active: wsActive || "default",
      list: Array.isArray(wsList) ? wsList : [],
    },
    presets,
  };
}

export async function importFullWorkspaceBundle(kernel, bundle) {
  if (!bundle || typeof bundle !== "object" || !Array.isArray(bundle.cards)) {
    throw new Error("云同步备份格式无效（缺少 cards 列表）");
  }

  const existingMetas = await kernel.cards.listMeta();
  const existingById = new Map(existingMetas.map((m) => [m.id, m]));
  const idRemap = new Map();
  let cardsRestored = 0;
  let avatarsRestored = 0;

  for (const item of bundle.cards) {
    if (!item || typeof item !== "object") continue;
    const payload = item.payload || item.data;
    if (!payload) continue;

    let savedCard = null;
    if (item.id && existingById.has(item.id)) {
      const cur = await kernel.cards.read(item.id);
      const imported = await kernel.cards.importRphub(payload, { reason: "cloud-sync-temp" });
      if (cur && imported) {
        savedCard = await kernel.cards.commit(cur.id, cur.rev, imported.data, { reason: "cloud-sync-merge" });
        if (imported.id !== cur.id) await kernel.cards.delete(imported.id).catch(() => {});
      } else {
        savedCard = imported;
      }
    } else {
      savedCard = await kernel.cards.importRphub(payload, { reason: "cloud-sync-import" });
    }

    if (!savedCard) continue;
    cardsRestored++;
    if (item.id) idRemap.set(item.id, savedCard.id);

    const avRec = item.avatarHash ? bundle.avatars?.[item.avatarHash] : null;
    if (avRec?.base64) {
      const bytes = cloudBase64ToBytes(avRec.base64);
      await kernel.cards.setAvatar(savedCard.id, savedCard.rev, bytes, avRec.mime || "image/png");
      avatarsRestored++;
    }
  }

  let refsRestored = 0;
  if (bundle.workspaces && Array.isArray(bundle.workspaces.list) && bundle.workspaces.list.length) {
    const remappedList = bundle.workspaces.list.map((ns) => {
      const refs = Array.isArray(ns?.refs) ? ns.refs : [];
      refsRestored += refs.length;
      const mappedCardIds = Array.isArray(ns?.cardIds)
        ? [...new Set(ns.cardIds.map((cid) => idRemap.get(cid) || cid))]
        : [];
      return { ...ns, cardIds: mappedCardIds, refs };
    });
    await kernel.kv.set("workspaces", "list", remappedList);
    if (bundle.workspaces.active) {
      await kernel.kv.set("workspaces", "active", bundle.workspaces.active);
    }
  }

  if (bundle.presets && typeof bundle.presets === "object") {
    if (bundle.presets.frameworks != null) await kernel.kv.set("presets", "frameworks", bundle.presets.frameworks);
    if (bundle.presets.ext_prompts != null) await kernel.kv.set("presets", "ext_prompts", bundle.presets.ext_prompts);
    if (bundle.presets.profiles != null) await kernel.kv.set("profiles", "list", bundle.presets.profiles);
    if (bundle.presets.prompt_lab != null) await kernel.kv.set("prompt_lab", "segments", bundle.presets.prompt_lab);
  }

  return { ok: true, cardsRestored, avatarsRestored, refsRestored };
}

export async function pushToGithubGist({
  token,
  gistId = "",
  bundle,
  filename = DEFAULT_GIST_FILENAME,
  fetchFn = globalThis.fetch,
}) {
  const cleanToken = String(token || "").trim();
  if (!cleanToken) throw new Error("请先填写 GitHub Personal Access Token (含 gist 权限)");
  if (typeof fetchFn !== "function") throw new Error("当前环境不支持 fetch");

  const cleanId = String(gistId || "").trim();
  const isUpdate = Boolean(cleanId);
  const url = isUpdate
    ? `https://api.github.com/gists/${encodeURIComponent(cleanId)}`
    : "https://api.github.com/gists";

  const body = isUpdate
    ? { files: { [filename]: { content: JSON.stringify(bundle, null, 2) } } }
    : {
        description: "角色卡工坊永久云同步备份 (CW-Workshop)",
        public: false,
        files: { [filename]: { content: JSON.stringify(bundle, null, 2) } },
      };

  const resp = await fetchFn(url, {
    method: isUpdate ? "PATCH" : "POST",
    headers: {
      Authorization: `Bearer ${cleanToken}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!resp || !resp.ok) {
    const errText = resp?.text ? await resp.text().catch(() => "") : "";
    throw new Error(`GitHub Gist 同步失败 (HTTP ${resp?.status || 0})${errText ? `: ${errText.slice(0, 120)}` : ""}`);
  }
  const data = await resp.json();
  return {
    ok: true,
    gistId: String(data?.id || cleanId),
    htmlUrl: String(data?.html_url || ""),
    updatedAt: String(data?.updated_at || new Date().toISOString()),
    created: !isUpdate,
  };
}

export async function pullFromGithubGist({
  token = "",
  gistId,
  filename = DEFAULT_GIST_FILENAME,
  fetchFn = globalThis.fetch,
}) {
  const cleanId = String(gistId || "").trim();
  if (!cleanId) throw new Error("请先填写要拉取的 Gist ID");
  if (typeof fetchFn !== "function") throw new Error("当前环境不支持 fetch");

  const headers = { Accept: "application/vnd.github+json" };
  const cleanToken = String(token || "").trim();
  if (cleanToken) headers.Authorization = `Bearer ${cleanToken}`;

  const resp = await fetchFn(`https://api.github.com/gists/${encodeURIComponent(cleanId)}`, {
    method: "GET",
    headers,
  });
  if (!resp || !resp.ok) {
    const errText = resp?.text ? await resp.text().catch(() => "") : "";
    throw new Error(`拉取 GitHub Gist 失败 (HTTP ${resp?.status || 0})${errText ? `: ${errText.slice(0, 120)}` : ""}`);
  }
  const data = await resp.json();
  const files = data?.files || {};
  const fileObj = files[filename] || Object.values(files).find((f) => f && /\.json$/i.test(f.filename || ""));
  if (!fileObj) throw new Error(`Gist 中未找到备份文件 ${filename}`);

  let rawText = String(fileObj.content || "");
  if (fileObj.truncated && fileObj.raw_url) {
    const rawResp = await fetchFn(fileObj.raw_url, { method: "GET" });
    if (rawResp && rawResp.ok) rawText = await rawResp.text();
  }
  const bundle = JSON.parse(rawText);
  return {
    ok: true,
    bundle,
    updatedAt: String(data?.updated_at || new Date().toISOString()),
  };
}

export async function pushToWebdav({
  url,
  username = "",
  password = "",
  corsProxy = "",
  bundle,
  fetchFn = globalThis.fetch,
}) {
  if (typeof fetchFn !== "function") throw new Error("当前环境不支持 fetch");
  const targetUrl = resolveWebdavUrl(url, corsProxy);
  const headers = { "Content-Type": "application/json; charset=utf-8" };
  if (username || password) {
    headers.Authorization = `Basic ${encodeBasicAuth(username, password)}`;
  }
  const resp = await fetchFn(targetUrl, {
    method: "PUT",
    headers,
    body: JSON.stringify(bundle, null, 2),
  });
  if (!resp || !resp.ok) {
    const errText = resp?.text ? await resp.text().catch(() => "") : "";
    throw new Error(`WebDAV 上传失败 (HTTP ${resp?.status || 0})${errText ? `: ${errText.slice(0, 120)}` : ""}`);
  }
  return {
    ok: true,
    url: targetUrl,
    status: resp.status,
    updatedAt: new Date().toISOString(),
  };
}

export async function pullFromWebdav({
  url,
  username = "",
  password = "",
  corsProxy = "",
  fetchFn = globalThis.fetch,
}) {
  if (typeof fetchFn !== "function") throw new Error("当前环境不支持 fetch");
  const targetUrl = resolveWebdavUrl(url, corsProxy);
  const headers = { Accept: "application/json" };
  if (username || password) {
    headers.Authorization = `Basic ${encodeBasicAuth(username, password)}`;
  }
  const resp = await fetchFn(targetUrl, {
    method: "GET",
    headers,
  });
  if (!resp || !resp.ok) {
    const errText = resp?.text ? await resp.text().catch(() => "") : "";
    throw new Error(`WebDAV 拉取失败 (HTTP ${resp?.status || 0})${errText ? `: ${errText.slice(0, 120)}` : ""}`);
  }
  const text = await resp.text();
  const bundle = JSON.parse(text);
  return {
    ok: true,
    bundle,
    url: targetUrl,
  };
}

export function mountCloudSync({ kernel, ui, store }) {
  const $ = (id) => document.getElementById(id);
  const toast = (m, t) => ui?.toast?.(m, t);

  async function saveSecretKey(keyName, val) {
    const v = String(val || "").trim();
    if (v) kernel.vault.set(keyName, v);
    const saved = (await kernel.kv.get("secrets", "keys")) || {};
    if (v) saved[keyName] = v;
    await kernel.kv.set("secrets", "keys", saved);
  }

  async function readSecretKey(keyName) {
    const saved = (await kernel.kv.get("secrets", "keys")) || {};
    return String(saved[keyName] || "").trim();
  }

  async function loadConfig() {
    const cfg = (await kernel.kv.get(CLOUD_KV_NS, CLOUD_KV_KEY)) || {};
    return {
      gistId: String(cfg.gistId || ""),
      webdavUrl: String(cfg.webdavUrl || ""),
      webdavUser: String(cfg.webdavUser || ""),
      webdavProxy: String(cfg.webdavProxy || ""),
      lastGistSync: cfg.lastGistSync || "",
      lastWebdavSync: cfg.lastWebdavSync || "",
    };
  }

  async function saveConfig(patch) {
    const cur = await loadConfig();
    const next = { ...cur, ...patch };
    await kernel.kv.set(CLOUD_KV_NS, CLOUD_KV_KEY, next);
    renderStatus(next);
    return next;
  }

  function renderStatus(cfg) {
    const el = $("cloud-sync-status");
    if (!el) return;
    const parts = [];
    if (cfg.lastGistSync) parts.push(`Gist 最近同步：${cfg.lastGistSync}`);
    if (cfg.lastWebdavSync) parts.push(`WebDAV 最近同步：${cfg.lastWebdavSync}`);
    el.textContent = parts.length ? parts.join(" · ") : "尚未进行云端同步（令牌与密码仅保存在本地密钥库，不会写入备份文件）";
  }

  async function hydrateInputs() {
    const cfg = await loadConfig();
    if ($("cloud-gist-id")) $("cloud-gist-id").value = cfg.gistId;
    if ($("cloud-webdav-url")) $("cloud-webdav-url").value = cfg.webdavUrl;
    if ($("cloud-webdav-user")) $("cloud-webdav-user").value = cfg.webdavUser;
    if ($("cloud-webdav-proxy")) $("cloud-webdav-proxy").value = cfg.webdavProxy;
    const gistToken = await readSecretKey("cloud_gist_token");
    const webdavPass = await readSecretKey("cloud_webdav_pass");
    if ($("cloud-gist-token") && gistToken) $("cloud-gist-token").value = gistToken;
    if ($("cloud-webdav-pass") && webdavPass) $("cloud-webdav-pass").value = webdavPass;
    renderStatus(cfg);
  }

  hydrateInputs().catch(() => {});

  const CLOUD_ACTIONS = {
    "cloud-gist-push": async () => {
      const token = $("cloud-gist-token")?.value?.trim() || (await readSecretKey("cloud_gist_token"));
      const gistId = $("cloud-gist-id")?.value?.trim() || "";
      await saveSecretKey("cloud_gist_token", token);
      const bundle = await exportFullWorkspaceBundle(kernel);
      const res = await pushToGithubGist({ token, gistId, bundle });
      if ($("cloud-gist-id")) $("cloud-gist-id").value = res.gistId;
      await saveConfig({ gistId: res.gistId, lastGistSync: new Date().toLocaleString() });
      toast(`已上传至 GitHub Gist (${res.created ? "已自动新建" : "已更新"} · ${bundle.cards.length} 张卡)`, "success");
    },
    "cloud-gist-pull": async () => {
      const doPull = async () => {
        const token = $("cloud-gist-token")?.value?.trim() || (await readSecretKey("cloud_gist_token"));
        const gistId = $("cloud-gist-id")?.value?.trim() || (await loadConfig()).gistId;
        await saveSecretKey("cloud_gist_token", token);
        const res = await pullFromGithubGist({ token, gistId });
        const stats = await importFullWorkspaceBundle(kernel, res.bundle);
        await saveConfig({ gistId, lastGistSync: new Date().toLocaleString() });
        await ui?.refreshList?.();
        toast(`已从 GitHub Gist 恢复 ${stats.cardsRestored} 张卡、${stats.avatarsRestored} 张头像、${stats.refsRestored} 份参考资料`, "success");
      };
      if (typeof ui?.askConfirm === "function") {
        ui.askConfirm("从云端拉取覆盖", "将从 GitHub Gist 拉取备份并合并覆盖本地同名角色卡与预设，确定继续？", doPull);
        return;
      }
      await doPull();
    },
    "cloud-webdav-push": async () => {
      const url = $("cloud-webdav-url")?.value?.trim() || "";
      const username = $("cloud-webdav-user")?.value?.trim() || "";
      const password = $("cloud-webdav-pass")?.value?.trim() || (await readSecretKey("cloud_webdav_pass"));
      const corsProxy = $("cloud-webdav-proxy")?.value?.trim() || "";
      await saveSecretKey("cloud_webdav_pass", password);
      const bundle = await exportFullWorkspaceBundle(kernel);
      await pushToWebdav({ url, username, password, corsProxy, bundle });
      await saveConfig({ webdavUrl: url, webdavUser: username, webdavProxy: corsProxy, lastWebdavSync: new Date().toLocaleString() });
      toast(`已上传至 WebDAV（${bundle.cards.length} 张卡）`, "success");
    },
    "cloud-webdav-pull": async () => {
      const doPull = async () => {
        const cfg = await loadConfig();
        const url = $("cloud-webdav-url")?.value?.trim() || cfg.webdavUrl;
        const username = $("cloud-webdav-user")?.value?.trim() || cfg.webdavUser;
        const password = $("cloud-webdav-pass")?.value?.trim() || (await readSecretKey("cloud_webdav_pass"));
        const corsProxy = $("cloud-webdav-proxy")?.value?.trim() || cfg.webdavProxy;
        await saveSecretKey("cloud_webdav_pass", password);
        const res = await pullFromWebdav({ url, username, password, corsProxy });
        const stats = await importFullWorkspaceBundle(kernel, res.bundle);
        await saveConfig({ webdavUrl: url, webdavUser: username, webdavProxy: corsProxy, lastWebdavSync: new Date().toLocaleString() });
        await ui?.refreshList?.();
        toast(`已从 WebDAV 恢复 ${stats.cardsRestored} 张卡、${stats.avatarsRestored} 张头像、${stats.refsRestored} 份参考资料`, "success");
      };
      if (typeof ui?.askConfirm === "function") {
        ui.askConfirm("从云端拉取覆盖", "将从 WebDAV 拉取备份并合并覆盖本地同名角色卡与预设，确定继续？", doPull);
        return;
      }
      await doPull();
    },
  };

  const onClick = async (e) => {
    const btn = e.target?.closest?.("[data-action]");
    if (!btn) return;
    const act = btn.dataset.action;
    if (act === "open-settings") {
      hydrateInputs().catch(() => {});
      return;
    }
    const handler = CLOUD_ACTIONS[act];
    if (!handler) return;
    try {
      await handler();
    } catch (err) {
      toast(String(err?.message || err), "error");
    }
  };

  document.addEventListener("click", onClick);
  return { dispose: () => document.removeEventListener("click", onClick), hydrateInputs };
}
