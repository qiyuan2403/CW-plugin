import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { remapPluginRegistryItemsForUrl } from "../src/ui/signal-renderer.js";
import { mergePersistedFrameworksWithBuiltins } from "../src/ui/workshop-store.js";
import { getBuiltinPresetFrameworks } from "../src/kernel/rphub-prompts.js";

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
