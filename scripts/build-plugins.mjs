import fs from "node:fs";
import path from "node:path";
import { bundleEsmScoped } from "./build-singlefile.mjs";

const root = process.cwd();
const PLUGINS = [
  { entry: "CW-plugin/src/pi-harness/ui.js", out: "CW-plugin/pi-harness-plugin.js" },
];

for (const p of PLUGINS) {
  const entryAbs = path.join(root, p.entry);
  if (!fs.existsSync(entryAbs)) continue;
  const { js, ordered } = bundleEsmScoped(entryAbs);
  try { new Function(js); } catch (e) { throw new Error(`Build-time plugin syntax check failed (${p.out}): ${e.message}`); }
  const outAbs = path.join(root, p.out);
  fs.writeFileSync(outAbs, js + "\n", "utf-8");
  console.log(`Built external plugin: ${outAbs} (${Buffer.byteLength(js)} bytes, ${ordered.length} modules)`);
}
