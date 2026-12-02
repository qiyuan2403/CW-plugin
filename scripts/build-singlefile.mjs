import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const outDir = path.join(root, "dist");
fs.mkdirSync(outDir, { recursive: true });

function parseExports(code) {
  const names = new Set();
  for (const m of code.matchAll(/^\s*export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/gm)) {
    names.add(m[1]);
  }
  for (const m of code.matchAll(/^\s*export\s*\{([^}]+)\}/gm)) {
    for (const part of m[1].split(",")) {
      const cleaned = part.trim().split(/\s+as\s+/).pop().trim();
      if (cleaned) names.add(cleaned);
    }
  }
  return names;
}

function bundleEsmOffline(entryFile) {
  const visited = new Set();
  const ordered = [];
  const exportsByFile = new Map();
  const errors = [];

  function visit(filePath) {
    const abs = path.resolve(filePath);
    if (visited.has(abs)) return;
    visited.add(abs);
    const code = fs.readFileSync(abs, "utf-8");
    exportsByFile.set(abs, parseExports(code));
    const dir = path.dirname(abs);
    const importRe = /^import\s+([^;]*?)\s+from\s+["'](\.[^"']+)["'];?[ \t]*$/gm;
    let m;
    while ((m = importRe.exec(code)) !== null) {
      const spec = m[1].trim();
      const target = path.resolve(dir, m[2]);
      if (!fs.existsSync(target)) {
        errors.push(`Missing module: ${path.relative(root, abs)} -> ${m[2]}`);
        continue;
      }
      visit(target);
      const braceMatch = spec.match(/\{([^}]+)\}/);
      if (braceMatch) {
        const targetExports = exportsByFile.get(target) || new Set();
        for (const item of braceMatch[1].split(",")) {
          const importedName = item.trim().split(/\s+as\s+/)[0].trim();
          if (importedName && !targetExports.has(importedName)) {
            errors.push(`Broken import: "${importedName}" not exported by ${path.relative(root, target)} (imported in ${path.relative(root, abs)})`);
          }
        }
      }
    }
    ordered.push({ abs, code });
  }

  visit(entryFile);
  // Build-time zero top-level symbol collision gate (prevents flat-IIFE shadowing like I3)
  const topDecls = new Map();
  for (const { abs, code } of ordered) {
    const rel = path.relative(root, abs);
    for (const m of code.matchAll(/^(?:export\s+)?(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/gm)) {
      const name = m[1];
      if (!topDecls.has(name)) topDecls.set(name, []);
      topDecls.get(name).push(rel);
    }
  }
  for (const [name, files] of topDecls.entries()) {
    if (files.length > 1) {
      errors.push(`Top-level symbol collision "${name}" in: ${files.join(", ")}`);
    }
  }
  if (errors.length) {
    throw new Error("Build-time module contract check failed:\n  - " + errors.join("\n  - "));
  }

  const chunks = ordered.map(({ abs, code }) => {
    const cleaned = code
      .replace(/^import\s+[^;]*?\s+from\s+["'][^"']+["'];?[ \t]*$/gm, "")
      .replace(/^export\s+default\s+/gm, "")
      .replace(/^export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/gm, "");
    return `/* === ${path.relative(root, abs)} === */\n${cleaned.trim()}\n`;
  });

  return { js: `(function(){\n"use strict";\n${chunks.join("\n")}\n})();`, ordered };
}

const css = fs.readFileSync(path.join(root, "src/ui/styles.css"), "utf-8");
const body = fs.readFileSync(path.join(root, "src/ui/body.html"), "utf-8");
const { js, ordered } = bundleEsmOffline(path.join(root, "src/app.js"));

// Build-time DOM-ID static gate
const definedIds = new Set([...body.matchAll(/\bid=["']([^"']+)["']/g)].map((m) => m[1]));
for (const { code } of ordered) {
  for (const m of code.matchAll(/\bid=(?:\\?["'])([A-Za-z0-9_-]+)(?:\\?["'])/g)) definedIds.add(m[1]);
  for (const m of code.matchAll(/\.id\s*=\s*["']([A-Za-z0-9_-]+)["']/g)) definedIds.add(m[1]);
}
const missingIds = [];
for (const { abs, code } of ordered) {
  const rel = path.relative(root, abs);
  for (const pat of [
    /getElementById\(\s*["']([A-Za-z0-9_-]+)["']\s*\)/g,
    /(?:^|[^\w$])\$\(\s*["']#?([A-Za-z0-9_-]+)["']\s*\)/g,
    /querySelector\(\s*["']#([A-Za-z0-9_-]+)["']\s*\)/g,
  ]) {
    for (const m of code.matchAll(pat)) {
      if (!definedIds.has(m[1])) missingIds.push(`#${m[1]} in ${rel}`);
    }
  }
}
if (missingIds.length) {
  throw new Error("Build-time DOM-ID contract check failed:\n  - " + [...new Set(missingIds)].sort().join("\n  - "));
}

// Build-time full-bundle JS syntax gate
try { new Function(js); } catch (e) { throw new Error("Build-time JS syntax check failed: " + e.message); }

const html = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover" />
  <title>角色卡工坊 Canary 0.1.5.0</title>
  <style>${css}</style>
</head>
<body>
${body}
<script>${js.replace(/<\/script/gi, "<\\/script")}</script>
</body>
</html>
`;

const outFile = path.join(outDir, "角色卡工坊 Canary 0.1.5.0.html");
fs.writeFileSync(outFile, html, "utf-8");
console.log(`Built 1:1 UI single-file HTML (guardrails PASS): ${outFile} (${Buffer.byteLength(html)} bytes)`);
