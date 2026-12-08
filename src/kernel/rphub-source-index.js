const RPHUB_SRC_KV_NS = "rphub_source";
const RPHUB_SRC_DEFAULT_REPO = "STA1N156/RP-Hub";
const RPHUB_SRC_DEFAULT_BRANCH = "main";
export const RPHUB_SRC_FILES = Object.freeze([
  "assets/js/built-in-content.js",
  "assets/js/core-utils.js",
  "assets/js/data-services.js",
  "assets/js/runtime-services.js",
  "assets/js/api-utils.js",
  "assets/js/ui-components.js",
  "assets/js/app.js",
  "character/index.html",
]);

function rphubSrcShortHash(str) {
  let h = 2166136261 >>> 0;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return h.toString(16).padStart(8, "0");
}

export function rphubSrcExtractVersion(text) {
  const s = String(text || "");
  const rphubMatch = s.match(/RP-Hub\s+v?(\d+\.\d+\.\d+(?:-[0-9a-zA-Z.-]+)?)/i);
  if (rphubMatch) return rphubMatch[1];
  const constMatch = s.match(/(?:APP_VERSION|RPHUB_VERSION|\bversion)\s*[:=]\s*['"]v?(\d+\.\d+\.\d+(?:-[0-9a-zA-Z.-]+)?)['"]/i);
  if (constMatch) return constMatch[1];
  const scrubbed = s
    .replace(/https?:\/\/[^\s"'<>`]+/gi, " ")
    .replace(/\b[a-zA-Z0-9._-]+(?:@|-)\d+\.\d+\.\d+(?:-[0-9a-zA-Z.-]+)?\b/g, " ");
  return (scrubbed.match(/\bv(\d+\.\d+\.\d+(?:-[0-9a-zA-Z.-]+)?)\b/) || [])[1] || "";
}

export function rphubSrcChunkText(filename, text, maxChunkChars = 1400) {
  const raw = String(text || "");
  if (!raw.trim()) return [];
  const lines = raw.split(/\r?\n/), chunks = [];
  let buf = [], bufLen = 0, startLine = 1;
  const flush = (endLine) => {
    const body = buf.join("\n").trim();
    if (body) chunks.push({ file: filename, startLine, endLine, text: body });
    buf = []; bufLen = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isBoundary = /^(?:export\s+)?(?:async\s+)?function\s+|^(?:export\s+)?(?:const|let|var)\s+[A-Z0-9_]{3,}\s*=|^(?:export\s+)?(?:const|let|var)\s+[a-zA-Z_$][\w$]*\s*=\s*(?:async\s*)?(?:\([^)]*\)\s*=>|[a-zA-Z_$][\w$]*\s*=>|function\b)|^<!--|^##+\s+/.test(line.trim());
    if (bufLen > 400 && (isBoundary || bufLen + line.length > maxChunkChars)) { flush(i); startLine = i + 1; }
    buf.push(line); bufLen += line.length + 1;
  }
  flush(lines.length);
  return chunks;
}

async function rphubSrcFetchWithMirror(repo, branch, relPath) {
  let lastErr = null;
  for (const url of [`https://cdn.jsdelivr.net/gh/${repo}@${branch}/${relPath}`, `https://raw.githubusercontent.com/${repo}/${branch}/${relPath}`]) {
    try {
      const resp = await fetch(url, { cache: "no-cache" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return { text: await resp.text(), url, etag: resp.headers?.get?.("etag") || "" };
    } catch (err) { lastErr = err; }
  }
  throw lastErr || new Error(`Failed to fetch ${relPath}`);
}

export function createRphubSourceIndex({ kv }) {
  let writeQueue = Promise.resolve();
  const withWriteLock = (task) => {
    const next = writeQueue.catch(() => {}).then(task);
    writeQueue = next.then(() => {}, () => {});
    return next;
  };
  const loadMeta = async () => (await kv.get(RPHUB_SRC_KV_NS, "meta")) || null;
  const loadChunks = async () => { const l = await kv.get(RPHUB_SRC_KV_NS, "chunks"); return Array.isArray(l) ? l : []; };

  return Object.freeze({
    async status() {
      const [meta, chunks] = await Promise.all([loadMeta(), loadChunks()]);
      return {
        cached: Boolean(meta && chunks.length > 0),
        repo: meta?.repo || RPHUB_SRC_DEFAULT_REPO, branch: meta?.branch || RPHUB_SRC_DEFAULT_BRANCH,
        sha: meta?.sha || "", version: meta?.version || "", updatedAt: meta?.updatedAt || null,
        files: meta?.files || [], chunkCount: chunks.length, totalChars: meta?.totalChars || 0,
      };
    },
    async probeUpdate({ repo = RPHUB_SRC_DEFAULT_REPO, branch = RPHUB_SRC_DEFAULT_BRANCH } = {}) {
      const meta = await loadMeta();
      let remoteTag = "", remoteDate = "", remoteMsg = "", via = "jsdelivr";
      try {
        const resp = await fetch(`https://cdn.jsdelivr.net/gh/${repo}@${branch}/${RPHUB_SRC_FILES[0]}`, { method: "HEAD", cache: "no-cache" });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const etag = String(resp.headers?.get?.("etag") || "").replace(/^W\//i, "").replace(/"/g, "");
        const lm = String(resp.headers?.get?.("last-modified") || ""), cl = String(resp.headers?.get?.("content-length") || "");
        remoteTag = etag || rphubSrcShortHash(`${lm}:${cl}`);
        remoteDate = lm;
        remoteMsg = cl ? `CDN 校验成功 (${Math.round(Number(cl) / 1024)} KB)` : "CDN 校验成功";
      } catch {
        via = "github-api";
        const resp = await fetch(`https://api.github.com/repos/${repo}/commits/${branch}`, { cache: "no-cache", headers: { Accept: "application/vnd.github+json" } });
        if (!resp.ok) throw new Error(`版本探针失败: HTTP ${resp.status}`);
        const data = await resp.json();
        remoteTag = String(data?.sha || "");
        remoteDate = data?.commit?.committer?.date || data?.commit?.author?.date || "";
        remoteMsg = String(data?.commit?.message || "").split("\n")[0].slice(0, 120);
      }
      const localTag = via === "github-api" ? (meta?.githubSha || "") : (meta?.remoteTag || meta?.sha || "");
      return { repo, branch, via, localSha: localTag, remoteSha: remoteTag, remoteShortSha: remoteTag.slice(0, 8), remoteDate, remoteMsg, hasUpdate: Boolean(remoteTag && remoteTag !== localTag) };
    },
    sync({ repo = RPHUB_SRC_DEFAULT_REPO, branch = RPHUB_SRC_DEFAULT_BRANCH, files = RPHUB_SRC_FILES } = {}) { return withWriteLock(async () => {
      const allChunks = [], fetchedFiles = [], skippedFiles = [];
      let totalChars = 0, primaryEtag = "", detectedVersion = "", seed = "", lastErr = null;
      for (const rel of files) {
        try {
          const { text, url, etag } = await rphubSrcFetchWithMirror(repo, branch, rel);
          totalChars += text.length;
          if (!primaryEtag && etag) primaryEtag = String(etag).replace(/^W\//i, "").replace(/"/g, "");
          if (!detectedVersion) detectedVersion = rphubSrcExtractVersion(text);
          seed += `${rel}:${text.length}:${rphubSrcShortHash(text.slice(0, 4096))}|`;
          fetchedFiles.push({ path: rel, chars: text.length, url });
          allChunks.push(...rphubSrcChunkText(rel, text));
        } catch (err) {
          lastErr = err;
          skippedFiles.push({ path: rel, error: String(err?.message || err) });
        }
      }
      if (!fetchedFiles.length) throw lastErr || new Error("Failed to sync any RP-Hub source file");
      const sha = rphubSrcShortHash(seed);
      let githubSha = "";
      if (!primaryEtag) {
        try {
          const r = await fetch(`https://api.github.com/repos/${repo}/commits/${branch}`, { cache: "no-cache", headers: { Accept: "application/vnd.github+json" } });
          if (r.ok) githubSha = String((await r.json())?.sha || "");
        } catch {}
      }
      await kv.set(RPHUB_SRC_KV_NS, "meta", { repo, branch, sha, remoteTag: primaryEtag || sha, githubSha, version: detectedVersion, updatedAt: Date.now(), files: fetchedFiles, totalChars });
      await kv.set(RPHUB_SRC_KV_NS, "chunks", allChunks);
      return { ok: true, sha, shortSha: sha.slice(0, 8), version: detectedVersion, fileCount: fetchedFiles.length, skippedFiles, chunkCount: allChunks.length, totalChars };
    }); },
    importLocal(filename, rawText) { return withWriteLock(async () => {
      const name = String(filename || "local-rphub.html").trim(), text = String(rawText || "");
      if (!text.trim()) throw new Error("导入的源码内容为空");
      const added = rphubSrcChunkText(name, text);
      const merged = [...(await loadChunks()).filter((c) => c.file !== name), ...added];
      const prev = (await loadMeta()) || { repo: "local", branch: "local", files: [] };
      const nextFiles = [...(prev.files || []).filter((f) => f.path !== name), { path: name, chars: text.length, url: "local" }];
      const localHash = rphubSrcShortHash(`${name}:${text.length}:${text.slice(0, 2048)}`);
      await kv.set(RPHUB_SRC_KV_NS, "meta", { ...prev, sha: localHash, remoteTag: localHash, version: prev.version || rphubSrcExtractVersion(text), updatedAt: Date.now(), files: nextFiles, totalChars: nextFiles.reduce((s, f) => s + (f.chars || 0), 0) });
      await kv.set(RPHUB_SRC_KV_NS, "chunks", merged);
      return { ok: true, filename: name, addedChunks: added.length, totalChunks: merged.length };
    }); },
    async search(query, { maxHits = 6 } = {}) {
      const q = String(query || "").trim();
      if (!q) return { ok: false, error: "EMPTY_QUERY", hits: [] };
      const chunks = await loadChunks();
      if (!chunks.length) return { ok: false, error: "RPHUB_SOURCE_NOT_CACHED", hits: [] };
      const qLow = q.toLowerCase(), tokens = qLow.split(/\s+/).filter((t) => t.length >= 2), scored = [];
      for (const ch of chunks) {
        const hay = ch.lower || String(ch.text || "").toLowerCase();
        let score = hay.includes(qLow) ? 10 : 0;
        for (const tk of tokens) if (hay.includes(tk)) score += 3;
        if (score > 0) scored.push({ file: ch.file, startLine: ch.startLine, endLine: ch.endLine, score, snippet: String(ch.text || "").slice(0, 700) });
      }
      scored.sort((a, b) => b.score - a.score);
      return { ok: true, query: q, totalMatches: scored.length, hits: scored.slice(0, Math.max(1, Math.min(12, Number(maxHits) || 6))) };
    },
    clear() { return withWriteLock(async () => {
      await kv.set(RPHUB_SRC_KV_NS, "meta", null);
      await kv.set(RPHUB_SRC_KV_NS, "chunks", []);
      return { ok: true };
    }); },
  });
}
