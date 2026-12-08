import { createKernel } from "./kernel/index.js";
import { createBrowserIdbHAL } from "./storage/browser-idb-hal.js";
import { createMemoryStorageHAL } from "./storage/dexie-schema.js";
import { createPluginHost } from "./runtime/plugin-host.js";
import { createOpenAiDriver } from "./runtime/ai-driver.js";
import { signal } from "./runtime/signal.js";
import { createWorkshopStore } from "./ui/workshop-store.js";
import { mountSignalRenderer } from "./ui/signal-renderer.js";
import { mountVersionHistory } from "./features/version-history.js";
import { mountFulltextSearch } from "./features/fulltext-search.js";
import { mountCharacterMergeSplit } from "./features/character-merge-split.js";
import { mountWorldbookTools } from "./features/worldbook-tools.js";
import { mountPromptLab } from "./features/prompt-lab.js";
import { mountFieldEnhancePreview } from "./features/field-enhance-preview.js";
import { mountWorldbookRegexAi } from "./features/worldbook-regex-ai.js";
import { mountAvatarSeedGallery } from "./features/avatar-seed-gallery.js";
import { mountSettingsProvidersAndUiBridge } from "./features/settings-providers-ui.js";
import { mountNaiImageDriver } from "./features/nai-image-driver.js";
import { mountCloudSync } from "./features/cloud-sync.js";

async function resolveBrowserStorage() {
  try {
    if (typeof indexedDB !== "undefined") {
      const hal = createBrowserIdbHAL();
      await hal.listMeta();
      return { storage: hal, persistent: true };
    }
  } catch {}
  return { storage: createMemoryStorageHAL(), persistent: false };
}

export async function bootWorkshop({ storage, aiDriver } = {}) {
  const aiConfigSignal = signal({ baseUrl: "https://sta1n.ai/v1", model: "gpt-4o-mini", models: [], modelMeta: {}, slot: "balanced", slots: { quality: "gpt-4o", balanced: "gpt-4o-mini", fast: "gpt-4o-mini" }, stream: true, webEnabled: false });
  const kernel = createKernel({
    storage: storage || createMemoryStorageHAL(),
    aiDriver: aiDriver || createOpenAiDriver({ getConfig: () => aiConfigSignal.peek() }),
    aiConfig: { get: () => aiConfigSignal.peek(), set: (next) => aiConfigSignal.set(next) },
  });
  const savedCfg = await kernel.kv.get("ai", "config");
  if (savedCfg && typeof savedCfg === "object") aiConfigSignal.set({ ...aiConfigSignal.peek(), ...savedCfg });
  const savedSecrets = await kernel.kv.get("secrets", "keys");
  if (savedSecrets && typeof savedSecrets === "object") {
    for (const [k, v] of Object.entries(savedSecrets)) if (v) kernel.vault.set(k, String(v));
  }
  const plugins = createPluginHost(kernel);
  if (typeof window !== "undefined") window.CWPluginHost = plugins;
  return { kernel, plugins, aiConfigSignal };
}

export async function restorePersistedPlugins({ plugins, onError } = {}) {
  const res = await plugins.restoreAll();
  if (res.failed?.length) {
    for (const f of res.failed) {
      if (typeof console !== "undefined" && console.error) console.error(`[plugin] restore failed (${f.id}):`, f.error);
      if (typeof onError === "function") onError(f);
    }
  }
  return res.restored;
}

export async function bootstrapHostedWorkspace({
  kernel,
  plugins,
  ui,
  hostedConfig = typeof window !== "undefined" ? window.__CW_HOSTED_CONFIG__ : null,
  fetcher = typeof fetch === "function" ? fetch.bind(globalThis) : null,
} = {}) {
  const lastWs = await kernel.kv.get("ui", "last_workspace").catch(() => null);
  let activatedDefault = false;

  if (hostedConfig && typeof hostedConfig === "object" && fetcher) {
    const {
      registryUrl = "./CW-plugin/registry.json",
      defaultPluginId = "pi-harness",
      defaultPluginUrl = "./CW-plugin/pi-harness-plugin.js",
      defaultWorkspaceId = "pi-workspace",
      version = "",
    } = hostedConfig;

    const savedReg = await kernel.kv.get("plugins", "registryUrl").catch(() => null);
    if (!savedReg && registryUrl) {
      await kernel.kv.set("plugins", "registryUrl", registryUrl).catch(() => {});
    }

    const bootMeta = await kernel.kv.get("plugins", "hosted_boot_v1").catch(() => null);
    const curStatus = plugins.status?.(defaultPluginId) || null;
    const neverBootstrapped = !bootMeta && !curStatus;
    const needsUpgrade = Boolean(bootMeta && curStatus?.active && version && bootMeta.version !== version);

    if (neverBootstrapped || needsUpgrade) {
      const prevActiveWs = plugins.getActiveWorkspaceId?.() || null;
      try {
        const resp = await fetcher(defaultPluginUrl, { cache: "no-cache" });
        if (resp && resp.ok) {
          const code = await resp.text();
          if (code && code.trim()) {
            await plugins.install(code, { useSandbox: false, forcedId: defaultPluginId });
            await kernel.kv.set("plugins", "hosted_boot_v1", {
              pluginId: defaultPluginId,
              version: String(version || "hosted"),
              updatedAt: Date.now(),
            });
            ui?.refreshPluginList?.();
            if (prevActiveWs && plugins.getActiveWorkspaceId?.() !== prevActiveWs) {
              plugins.switchWorkspace?.(prevActiveWs);
            } else if (neverBootstrapped && !lastWs && defaultWorkspaceId) {
              plugins.switchWorkspace?.(defaultWorkspaceId);
              await kernel.kv.set("ui", "last_workspace", defaultWorkspaceId).catch(() => {});
              activatedDefault = true;
            }
          }
        }
      } catch (err) {
        if (typeof console !== "undefined" && console.warn) {
          console.warn("[hosted-boot] default plugin load skipped:", err?.message || err);
        }
      }
    }
  }

  if (!activatedDefault && lastWs && lastWs !== "form") {
    plugins.switchWorkspace?.(lastWs);
  }

  kernel.events.on("workspace:changed", ({ id }) => {
    kernel.kv.set("ui", "last_workspace", id || "form").catch(() => {});
  });
}

if (typeof document !== "undefined") {
  resolveBrowserStorage().then(async ({ storage, persistent }) => {
    const { kernel, plugins, aiConfigSignal } = await bootWorkshop({ storage });
    const store = createWorkshopStore({ kernel, aiConfigSignal });
    const ui = await mountSignalRenderer({ kernel, plugins, aiConfigSignal, store });
    let lastErrMsg = "", lastErrAt = 0;
    const reportErr = (prefix, err) => {
      const msg = String(err?.message || err || "未知错误").slice(0, 140), now = Date.now();
      if (msg === lastErrMsg && now - lastErrAt < 3000) return;
      lastErrMsg = msg; lastErrAt = now;
      ui.toast(`${prefix}: ${msg}`, "error");
    };
    window.addEventListener("error", (ev) => reportErr("运行出错", ev.error || ev.message));
    window.addEventListener("unhandledrejection", (ev) => reportErr("后台任务失败", ev.reason));

    plugins.attachUI?.(ui);
    const safeMount = (fn, args) => {
      try { return fn(args); } catch (err) {
        if (typeof console !== "undefined" && console.error) console.error(`[boot] mount failed (${fn?.name || "domain"}):`, err);
        reportErr("模块初始化失败", err);
        return null;
      }
    };
    // 7 Self-Contained Host Domains (zero *-parity / ux-polish patch modules, zero cross-module DOM injection)
    for (const fn of [
      mountVersionHistory,
      mountFulltextSearch,
      mountCharacterMergeSplit,
      mountFieldEnhancePreview,
      mountWorldbookTools,
      mountWorldbookRegexAi,
      mountPromptLab,
      mountSettingsProvidersAndUiBridge,
      mountCloudSync,
    ]) {
      safeMount(fn, { kernel, ui, aiConfigSignal, store });
    }
    const naiCache = safeMount(mountAvatarSeedGallery, { kernel, ui, store });
    safeMount(mountNaiImageDriver, { kernel, ui, naiCache, store });

    await restorePersistedPlugins({ kernel, plugins, onError: (f) => ui.toast(`插件 ${f.id} 恢复失败: ${f.error.slice(0, 80)}`, "error") });
    await bootstrapHostedWorkspace({ kernel, plugins, ui });
    ui.refreshPluginList?.();
    if (!persistent) ui.toast("当前打开方式无法在本地保存数据（如聊天软件内临时预览），请改用浏览器正式打开或及时导出备份", "error");
  });
}
