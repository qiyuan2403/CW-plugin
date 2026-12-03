import { createKernel } from "./kernel/index.js";
import { createBrowserIdbHAL } from "./storage/browser-idb-hal.js";
import { createMemoryStorageHAL } from "./storage/dexie-schema.js";
import { createPluginHost } from "./runtime/plugin-host.js";
import { createOpenAiDriver } from "./runtime/ai-driver.js";
import { signal } from "./runtime/signal.js";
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
import { mountCoreActionsParity } from "./features/core-actions-parity.js";
import { mountNaiImageDriver } from "./features/nai-image-driver.js";
import { mountFinalParitySuite } from "./features/final-parity-suite.js";
import { mountUxPolish } from "./features/ux-polish.js";
import { mountRphubP1Parity } from "./features/rphub-p1-parity.js";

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

export async function restorePersistedPlugins({ kernel, plugins }) {
  const saved = await kernel.kv.get("plugins", "installed");
  if (!Array.isArray(saved) || !saved.length) return 0;
  let restored = 0;
  for (const item of saved) {
    if (!item?.code) continue;
    try {
      if (item.sandboxed && item.id && plugins.registerSandboxed) plugins.registerSandboxed(item.id, item.code);
      else new Function(item.code)();
      if (item.active !== false && item.id) await plugins.activate(item.id);
      restored++;
    } catch {}
  }
  return restored;
}

if (typeof document !== "undefined") {
  resolveBrowserStorage().then(async ({ storage, persistent }) => {
    const { kernel, plugins, aiConfigSignal } = await bootWorkshop({ storage });
    const ui = await mountSignalRenderer({ kernel, plugins, aiConfigSignal, persistent });
    plugins.attachUI?.(ui);
    for (const fn of [mountVersionHistory, mountFulltextSearch, mountCharacterMergeSplit, mountWorldbookTools, mountPromptLab, mountFieldEnhancePreview, mountWorldbookRegexAi, mountFinalParitySuite, mountUxPolish]) fn({ kernel, ui });
    const naiCache = mountAvatarSeedGallery({ kernel, ui });
    mountNaiImageDriver({ kernel, ui, naiCache });
    for (const fn of [mountSettingsProvidersAndUiBridge, mountCoreActionsParity, mountRphubP1Parity]) fn({ kernel, ui, aiConfigSignal });
    await restorePersistedPlugins({ kernel, plugins });
    ui.refreshPluginList?.();
    let lastErrMsg = "", lastErrAt = 0;
    const reportErr = (prefix, err) => {
      const msg = String(err?.message || err || "未知错误").slice(0, 140), now = Date.now();
      if (msg === lastErrMsg && now - lastErrAt < 3000) return;
      lastErrMsg = msg; lastErrAt = now;
      ui.toast(`${prefix}: ${msg}`, "error");
    };
    window.addEventListener("error", (ev) => reportErr("运行出错", ev.error || ev.message));
    window.addEventListener("unhandledrejection", (ev) => reportErr("后台任务失败", ev.reason));
    if (!persistent) ui.toast("当前浏览器环境禁用 IndexedDB（如 content:// 临时打开），刷新将丢失数据，请使用导出备份", "error");
  });
}
