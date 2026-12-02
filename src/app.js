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
  } catch (_err) {}
  return { storage: createMemoryStorageHAL(), persistent: false };
}

export async function bootWorkshop({ storage, aiDriver } = {}) {
  const aiConfigSignal = signal({ baseUrl: "https://sta1n.ai/v1", model: "gpt-4o-mini", models: [], slot: "balanced", slots: { quality: "gpt-4o", balanced: "gpt-4o-mini", fast: "gpt-4o-mini" }, stream: true, webEnabled: false });
  const driver = aiDriver || createOpenAiDriver({ getConfig: () => aiConfigSignal.peek() });
  const kernel = createKernel({ storage: storage || createMemoryStorageHAL(), aiDriver: driver });
  const savedCfg = await kernel.kv.get("ai", "config");
  if (savedCfg && typeof savedCfg === "object") aiConfigSignal.set({ ...aiConfigSignal.peek(), ...savedCfg });
  const savedSecrets = await kernel.kv.get("secrets", "keys");
  if (savedSecrets && typeof savedSecrets === "object") {
    for (const [k, v] of Object.entries(savedSecrets)) {
      if (v) kernel.vault.set(k, String(v));
    }
  }
  const plugins = createPluginHost(kernel);
  if (typeof window !== "undefined") {
    window.CWPluginHost = plugins;
  }
  return { kernel, plugins, aiConfigSignal };
}

export async function restorePersistedPlugins({ kernel, plugins }) {
  const saved = await kernel.kv.get("plugins", "installed");
  if (!Array.isArray(saved) || !saved.length) return 0;
  let restored = 0;
  for (const item of saved) {
    if (!item?.code) continue;
    try {
      if (item.sandboxed && item.id && plugins.registerSandboxed) {
        plugins.registerSandboxed(item.id, item.code);
      } else {
        const fn = new Function(item.code);
        fn();
      }
      if (item.active !== false && item.id) {
        await plugins.activate(item.id);
      }
      restored++;
    } catch (_err) {}
  }
  return restored;
}

if (typeof document !== "undefined") {
  resolveBrowserStorage().then(({ storage, persistent }) =>
    bootWorkshop({ storage }).then(({ kernel, plugins, aiConfigSignal }) =>
      mountSignalRenderer({ kernel, plugins, aiConfigSignal, persistent }).then(async (ui) => {
        plugins.attachUI?.(ui);
        mountVersionHistory({ kernel, ui });
        mountFulltextSearch({ kernel, ui });
        mountCharacterMergeSplit({ kernel, ui });
        mountWorldbookTools({ kernel, ui });
        mountPromptLab({ kernel, ui });
        mountFieldEnhancePreview({ kernel, ui });
        mountWorldbookRegexAi({ kernel, ui });
        const naiCache = mountAvatarSeedGallery({ kernel, ui });
        mountNaiImageDriver({ kernel, ui, naiCache });
        mountFinalParitySuite({ kernel, ui });
        mountUxPolish({ kernel, ui });
        mountSettingsProvidersAndUiBridge({ kernel, ui, aiConfigSignal });
        mountCoreActionsParity({ kernel, ui, aiConfigSignal });
        mountRphubP1Parity({ kernel, ui, aiConfigSignal });
        await restorePersistedPlugins({ kernel, plugins });
        ui.refreshPluginList?.();
        // Global error & unhandledrejection guard with 3000ms dedup
        let lastErrMsg = "";
        let lastErrAt = 0;
        const reportGlobalErr = (prefix, err) => {
          const msg = String(err?.message || err || "未知错误").slice(0, 140);
          const now = Date.now();
          if (msg === lastErrMsg && now - lastErrAt < 3000) return;
          lastErrMsg = msg;
          lastErrAt = now;
          ui.toast(`${prefix}: ${msg}`, "error");
        };
        window.addEventListener("error", (ev) => reportGlobalErr("运行出错", ev.error || ev.message));
        window.addEventListener("unhandledrejection", (ev) => reportGlobalErr("后台任务失败", ev.reason));
        if (!persistent) {
          ui.toast("当前浏览器环境禁用 IndexedDB（如 content:// 临时打开），刷新将丢失数据，请使用导出备份", "error");
        }
      })
    )
  );
}
