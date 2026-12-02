const RPHUB_SRC_KV_NS = "rphub_source";
const RPHUB_SRC_DEFAULT_REPO = "STA1N156/RP-Hub";
const RPHUB_SRC_DEFAULT_BRANCH = "main";
const RPHUB_SRC_FILES = [
  "character/index.html",
  "assets/js/built-in-content.js",
];

function rphubSrcShortHash(str) {
  let h = 2166136261 >>> 0;
  const s = String(str || "");
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function rphubSrcExtractVersion(html) {
  const m = String(html || "").match(/\bv?(\d+\.\d+\.\d+(?:-[0-9a-zA-Z.-]+)?)\b/);
  return m ? m[1] : "";
}

function rphubSrcChunkText(filename, text, maxChunkChars = 1400) {
  const raw = String(text || "");
  if (!raw.trim()) return [];
  const lines = raw.split(/\r?\n/);
  const chunks = [];
  let buf = [];
  let bufLen = 0;
  let startLine = 1;

  const flush = (endLine) => {
    if (!buf.length) return;
    const body = buf.join("\n").trim();
    if (body) {
      chunks.push({
        file: filename,
        startLine,
        endLine,
        text: body,
        lower: body.toLowerCase(),
      });
    }
    buf = [];
    bufLen = 0;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const isBoundary = /^(?:export\s+)?(?:async\s+)?function\s+|^(?:const|let|var)\s+[A-Z0-9_]{3,}\s*=|^<!--|^##+\s+/.test(line.trim());
    if (bufLen > 400 && (isBoundary || bufLen + line.length > maxChunkChars)) {
      flush(i);
      startLine = i + 1;
    }
    buf.push(line);
    bufLen += line.length + 1;
  }
  flush(lines.length);
  return chunks;
}

async function rphubSrcFetchWithMirror(repo, branch, relPath) {
  const urls = [
    `https://cdn.jsdelivr.net/gh/${repo}@${branch}/${relPath}`,
    `https://raw.githubusercontent.com/${repo}/${branch}/${relPath}`,
  ];
  let lastErr = null;
  for (const url of urls) {
    try {
      const resp = await fetch(url, { cache: "no-cache" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return { text: await resp.text(), url, etag: resp.headers?.get?.("etag") || "" };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`Failed to fetch ${relPath}`);
}

export function createRphubSourceIndex({ kv }) {
  async function loadMeta() {
    return (await kv.get(RPHUB_SRC_KV_NS, "meta")) || null;
  }

  async function loadChunks() {
    const list = await kv.get(RPHUB_SRC_KV_NS, "chunks");
    return Array.isArray(list) ? list : [];
  }

  return Object.freeze({
    async status() {
      const meta = await loadMeta();
      const chunks = await loadChunks();
      return {
        cached: Boolean(meta && chunks.length > 0),
        repo: meta?.repo || RPHUB_SRC_DEFAULT_REPO,
        branch: meta?.branch || RPHUB_SRC_DEFAULT_BRANCH,
        sha: meta?.sha || "",
        version: meta?.version || "",
        updatedAt: meta?.updatedAt || null,
        files: meta?.files || [],
        chunkCount: chunks.length,
        totalChars: meta?.totalChars || 0,
      };
    },

    async probeUpdate({ repo = RPHUB_SRC_DEFAULT_REPO, branch = RPHUB_SRC_DEFAULT_BRANCH } = {}) {
      const meta = await loadMeta();
      // Primary: jsDelivr CDN (no 60 req/hr anonymous IP 403 rate limit)
      let remoteTag = "";
      let remoteDate = "";
      let remoteMsg = "";
      let via = "jsdelivr";

      try {
        const cdnUrl = `https://cdn.jsdelivr.net/gh/${repo}@${branch}/${RPHUB_SRC_FILES[0]}`;
        const resp = await fetch(cdnUrl, { method: "HEAD", cache: "no-cache" });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const etag = String(resp.headers?.get?.("etag") || "").replace(/["W/]/g, "");
        const lm = String(resp.headers?.get?.("last-modified") || "");
        const cl = String(resp.headers?.get?.("content-length") || "");
        remoteTag = etag || rphubSrcShortHash(`${lm}:${cl}`);
        remoteDate = lm;
        remoteMsg = cl ? `CDN 校验成功 (${Math.round(Number(cl) / 1024)} KB)` : "CDN 校验成功";
      } catch {
        // Fallback: GitHub API
        via = "github-api";
        const url = `https://api.github.com/repos/${repo}/commits/${branch}`;
        const resp = await fetch(url, {
          cache: "no-cache",
          headers: { Accept: "application/vnd.github+json" },
        });
        if (!resp.ok) throw new Error(`版本探针失败: HTTP ${resp.status}`);
        const data = await resp.json();
        remoteTag = String(data?.sha || "");
        remoteDate = data?.commit?.committer?.date || data?.commit?.author?.date || "";
        remoteMsg = String(data?.commit?.message || "").split("\n")[0].slice(0, 120);
      }

      const localTag = meta?.remoteTag || meta?.sha || "";
      return {
        repo,
        branch,
        via,
        localSha: localTag,
        remoteSha: remoteTag,
        remoteShortSha: remoteTag.slice(0, 8),
        remoteDate,
        remoteMsg,
        hasUpdate: Boolean(remoteTag && remoteTag !== localTag),
      };
    },

    async sync({ repo = RPHUB_SRC_DEFAULT_REPO, branch = RPHUB_SRC_DEFAULT_BRANCH, files = RPHUB_SRC_FILES } = {}) {
      const allChunks = [];
      const fetchedFiles = [];
      let totalChars = 0;
      let primaryEtag = "";
      let detectedVersion = "";
      let combinedHashSeed = "";

      for (const rel of files) {
        const { text, url, etag } = await rphubSrcFetchWithMirror(repo, branch, rel);
        totalChars += text.length;
        if (!primaryEtag && etag) primaryEtag = String(etag).replace(/["W/]/g, "");
        if (!detectedVersion && rel.endsWith(".html")) detectedVersion = rphubSrcExtractVersion(text);
        combinedHashSeed += `${rel}:${text.length}:${rphubSrcShortHash(text.slice(0, 4096))}|`;
        fetchedFiles.push({ path: rel, chars: text.length, url });
        allChunks.push(...rphubSrcChunkText(rel, text));
      }

      const contentHash = rphubSrcShortHash(combinedHashSeed);
      const remoteTag = primaryEtag || contentHash;
      const meta = {
        repo,
        branch,
        sha: contentHash,
        remoteTag,
        version: detectedVersion,
        updatedAt: Date.now(),
        files: fetchedFiles,
        totalChars,
      };
      await kv.set(RPHUB_SRC_KV_NS, "meta", meta);
      await kv.set(RPHUB_SRC_KV_NS, "chunks", allChunks);
      return {
        ok: true,
        sha: contentHash,
        shortSha: contentHash.slice(0, 8),
        version: detectedVersion,
        fileCount: fetchedFiles.length,
        chunkCount: allChunks.length,
        totalChars,
      };
    },

    async importLocal(filename, rawText) {
      const name = String(filename || "local-rphub.html").trim();
      const text = String(rawText || "");
      if (!text.trim()) throw new Error("导入的源码内容为空");
      const existingChunks = await loadChunks();
      const kept = existingChunks.filter((c) => c.file !== name);
      const added = rphubSrcChunkText(name, text);
      const merged = [...kept, ...added];
      const prevMeta = (await loadMeta()) || { repo: "local", branch: "local", files: [] };
      const nextFiles = [
        ...(prevMeta.files || []).filter((f) => f.path !== name),
        { path: name, chars: text.length, url: "local" },
      ];
      const totalChars = nextFiles.reduce((s, f) => s + (f.chars || 0), 0);
      const localHash = rphubSrcShortHash(`${name}:${text.length}:${text.slice(0, 2048)}`);
      await kv.set(RPHUB_SRC_KV_NS, "meta", {
        ...prevMeta,
        sha: localHash,
        remoteTag: localHash,
        version: prevMeta.version || rphubSrcExtractVersion(text),
        updatedAt: Date.now(),
        files: nextFiles,
        totalChars,
      });
      await kv.set(RPHUB_SRC_KV_NS, "chunks", merged);
      return { ok: true, filename: name, addedChunks: added.length, totalChunks: merged.length };
    },

    async search(query, { maxHits = 6 } = {}) {
      const q = String(query || "").trim();
      if (!q) return { ok: false, error: "EMPTY_QUERY", hits: [] };
      const chunks = await loadChunks();
      if (!chunks.length) {
        return { ok: false, error: "RPHUB_SOURCE_NOT_CACHED", hits: [] };
      }
      const tokens = q.toLowerCase().split(/\s+/).filter((t) => t.length >= 2);
      const qLow = q.toLowerCase();
      const scored = [];
      for (const ch of chunks) {
        const hay = ch.lower || String(ch.text || "").toLowerCase();
        let score = 0;
        if (hay.includes(qLow)) score += 10;
        for (const tk of tokens) {
          if (hay.includes(tk)) score += 3;
        }
        if (score > 0) {
          scored.push({
            file: ch.file,
            startLine: ch.startLine,
            endLine: ch.endLine,
            score,
            snippet: String(ch.text || "").slice(0, 700),
          });
        }
      }
      scored.sort((a, b) => b.score - a.score);
      const limit = Math.max(1, Math.min(12, Number(maxHits) || 6));
      return {
        ok: true,
        query: q,
        totalMatches: scored.length,
        hits: scored.slice(0, limit),
      };
    },

    async clear() {
      await kv.set(RPHUB_SRC_KV_NS, "meta", null);
      await kv.set(RPHUB_SRC_KV_NS, "chunks", []);
      return { ok: true };
    },
  });
}
