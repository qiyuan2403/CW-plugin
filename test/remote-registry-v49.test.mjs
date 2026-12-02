import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

test("v49: CW-plugin/registry.json matches CW-plugin/*.js files and valid syntax", () => {
  const regPath = new URL("../CW-plugin/registry.json", import.meta.url);
  const reg = JSON.parse(fs.readFileSync(regPath, "utf8"));
  assert.equal(reg.schemaVersion, 1);
  assert.ok(Array.isArray(reg.plugins) && reg.plugins.length >= 3);

  for (const item of reg.plugins) {
    assert.ok(item.id && item.name && item.url && item.mirrorUrl);
    const fname = path.basename(item.url);
    const localPath = new URL(`../CW-plugin/${fname}`, import.meta.url);
    assert.ok(fs.existsSync(localPath), `Missing plugin file in CW-plugin/: ${fname}`);
    const code = fs.readFileSync(localPath, "utf8");
    assert.doesNotThrow(() => new Function(code), `Invalid JS syntax in CW-plugin/${fname}`);
    assert.ok(code.includes(item.id), `Plugin ${fname} must register id ${item.id}`);
  }
});
