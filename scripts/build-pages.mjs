import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function buildPagesBundle({
  root = process.cwd(),
  outDir = path.join(root, ".pages-dist"),
} = {}) {
  const singleFileName = "角色卡工坊 Canary 0.1.5.1.html";
  const srcHtmlPath = path.join(root, "dist", singleFileName);
  const srcPluginDir = path.join(root, "CW-plugin");
  const srcRegistryPath = path.join(srcPluginDir, "registry.json");

  if (!fs.existsSync(srcHtmlPath)) {
    throw new Error(`Missing built single-file HTML: ${srcHtmlPath}. Run 'npm run build' first.`);
  }
  if (!fs.existsSync(srcRegistryPath)) {
    throw new Error(`Missing plugin registry: ${srcRegistryPath}`);
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  const outPluginDir = path.join(outDir, "CW-plugin");
  fs.mkdirSync(outPluginDir, { recursive: true });

  const rawRegistry = JSON.parse(fs.readFileSync(srcRegistryPath, "utf8"));
  const piPluginPath = path.join(srcPluginDir, "pi-harness-plugin.js");
  const piBytes = fs.readFileSync(piPluginPath);
  const piHash = crypto.createHash("sha256").update(piBytes).digest("hex").slice(0, 8);
  const piEntry = (rawRegistry.plugins || []).find((p) => p && p.id === "pi-harness");
  const hostedVersion = `${piEntry?.version || "0.1.5.1"}-${piHash}`;

  const hostedRegistry = {
    ...rawRegistry,
    plugins: (rawRegistry.plugins || []).map((item) => {
      const fileName = path.basename(String(item.url || ""));
      return {
        ...item,
        url: `./CW-plugin/${fileName}`,
      };
    }),
  };
  fs.writeFileSync(path.join(outPluginDir, "registry.json"), JSON.stringify(hostedRegistry, null, 2) + "\n", "utf8");

  for (const ent of fs.readdirSync(srcPluginDir, { withFileTypes: true })) {
    if (!ent.isFile()) continue;
    if (ent.name === "registry.json") continue;
    if (ent.name.endsWith(".js") || ent.name.endsWith(".txt")) {
      fs.copyFileSync(path.join(srcPluginDir, ent.name), path.join(outPluginDir, ent.name));
    }
  }

  const rawHtml = fs.readFileSync(srcHtmlPath, "utf8");
  fs.writeFileSync(path.join(outDir, singleFileName), rawHtml, "utf8");

  const hostedCfg = {
    registryUrl: "./CW-plugin/registry.json",
    defaultPluginId: "pi-harness",
    defaultPluginUrl: "./CW-plugin/pi-harness-plugin.js",
    defaultWorkspaceId: "pi-workspace",
    version: hostedVersion,
  };
  const cfgScript = `<script>window.__CW_HOSTED_CONFIG__=${JSON.stringify(hostedCfg).replace(/</g, "\\u003c")};</script>\n`;
  const scriptIdx = rawHtml.indexOf("<script>");
  if (scriptIdx < 0) {
    throw new Error("Unable to locate <script> tag in built HTML");
  }
  const indexHtml = rawHtml.slice(0, scriptIdx) + cfgScript + rawHtml.slice(scriptIdx);
  fs.writeFileSync(path.join(outDir, "index.html"), indexHtml, "utf8");

  const headersTxt = [
    "/index.html",
    "  Cache-Control: public, max-age=0, must-revalidate",
    "/CW-plugin/*",
    "  Cache-Control: public, max-age=0, must-revalidate",
    "  Access-Control-Allow-Origin: *",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(outDir, "_headers"), headersTxt, "utf8");

  return {
    outDir,
    hostedVersion,
    indexBytes: Buffer.byteLength(indexHtml),
    pluginCount: hostedRegistry.plugins.length,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const res = buildPagesBundle();
  console.log(`Built Cloudflare Pages bundle: ${res.outDir} (index: ${res.indexBytes} bytes, plugins: ${res.pluginCount}, version: ${res.hostedVersion})`);
}
