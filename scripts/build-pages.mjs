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
  const rawHtml = fs.readFileSync(srcHtmlPath, "utf8");
  const pluginFiles = fs.readdirSync(srcPluginDir, { withFileTypes: true })
    .filter((ent) => ent.isFile() && ent.name !== "registry.json" && (ent.name.endsWith(".js") || ent.name.endsWith(".txt")))
    .map((ent) => ent.name)
    .sort();

  const bundleHasher = crypto.createHash("sha256");
  bundleHasher.update("html:");
  bundleHasher.update(rawHtml);
  for (const fname of pluginFiles) {
    if (!fname.endsWith(".js")) continue;
    bundleHasher.update(`\nplugin:${fname}:`);
    bundleHasher.update(fs.readFileSync(path.join(srcPluginDir, fname)));
  }
  const bundleHash = bundleHasher.digest("hex").slice(0, 8);
  const piEntry = (rawRegistry.plugins || []).find((p) => p && p.id === "pi-harness");
  const hostedVersion = `${piEntry?.version || "0.1.5.1"}-${bundleHash}`;

  const hostedRegistry = {
    ...rawRegistry,
    plugins: (rawRegistry.plugins || []).map((item) => {
      const fileName = path.basename(String(item.url || ""));
      return {
        ...item,
        url: `./CW-plugin/${fileName}?v=${encodeURIComponent(hostedVersion)}`,
      };
    }),
  };
  fs.writeFileSync(path.join(outPluginDir, "registry.json"), JSON.stringify(hostedRegistry, null, 2) + "\n", "utf8");

  for (const fname of pluginFiles) {
    fs.copyFileSync(path.join(srcPluginDir, fname), path.join(outPluginDir, fname));
  }

  fs.writeFileSync(path.join(outDir, singleFileName), rawHtml, "utf8");

  const iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="cwBg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#4f46e5"/>
      <stop offset="100%" stop-color="#7c3aed"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="112" fill="url(#cwBg)"/>
  <rect x="96" y="88" width="320" height="336" rx="32" fill="#ffffff" fill-opacity="0.14" stroke="#ffffff" stroke-opacity="0.45" stroke-width="10"/>
  <circle cx="256" cy="204" r="54" fill="#ffffff" fill-opacity="0.92"/>
  <path d="M162 346c0-46 42-76 94-76s94 30 94 76" fill="none" stroke="#ffffff" stroke-width="24" stroke-linecap="round"/>
</svg>
`;
  fs.writeFileSync(path.join(outDir, "icon.svg"), iconSvg, "utf8");

  const manifestObj = {
    name: "角色卡工坊",
    short_name: "角色卡工坊",
    description: "RP-Hub 与 SillyTavern 双端角色卡创作、审卡与试聊工坊",
    start_url: "./index.html",
    scope: "./",
    display: "standalone",
    background_color: "#0f172a",
    theme_color: "#4f46e5",
    icons: [
      {
        src: "./icon.svg",
        sizes: "any",
        type: "image/svg+xml",
        purpose: "any maskable",
      },
    ],
  };
  fs.writeFileSync(path.join(outDir, "manifest.webmanifest"), JSON.stringify(manifestObj, null, 2) + "\n", "utf8");

  const precacheUrls = [
    "./",
    "./index.html",
    "./manifest.webmanifest",
    "./icon.svg",
    "./CW-plugin/registry.json",
    "./CW-plugin/pi-harness-plugin.js",
    "./CW-plugin/vector-db-plugin.js",
    "./CW-plugin/mobile-console-plugin.js",
  ];
  const swJs = `const CACHE_NAME = ${JSON.stringify(`cw-workshop-${hostedVersion}`)};
const PRECACHE_URLS = ${JSON.stringify(precacheUrls, null, 2)};

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.all(PRECACHE_URLS.map((u) => cache.add(u).catch(() => {}))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (!req || req.method !== "GET") return;
  let url;
  try { url = new URL(req.url); } catch { return; }
  // Strictly ignore external origins (LLM APIs, GitHub Gist, WebDAV, NAI, etc.)
  if (url.origin !== self.location.origin) return;
  event.respondWith(
    fetch(req)
      .then((resp) => {
        if (resp && resp.ok && resp.type === "basic") {
          const copy = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return resp;
      })
      .catch(() => caches.match(req)
        .then((hit) => hit || caches.match(req, { ignoreSearch: true }))
        .then((hit) => hit || (req.mode === "navigate" ? caches.match("./index.html") : undefined)))
  );
});
`;
  fs.writeFileSync(path.join(outDir, "sw.js"), swJs, "utf8");

  const hostedCfg = {
    registryUrl: `./CW-plugin/registry.json?v=${encodeURIComponent(hostedVersion)}`,
    defaultPluginId: "pi-harness",
    defaultPluginUrl: `./CW-plugin/pi-harness-plugin.js?v=${encodeURIComponent(hostedVersion)}`,
    defaultWorkspaceId: "pi-workspace",
    version: hostedVersion,
  };
  const pwaHeadTags = [
    `  <link rel="manifest" href="./manifest.webmanifest" />`,
    `  <link rel="icon" type="image/svg+xml" href="./icon.svg" />`,
    `  <meta name="theme-color" content="#4f46e5" />`,
    `  <meta name="apple-mobile-web-app-capable" content="yes" />`,
    `  <meta name="apple-mobile-web-app-title" content="角色卡工坊" />`,
  ].join("\n") + "\n";
  const cfgScript = `<script>window.__CW_HOSTED_CONFIG__=${JSON.stringify(hostedCfg).replace(/</g, "\\u003c")};if("serviceWorker"in navigator&&(location.protocol==="https:"||location.hostname==="localhost"||location.hostname==="127.0.0.1")){navigator.serviceWorker.register("./sw.js").catch(function(){});}</script>\n`;
  const headCloseIdx = rawHtml.indexOf("</head>");
  if (headCloseIdx < 0) {
    throw new Error("Unable to locate </head> tag in built HTML");
  }
  const htmlWithPwaHead = rawHtml.slice(0, headCloseIdx) + pwaHeadTags + rawHtml.slice(headCloseIdx);
  const scriptIdx = htmlWithPwaHead.indexOf("<script>");
  if (scriptIdx < 0) {
    throw new Error("Unable to locate <script> tag in built HTML");
  }
  const indexHtml = htmlWithPwaHead.slice(0, scriptIdx) + cfgScript + htmlWithPwaHead.slice(scriptIdx);
  fs.writeFileSync(path.join(outDir, "index.html"), indexHtml, "utf8");

  const headersTxt = [
    "/index.html",
    "  Cache-Control: public, max-age=0, must-revalidate",
    "/sw.js",
    "  Cache-Control: public, max-age=0, must-revalidate",
    "/manifest.webmanifest",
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
