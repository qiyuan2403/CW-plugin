import fs from "node:fs";
import path from "node:path";

const root = process.cwd(), outDir = path.join(root, "dist");
fs.mkdirSync(outDir, { recursive: true });

function parseExports(code) {
  const names = new Set();
  for (const m of code.matchAll(/^\s*export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/gm)) names.add(m[1]);
  for (const m of code.matchAll(/^\s*export\s*\{([^}]+)\}/gm)) {
    for (const p of m[1].split(",")) { const c = p.trim().split(/\s+as\s+/).pop().trim(); if (c) names.add(c); }
  }
  return names;
}

export function bundleEsmScoped(entryFile) {
  const visited = new Map(), ordered = [], exportsByFile = new Map(), errors = [];

  function visit(filePath) {
    const abs = path.resolve(filePath);
    if (visited.has(abs)) return visited.get(abs);
    const id = visited.size;
    visited.set(abs, id);
    const code = fs.readFileSync(abs, "utf-8"), dir = path.dirname(abs);
    exportsByFile.set(abs, parseExports(code));
    const deps = new Map();
    for (const m of code.matchAll(/^import\s+([^;]*?)\s+from\s+["'](\.[^"']+)["'];?[ \t]*$/gm)) {
      const target = path.resolve(dir, m[2]);
      if (!fs.existsSync(target)) { errors.push(`Missing module: ${path.relative(root, abs)} -> ${m[2]}`); continue; }
      const depId = visit(target);
      deps.set(m[2], depId);
      const brace = m[1].trim().match(/\{([^}]+)\}/);
      if (brace) {
        const ex = exportsByFile.get(target) || new Set();
        for (const item of brace[1].split(",")) {
          const name = item.trim().split(/\s+as\s+/)[0].trim();
          if (name && !ex.has(name)) errors.push(`Broken import: "${name}" not exported by ${path.relative(root, target)} (imported in ${path.relative(root, abs)})`);
        }
      }
    }
    ordered.push({ id, abs, code, deps });
    return id;
  }

  const entryId = visit(entryFile);
  if (errors.length) throw new Error("Build-time module contract check failed:\n  - " + errors.join("\n  - "));

  const factories = ordered.map(({ id, abs, code, deps }) => {
    const exportedNames = new Set();
    let transformed = code.replace(/^import\s+([^;]*?)\s+from\s+["'](\.[^"']+)["'];?[ \t]*$/gm, (_, spec, relSpec) => {
      const depId = deps.get(relSpec);
      const trimmed = spec.trim();
      const brace = trimmed.match(/^\{([^}]+)\}$/);
      if (brace) {
        const bindings = brace[1].split(",").map((x) => x.trim()).filter(Boolean).map((x) => {
          if (/\s+as\s+/.test(x)) {
            const [orig, alias] = x.split(/\s+as\s+/).map((t) => t.trim());
            return `${orig}: ${alias}`;
          }
          return x;
        }).join(", ");
        return `const { ${bindings} } = __req(${depId});`;
      }
      if (trimmed.startsWith("* as ")) {
        return `const ${trimmed.slice(5).trim()} = __req(${depId});`;
      }
      return `const ${trimmed} = __req(${depId}).default;`;
    });

    transformed = transformed
      .replace(/^\s*export\s+default\s+/gm, "exports.default = ")
      .replace(/^\s*export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+))/gm, (_, name) => {
        exportedNames.add(name);
        return "";
      })
      .replace(/^\s*export\s*\{([^}]*)\}\s*;?[ \t]*$/gm, (_, list) => {
        return list.split(",").map((item) => item.trim()).filter(Boolean).map((item) => {
          const parts = item.split(/\s+as\s+/).map((t) => t.trim());
          return parts.length === 2 ? `exports.${parts[1]} = ${parts[0]};` : `exports.${parts[0]} = ${parts[0]};`;
        }).join(" ");
      });

    const tailExports = [...exportedNames].map((n) => `exports.${n} = ${n};`).join(" ");
    return `${id}: function(exports, __req) {\n/* ${path.relative(root, abs)} */\n${transformed.trim()}\n${tailExports}\n}`;
  });

  const runtime = `(function(){\n"use strict";\nconst __mods = {\n${factories.join(",\n")}\n};\nconst __cache = {};\nfunction __req(id){ if(__cache[id]) return __cache[id]; const ex = (__cache[id] = {}); __mods[id](ex, __req); return ex; }\n__req(${entryId});\n})();`;
  return { js: runtime, ordered };
}

const css = fs.readFileSync(path.join(root, "src/ui/styles.css"), "utf-8");
const body = fs.readFileSync(path.join(root, "src/ui/body.html"), "utf-8");
const { js, ordered } = bundleEsmScoped(path.join(root, "src/app.js"));

const definedIds = new Set([...body.matchAll(/\bid=["']([^"']+)["']/g)].map((m) => m[1]));
for (const { code } of ordered) {
  for (const m of code.matchAll(/\bid=(?:\\?["'])([A-Za-z0-9_-]+)(?:\\?["'])/g)) definedIds.add(m[1]);
  for (const m of code.matchAll(/\.id\s*=\s*["']([A-Za-z0-9_-]+)["']/g)) definedIds.add(m[1]);
}
const missingIds = [];
for (const { abs, code } of ordered) {
  const rel = path.relative(root, abs);
  for (const pat of [/getElementById\(\s*["']([A-Za-z0-9_-]+)["']\s*\)/g, /(?:^|[^\w$])(?:\$|byId)\(\s*["']#?([A-Za-z0-9_-]+)["']\s*\)/g, /querySelector\(\s*["']#([A-Za-z0-9_-]+)["']\s*\)/g]) {
    for (const m of code.matchAll(pat)) if (!definedIds.has(m[1])) missingIds.push(`#${m[1]} in ${rel}`);
  }
}
if (missingIds.length) throw new Error("Build-time DOM-ID contract check failed:\n  - " + [...new Set(missingIds)].sort().join("\n  - "));
try { new Function(js); } catch (e) { throw new Error("Build-time JS syntax check failed: " + e.message); }

const html = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover" />
  <title>角色卡工坊 Canary 0.1.5.0 (Production Ideal)</title>
  <style>${css.replace(/<\/style/gi, "<\\/style")}</style>
</head>
<body>
${body}
<script>${js.replace(/<\/script/gi, "<\\/script")}</script>
</body>
</html>
`;

const outFile = path.join(outDir, "角色卡工坊 Canary 0.1.5.0.html");
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  fs.writeFileSync(outFile, html, "utf-8");
  console.log(`Built scoped-module single-file HTML (guardrails PASS): ${outFile} (${Buffer.byteLength(html)} bytes, ${ordered.length} isolated modules)`);
}
