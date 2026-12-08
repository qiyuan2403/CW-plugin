import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { remapPluginRegistryItemsForUrl } from "../src/ui/signal-renderer.js";
import { mergePersistedFrameworksWithBuiltins } from "../src/ui/workshop-store.js";
import { getBuiltinPresetFrameworks } from "../src/kernel/rphub-prompts.js";
import { bootWorkshop, restorePersistedPlugins, bootstrapHostedWorkspace } from "../src/app.js";
import { normalizeApiBaseUrl, sanitizeApiKey } from "../src/runtime/ai-driver.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { buildPagesBundle } from "../scripts/build-pages.mjs";
import os from "node:os";

test("v49: CW-plugin/registry.json matches CW-plugin/*.js files and valid syntax", () => {
  const regPath = new URL("../CW-plugin/registry.json", import.meta.url);
  const reg = JSON.parse(fs.readFileSync(regPath, "utf8"));
  assert.equal(reg.schemaVersion, 1);
  assert.ok(Array.isArray(reg.plugins) && reg.plugins.length >= 3);

  for (const item of reg.plugins) {
    assert.ok(item.id && item.name && item.url && item.mirrorUrl);
    assert.equal(item.version, "0.1.5.1");
    const fname = path.basename(item.url);
    const localPath = new URL(`../CW-plugin/${fname}`, import.meta.url);
    assert.ok(fs.existsSync(localPath), `Missing plugin file in CW-plugin/: ${fname}`);
    const code = fs.readFileSync(localPath, "utf8");
    assert.doesNotThrow(() => new Function(code), `Invalid JS syntax in CW-plugin/${fname}`);
    assert.ok(code.includes(item.id), `Plugin ${fname} must register id ${item.id}`);
  }

  // Beta branch registry URL remaps same-repo /main/ plugin URLs (including slash branch names!)
  const betaUrl = "https://raw.githubusercontent.com/qiyuan2403/CW-plugin/feat/author-craft-polish/CW-plugin/registry.json";
  const remapped = remapPluginRegistryItemsForUrl(reg.plugins, betaUrl);
  assert.equal(
    remapped[0].url,
    "https://raw.githubusercontent.com/qiyuan2403/CW-plugin/feat/author-craft-polish/CW-plugin/pi-harness-plugin.js"
  );
  assert.equal(
    remapped[0].mirrorUrl,
    "https://cdn.jsdelivr.net/gh/qiyuan2403/CW-plugin@feat/author-craft-polish/CW-plugin/pi-harness-plugin.js"
  );
});

test("v49-upgrade: Legacy persisted preset frameworks seamlessly gain new built-in items/frameworks while preserving user edits", () => {
  const builtins = getBuiltinPresetFrameworks();
  const legacySaved = [
    {
      id: "fw_default",
      name: "旧版默认预设",
      items: [
        { id: "rphub_preamble", name: "自定义总纲", enabled: false, target: "all", content: "USER_EDITED_PREAMBLE" },
        { id: "rphub_fields", name: "字段规范", enabled: true, target: "all", content: builtins[0].items.find((x) => x.id === "rphub_fields").content },
      ],
    },
  ];
  const m1 = mergePersistedFrameworksWithBuiltins(legacySaved, builtins, null);
  assert.equal(m1.changed, true);
  // Newly added fw_st_clean framework appended
  assert.ok(m1.frameworks.some((f) => f.id === "fw_st_clean"));
  const def = m1.frameworks.find((f) => f.id === "fw_default");
  // Missing rphub_nsfw item backfilled
  assert.ok(def.items.some((x) => x.id === "rphub_nsfw"));
  // User-edited preamble content & disabled toggle preserved
  const pre = def.items.find((x) => x.id === "rphub_preamble");
  assert.equal(pre.content, "USER_EDITED_PREAMBLE");
  assert.equal(pre.enabled, false);
});

test("v49-pages: buildPagesBundle outputs same-origin registry & bootstrapHostedWorkspace handles auto-mount, form preference, and upgrades", async () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "cw-pages-test-"));
  try {
    const bundle = buildPagesBundle({ outDir: tmpOut });
    assert.ok(fs.existsSync(path.join(tmpOut, "index.html")));
    assert.ok(fs.existsSync(path.join(tmpOut, "_headers")));
    const hostedReg = JSON.parse(fs.readFileSync(path.join(tmpOut, "CW-plugin/registry.json"), "utf8"));
    assert.equal(hostedReg.plugins[0].url, `./CW-plugin/pi-harness-plugin.js?v=${encodeURIComponent(bundle.hostedVersion)}`);
    assert.match(hostedReg.plugins[0].mirrorUrl, /^https:\/\/cdn\.jsdelivr\.net\//);
    const indexHtml = fs.readFileSync(path.join(tmpOut, "index.html"), "utf8");
    assert.ok(indexHtml.includes("window.__CW_HOSTED_CONFIG__="));
    assert.ok(!indexHtml.includes("modal-maintainer-notice"), "deleted maintainer notice modal must not exist");

    const storage = createMemoryStorageHAL();
    let switchedTo = [];
    const mockPluginCode = `
      window.CWPluginHost.register("pi-harness", (ctx) => {
        ctx.ui.mountWorkspace({ id: "pi-workspace", label: "Pi 工作台" });
        return { ver: __TEST_PI_VER__ };
      });
    `;
    let remoteVer = "v1";
    const prevWin = globalThis.window;
    const boot1 = await bootWorkshop({ storage });
    const origSwitch1 = boot1.plugins.switchWorkspace;
    const wrappedPlugins1 = {
      ...boot1.plugins,
      switchWorkspace: (id) => { switchedTo.push(id); return origSwitch1(id); },
    };
    globalThis.window = { CWPluginHost: boot1.plugins };
    globalThis.__TEST_PI_VER__ = "v1";
    try {
      // 1. Brand-new visitor: auto-installs pi-harness and switches to pi-workspace
      await restorePersistedPlugins({ plugins: wrappedPlugins1 });
      await bootstrapHostedWorkspace({
        kernel: boot1.kernel,
        plugins: wrappedPlugins1,
        hostedConfig: {
          registryUrl: "./CW-plugin/registry.json",
          defaultPluginId: "pi-harness",
          defaultPluginUrl: "./CW-plugin/pi-harness-plugin.js",
          defaultWorkspaceId: "pi-workspace",
          version: `0.1.5.1-${remoteVer}`,
        },
        fetcher: async () => ({ ok: true, text: async () => mockPluginCode }),
      });
      assert.equal(boot1.plugins.status("pi-harness")?.active, true);
      assert.deepEqual(switchedTo, ["pi-workspace"]);
      assert.equal(await boot1.kernel.kv.get("plugins", "registryUrl"), "./CW-plugin/registry.json");

      // 2. User explicitly switches back to form -> reload respects 'form' AND silently upgrades active plugin on version bump
      boot1.kernel.events.emit("workspace:changed", { id: null });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(await boot1.kernel.kv.get("ui", "last_workspace"), "form");

      switchedTo = [];
      remoteVer = "v2";
      globalThis.__TEST_PI_VER__ = "v2";
      const boot2 = await bootWorkshop({ storage });
      globalThis.window = { CWPluginHost: boot2.plugins };
      let fetchCalls = 0;
      const wrappedPlugins2 = {
        ...boot2.plugins,
        switchWorkspace: (id) => { switchedTo.push(id); return boot2.plugins.switchWorkspace(id); },
      };
      await restorePersistedPlugins({ plugins: wrappedPlugins2 });
      await bootstrapHostedWorkspace({
        kernel: boot2.kernel,
        plugins: wrappedPlugins2,
        hostedConfig: {
          registryUrl: "./CW-plugin/registry.json",
          defaultPluginId: "pi-harness",
          defaultPluginUrl: "./CW-plugin/pi-harness-plugin.js",
          defaultWorkspaceId: "pi-workspace",
          version: `0.1.5.1-${remoteVer}`,
        },
        fetcher: async () => { fetchCalls++; return { ok: true, text: async () => mockPluginCode }; },
      });
      assert.equal(fetchCalls, 1, "version bump upgrades active hosted plugin");
      assert.deepEqual(switchedTo, [], "explicit form preference must not be overridden on reload");

      // 3. User disables pi-harness -> future version bump must NOT re-enable it
      await boot2.plugins.setEnabled("pi-harness", false);
      remoteVer = "v3";
      fetchCalls = 0;
      await bootstrapHostedWorkspace({
        kernel: boot2.kernel,
        plugins: wrappedPlugins2,
        hostedConfig: {
          defaultPluginId: "pi-harness",
          defaultPluginUrl: "./CW-plugin/pi-harness-plugin.js",
          defaultWorkspaceId: "pi-workspace",
          version: `0.1.5.1-${remoteVer}`,
        },
        fetcher: async () => { fetchCalls++; return { ok: true, text: async () => mockPluginCode }; },
      });
      assert.equal(fetchCalls, 0, "disabled plugin must not be force-reinstalled");
      assert.equal(boot2.plugins.status("pi-harness")?.active, false);
    } finally {
      delete globalThis.__TEST_PI_VER__;
      if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    }
    assert.ok(bundle.indexBytes > 700000);
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test("v49-input-hygiene: normalizeApiBaseUrl strips endpoint suffixes & sanitizeApiKey strips zero-width/Bearer and blocks full-width chars", () => {
  assert.equal(normalizeApiBaseUrl("https://api.deepseek.com/v1/chat/completions/"), "https://api.deepseek.com/v1");
  assert.equal(normalizeApiBaseUrl("\u200Bhttps://example.com/v1/models\r\n"), "https://example.com/v1");
  assert.equal(normalizeApiBaseUrl("https://api.anthropic.com/v1/messages"), "https://api.anthropic.com/v1");
  assert.equal(normalizeApiBaseUrl("https://sta1n.ai/v1///"), "https://sta1n.ai/v1");

  assert.equal(sanitizeApiKey(" \u200BBearer sk-abc_123-XYZ\uFEFF\r\n "), "sk-abc_123-XYZ");
  assert.equal(sanitizeApiKey(""), "");
  assert.throws(() => sanitizeApiKey("sk-中文密钥123"), /纯英文数字密钥/);
  assert.throws(() => sanitizeApiKey("sk-abc 123"), /纯英文数字密钥/);
});
