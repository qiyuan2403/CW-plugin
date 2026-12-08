(function () {
  if (!window.CWPluginHost) throw new Error("CWPluginHost not found");

  window.CWPluginHost.register("vector-db", function activateVectorDb(ctx) {
    let docs = [];
    let dims = 0;
    let int8Mat = new Int8Array(0);
    let norms = new Float32Array(0);
    let hasVec = new Uint8Array(0);
    let bmDf = new Map();
    let bmPostings = new Map();
    let bmDocLen = new Uint32Array(0);
    let bmAvgDl = 1;
    let cfg = { enabled: true, url: "", key: "", model: "", models: [], chunkSize: 900 };
    const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

    function tokenize(text) {
      const s = String(text || "").toLowerCase(), tokens = [];
      for (const w of s.match(/[a-z0-9_]+/g) || []) tokens.push(w);
      for (const run of s.match(/[\u4e00-\u9fff]+/g) || []) {
        for (let i = 0; i < run.length; i++) {
          tokens.push(run[i]);
          if (i < run.length - 1) tokens.push(run.slice(i, i + 2));
        }
      }
      return tokens;
    }

    function splitChunks(text, size = 900) {
      const s = String(text || "").trim(), limit = Math.min(2400, Math.max(200, Number(size) || 900));
      if (!s) return [];
      if (s.length <= limit) return [s];
      const out = [];
      for (let i = 0; i < s.length; i += limit - 80) out.push(s.slice(i, i + limit));
      return out;
    }

    function quantizeVector(vec, target, offset) {
      const d = vec.length;
      let maxAbs = 1e-6;
      for (let j = 0; j < d; j++) { const a = Math.abs(vec[j]); if (a > maxAbs) maxAbs = a; }
      const scale = 127 / maxAbs;
      let n2 = 0;
      for (let j = 0; j < d; j++) {
        const q = Math.round(vec[j] * scale);
        target[offset + j] = q;
        n2 += q * q;
      }
      return Math.sqrt(n2) || 1;
    }

    function rebuildBm25Index() {
      const N = docs.length;
      bmDf = new Map();
      bmPostings = new Map();
      bmDocLen = new Uint32Array(N);
      let totalLen = 0;
      for (let i = 0; i < N; i++) {
        const toks = docs[i].tokens || tokenize(docs[i].text);
        docs[i].tokens = toks;
        bmDocLen[i] = toks.length || 1;
        totalLen += bmDocLen[i];
        const tf = new Map();
        for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
        for (const [t, f] of tf) {
          bmDf.set(t, (bmDf.get(t) || 0) + 1);
          let list = bmPostings.get(t);
          if (!list) { list = []; bmPostings.set(t, list); }
          list.push(i, f);
        }
      }
      bmAvgDl = N ? totalLen / N : 1;
    }

    function extractExistingFloatVec(index) {
      if (!dims || index < 0 || !hasVec[index]) return null;
      const base = index * dims;
      if (base + dims > int8Mat.length) return null;
      const out = new Array(dims);
      for (let j = 0; j < dims; j++) out[j] = int8Mat[base + j] / 127;
      return out;
    }

    function rebuildMatrixFromFloatVecs(floatVecs) {
      const N = docs.length;
      const firstVec = floatVecs.find((v) => Array.isArray(v) && v.length > 0);
      dims = firstVec ? firstVec.length : 0;
      int8Mat = new Int8Array(N * dims);
      norms = new Float32Array(N);
      hasVec = new Uint8Array(N);
      if (!dims) return;
      for (let i = 0; i < N; i++) {
        const v = floatVecs[i];
        if (Array.isArray(v) && v.length === dims) {
          norms[i] = quantizeVector(v, int8Mat, i * dims);
          hasVec[i] = 1;
        }
      }
    }

    function cosine(a, b) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 0;
      let maxA = 0, maxB = 0;
      for (let i = 0; i < a.length; i++) { const aa = Math.abs(a[i]), bb = Math.abs(b[i]); if (aa > maxA) maxA = aa; if (bb > maxB) maxB = bb; }
      if (!maxA || !maxB) return 0;
      let dot = 0, na = 0, nb = 0;
      for (let i = 0; i < a.length; i++) { const va = a[i] / maxA, vb = b[i] / maxB; dot += va * vb; na += va * va; nb += vb * vb; }
      return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
    }

    function runInt8PrecisionBenchmark() {
      const d = 512, count = 50;
      let totalDiff = 0, maxDiff = 0, totalCosErr = 0;
      for (let k = 0; k < count; k++) {
        const f32 = Array.from({ length: d }, () => Math.random() * 2 - 1);
        const maxAbs = Math.max(...f32.map(Math.abs), 1e-6);
        const deq = f32.map((v) => (Math.round((v / maxAbs) * 127) / 127) * maxAbs);
        for (let i = 0; i < d; i++) { const diff = Math.abs(f32[i] - deq[i]); totalDiff += diff; if (diff > maxDiff) maxDiff = diff; }
        totalCosErr += Math.abs(1 - cosine(f32, deq));
      }
      return { avgDiff: (totalDiff / (d * count)).toFixed(5), maxDiff: maxDiff.toFixed(5), avgCosErr: (totalCosErr / count).toFixed(6) };
    }

    async function fetchEmbedding(inputList) {
      if (!cfg.url || !cfg.key || !cfg.model) return null;
      const BATCH_SIZE = 32, out = [];
      for (let i = 0; i < inputList.length; i += BATCH_SIZE) {
        const chunk = inputList.slice(i, i + BATCH_SIZE);
        const res = await fetch(`${cfg.url.replace(/\/+$/, "")}/embeddings`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.key}` },
          body: JSON.stringify({ model: cfg.model, input: chunk }),
        });
        if (!res.ok) throw new Error(`Embedding HTTP ${res.status}`);
        const batch = ((await res.json()).data || []).map((d) => d.embedding);
        for (let j = 0; j < chunk.length; j++) out.push(batch[j] || null);
      }
      return out;
    }

    function hybridSearch(query, topK = 6, queryVec = null) {
      const N = docs.length;
      const qTokens = tokenize(query);
      if (!N || (!qTokens.length && !queryVec)) return [];

      const bmScores = new Float32Array(N);
      for (const qt of qTokens) {
        const list = bmPostings.get(qt);
        if (!list) continue;
        const dFreq = bmDf.get(qt) || 1;
        const idf = Math.log(1 + (N - dFreq + 0.5) / (dFreq + 0.5));
        for (let p = 0; p < list.length; p += 2) {
          const idx = list[p], f = list[p + 1];
          bmScores[idx] += idf * ((f * 2.2) / (f + 1.2 * (0.25 + 0.75 * (bmDocLen[idx] / bmAvgDl))));
        }
      }
      const bm25Order = [];
      for (let i = 0; i < N; i++) if (bmScores[i] > 0) bm25Order.push(i);
      bm25Order.sort((a, b) => bmScores[b] - bmScores[a]);

      const vScores = new Float32Array(N);
      const vecOrder = [];
      if (Array.isArray(queryVec) && dims > 0 && queryVec.length === dims) {
        const qInt8 = new Int8Array(dims);
        const qNorm = quantizeVector(queryVec, qInt8, 0);
        for (let i = 0; i < N; i++) {
          if (!hasVec[i]) continue;
          let dot = 0;
          const base = i * dims;
          for (let j = 0; j < dims; j++) dot += int8Mat[base + j] * qInt8[j];
          const cos = dot / (norms[i] * qNorm);
          if (cos > 0) { vScores[i] = cos; vecOrder.push(i); }
        }
        vecOrder.sort((a, b) => vScores[b] - vScores[a]);
      }

      const rrf = new Float32Array(N);
      for (let r = 0; r < bm25Order.length; r++) rrf[bm25Order[r]] += 1 / (61 + r);
      for (let r = 0; r < vecOrder.length; r++) rrf[vecOrder[r]] += 1 / (61 + r);

      const scored = [];
      for (let i = 0; i < N; i++) if (rrf[i] > 0) scored.push(i);
      scored.sort((a, b) => rrf[b] - rrf[a]);

      return scored.slice(0, topK).map((idx) => ({
        doc: docs[idx],
        rrfScore: rrf[idx],
        bm25: bmScores[idx],
        cosine: vScores[idx],
      }));
    }

    async function loadState() {
      const [meta, privCfg, legacyCfg] = await Promise.all([
        ctx.kv.get("vector", "index_v2"),
        ctx.kv.get("cfg"),
        ctx.kv.get("vector", "cfg"),
      ]);
      const sc = (privCfg && typeof privCfg === "object") ? privCfg : legacyCfg;
      if (sc && typeof sc === "object") cfg = { ...cfg, ...sc };
      if (!privCfg && legacyCfg && typeof legacyCfg === "object") {
        ctx.kv.set("cfg", cfg).catch(() => {});
        if (legacyCfg.key) ctx.kv.set("vector", "cfg", { ...legacyCfg, key: "" }).catch(() => {});
      }
      if (meta && Array.isArray(meta.docs)) {
        docs = meta.docs.map((d) => ({
          id: d.id, title: d.title, text: d.text, tokens: tokenize(d.text),
          ...(d.sourceType ? { sourceType: d.sourceType } : {}),
          ...(d.nsId ? { nsId: d.nsId } : {}),
          ...(d.refId ? { refId: d.refId } : {}),
          ...(d.name ? { name: d.name } : {}),
          ...(d.offset !== undefined ? { offset: d.offset } : {}),
        }));
        dims = Number(meta.dims) || 0;
        norms = Float32Array.from(meta.norms || []);
        hasVec = Uint8Array.from(meta.hasVec || []);
        if (meta.matBlobHash && dims > 0 && ctx.blobs?.get) {
          const blobRec = await ctx.blobs.get(meta.matBlobHash);
          if (blobRec?.data) {
            const u8 = blobRec.data instanceof Uint8Array ? blobRec.data : new Uint8Array(await blobRec.data.arrayBuffer());
            int8Mat = new Int8Array(u8.buffer, u8.byteOffset, u8.byteLength);
          } else {
            dims = 0; int8Mat = new Int8Array(0); hasVec = new Uint8Array(docs.length); norms = new Float32Array(docs.length);
          }
        }
        rebuildBm25Index();
        return;
      }
      // Seamless migration from legacy JSON docs
      const legacy = await ctx.kv.get("vector", "docs");
      if (Array.isArray(legacy) && legacy.length) {
        docs = legacy.map((d) => ({ id: d.id, title: d.title, text: d.text, tokens: tokenize(d.text) }));
        rebuildMatrixFromFloatVecs(legacy.map((d) => d.vec || null));
        rebuildBm25Index();
      }
    }

    async function saveState() {
      let matBlobHash = "";
      if (dims > 0 && int8Mat.byteLength > 0 && ctx.blobs?.put) {
        const u8 = new Uint8Array(int8Mat.buffer, int8Mat.byteOffset, int8Mat.byteLength);
        const res = await ctx.blobs.put(u8, "application/octet-stream");
        matBlobHash = res.hash;
      }
      const compactDocs = docs.map((d) => ({
        id: d.id, title: d.title, text: d.text,
        ...(d.sourceType ? { sourceType: d.sourceType } : {}),
        ...(d.nsId ? { nsId: d.nsId } : {}),
        ...(d.refId ? { refId: d.refId } : {}),
        ...(d.name ? { name: d.name } : {}),
        ...(d.offset !== undefined ? { offset: d.offset } : {}),
      }));
      await Promise.all([
        ctx.kv.set("vector", "index_v2", { v: 2, dims, matBlobHash, norms: Array.from(norms), hasVec: Array.from(hasVec), docs: compactDocs }),
        ctx.kv.set("cfg", cfg),
      ]);
    }

    let loadStatePromise = null;

    async function mergeReplacedChunks(shouldReplacePred, newChunks) {
      const preserved = [], preservedVecs = [];
      for (let i = 0; i < docs.length; i++) {
        if (!shouldReplacePred(docs[i])) {
          preserved.push(docs[i]);
          preservedVecs.push(extractExistingFloatVec(i));
        }
      }
      const allVecs = [...preservedVecs, ...new Array(newChunks.length).fill(null)];
      if (cfg.url && cfg.key && cfg.model && newChunks.length) {
        try {
          const vecs = await fetchEmbedding(newChunks.map((d) => d.text.slice(0, 1200)));
          if (vecs) vecs.forEach((v, i) => { allVecs[preserved.length + i] = v || null; });
        } catch {}
      }
      docs = [...preserved, ...newChunks];
      rebuildMatrixFromFloatVecs(allVecs);
      rebuildBm25Index();
      await saveState();
      return docs.length;
    }

    async function indexText(text, { idPrefix = `imp_${Date.now()}`, title = "导入文本", sourceType = "ref", nsId = null, refId = "", name = "" } = {}) {
      if (loadStatePromise) await loadStatePromise;
      const prefix = String(idPrefix || `imp_${Date.now()}`);
      const limit = Math.min(2400, Math.max(200, Number(cfg.chunkSize) || 900));
      const step = Math.max(120, limit - 80);
      const chunks = splitChunks(text, limit).map((c, i) => ({
        id: `${prefix}:${i}`,
        title: `${title} #${i + 1}`,
        text: c,
        tokens: tokenize(c),
        sourceType,
        ...(nsId ? { nsId } : {}),
        refId: refId || prefix,
        name: name || title,
        offset: i * step,
      }));
      return mergeReplacedChunks((d) => String(d.id || "").startsWith(`${prefix}:`), chunks);
    }

    async function indexCurrentCard(targetCid = null) {
      if (loadStatePromise) await loadStatePromise;
      const metas = await ctx.cards.listMeta();
      const activeDomCid = typeof document !== "undefined"
        ? document.querySelector("#char-list-m .sidebar-item.active, #char-list-d .sidebar-item.active")?.dataset?.cardId
        : null;
      const cid = targetCid || ctx.ui?.getActiveCard?.()?.id || activeDomCid || metas[0]?.id;
      const card = cid ? await ctx.cards.read(cid) : null;
      if (!card) return 0;
      const next = [], seen = new Set();
      const pushChunk = (id, title, txt) => {
        if (txt && !seen.has(txt)) { seen.add(txt); next.push({ id, title, text: txt, tokens: tokenize(txt), sourceType: "card" }); }
      };
      for (const [f, lbl] of [["name", "名称"], ["description", "描述"], ["personality", "性格"], ["scenario", "场景"], ["first_mes", "开场白"], ["mes_example", "对话示例"], ["creator_notes", "作者注释"], ["system_prompt", "系统提示"], ["post_history_instructions", "后续指令"]]) {
        for (const [ci, ch] of splitChunks(card.data[f], cfg.chunkSize).entries()) pushChunk(`${cid}:${f}:${ci}`, `${card.data.name || "角色"} · ${lbl}${ci ? `#${ci + 1}` : ""}`, ch);
      }
      for (const [i, e] of (card.data.worldInfo || []).entries()) {
        for (const [ci, ch] of splitChunks(`${e.comment || ""} ${(e.keys || []).join(" ")} ${e.content || ""}`.trim(), cfg.chunkSize).entries()) {
          pushChunk(`${cid}:wi:${i}:${ci}`, `世界书 · ${e.comment || "#" + (i + 1)}`, ch);
        }
      }
      // Non-destructive merge: only replace chunks belonging to this cardId!
      const count = await mergeReplacedChunks((d) => String(d.id || "").startsWith(`${cid}:`), next);
      if (typeof syncUI === "function") syncUI();
      return count;
    }

    async function indexWorkspaceRefs(targetNsId = null) {
      if (loadStatePromise) await loadStatePromise;
      if (!ctx.workspaces?.getActive) return 0;
      const ns = (targetNsId && ctx.workspaces.get ? await ctx.workspaces.get(targetNsId) : null) || await ctx.workspaces.getActive();
      if (!ns) return 0;
      const wsId = ns.id || "default";
      const limit = Math.min(2400, Math.max(200, Number(cfg.chunkSize) || 900));
      const step = Math.max(120, limit - 80);
      const next = [];
      for (const ref of (ns.refs || [])) {
        const chunks = splitChunks(ref.content || "", limit);
        chunks.forEach((ch, ci) => {
          next.push({
            id: `ref:${wsId}:${ref.id}:${ci}`,
            title: `${ref.name || "参考资料"} #${ci + 1}`,
            text: ch,
            tokens: tokenize(ch),
            sourceType: "ref",
            nsId: wsId,
            refId: ref.id,
            name: ref.name || "参考资料",
            offset: ci * step,
          });
        });
      }
      const count = await mergeReplacedChunks((d) => String(d.id || "").startsWith(`ref:${wsId}:`), next);
      if (typeof syncUI === "function") syncUI();
      return count;
    }

    async function searchRefs(query, { maxHits = 8, nsId = null } = {}) {
      if (loadStatePromise) await loadStatePromise;
      const q = String(query || "").trim();
      if (!q || !docs.length) return { ok: true, totalHits: 0, hits: [] };
      const lim = Math.max(1, Math.min(20, Number(maxHits) || 8));
      let qVec = null;
      if (cfg.url && cfg.key && cfg.model) {
        try { qVec = (await fetchEmbedding([q]))?.[0] || null; } catch {}
      }
      const rawHits = hybridSearch(q, Math.max(lim * 3, 24), qVec);
      const hasRefDocs = docs.some((d) => d.sourceType === "ref" || String(d.id || "").startsWith("imp_") || String(d.id || "").startsWith("ref:"));
      const filtered = hasRefDocs
        ? rawHits.filter((h) => {
            const d = h.doc;
            const isRef = d.sourceType === "ref" || String(d.id || "").startsWith("imp_") || String(d.id || "").startsWith("ref:");
            if (!isRef) return false;
            if (nsId && d.nsId && d.nsId !== nsId) return false;
            return true;
          })
        : rawHits;
      const hits = filtered.slice(0, lim).map((h) => ({
        id: h.doc.id,
        refId: h.doc.refId || h.doc.id,
        name: h.doc.name || h.doc.title,
        title: h.doc.title,
        sourceType: h.doc.sourceType || "ref",
        offset: h.doc.offset ?? 0,
        snippet: h.doc.text,
        rrfScore: h.rrfScore,
        bm25: h.bm25,
        cosine: h.cosine,
      }));
      return { ok: true, totalHits: hits.length, hits };
    }

    const bridge = { searchRefs, hybridSearch, indexText, indexWorkspaceRefs };
    if (typeof globalThis !== "undefined") globalThis.CWVectorRagBridge = bridge;
    ctx.registerDisposable(() => {
      if (typeof globalThis !== "undefined" && globalThis.CWVectorRagBridge === bridge) {
        delete globalThis.CWVectorRagBridge;
      }
    });

    let syncUI = null;
    const stabs = typeof document !== "undefined" ? document.querySelector("#modal-settings .s-tabs") : null;
    const sbody = typeof document !== "undefined" ? document.querySelector("#modal-settings .modal-body") : null;
    if (!stabs || !sbody) {
      loadStatePromise = loadState();
      return {
        ready: loadStatePromise,
        hybridSearch,
        searchRefs,
        indexCurrentCard,
        indexWorkspaceRefs,
        indexText,
        runInt8PrecisionBenchmark,
        setDocsWithVectors: async (items) => {
          docs = items.map((d) => ({
            id: d.id, title: d.title || d.id, text: d.text, tokens: tokenize(d.text),
            ...(d.sourceType ? { sourceType: d.sourceType } : {}),
            ...(d.nsId ? { nsId: d.nsId } : {}),
            ...(d.refId ? { refId: d.refId } : {}),
            ...(d.name ? { name: d.name } : {}),
            ...(d.offset !== undefined ? { offset: d.offset } : {}),
          }));
          rebuildMatrixFromFloatVecs(items.map((d) => d.vec || null));
          rebuildBm25Index();
          await saveState();
          return { count: docs.length, dims, int8Bytes: int8Mat.byteLength };
        },
      };
    }

    const tab = document.createElement("div");
    tab.className = "s-tab"; tab.dataset.stab = "vector"; tab.textContent = "向量数据库";
    stabs.insertBefore(tab, stabs.querySelector("[data-stab='plugins']") || null);

    const pane = document.createElement("div");
    pane.className = "s-pane"; pane.id = "sp-vector";
    pane.innerHTML = `<div style="display:flex;flex-direction:column;gap:10px;">
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
        <div style="padding:8px 10px;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-inset);"><div style="font-size:11px;color:var(--tx3);">状态</div><strong id="vdb-st" style="font-size:13px;">离线 BM25 + Int8 就绪</strong></div>
        <div style="padding:8px 10px;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-inset);"><div style="font-size:11px;color:var(--tx3);">Chunk 片段</div><strong id="vdb-cnt" class="mono" style="font-size:13px;">0</strong></div>
      </div>
      <div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:10px 12px;background:var(--bg-card);display:flex;flex-direction:column;gap:8px;">
        <div style="font-size:12px;font-weight:700;">Embedding API & 分块设置（Int8 CAS 二进制存储 · 留空则纯离线 BM25+RRF）</div>
        <input class="input input-sm mono" id="vdb-url" placeholder="https://api.example.com/v1" />
        <input class="input input-sm mono" id="vdb-key" type="password" placeholder="sk-..." />
        <div style="display:flex;gap:6px;">
          <select class="select select-sm mono" id="vdb-model" style="flex:1;"><option value="">(离线 BM25 模式 / 可拉取 Embedding 模型)</option></select>
          <input class="input input-sm mono" id="vdb-chunk" type="number" min="200" max="2400" value="900" title="分块字数" style="width:82px;" />
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button class="btn btn-o btn-sm" id="vdb-fetch-models" type="button">获取向量模型</button>
          <button class="btn btn-p btn-sm" id="vdb-idx-card" type="button">全字段分块索引</button>
          <button class="btn btn-o btn-sm" id="vdb-idx-refs" type="button">索引参考资料</button>
          <button class="btn btn-o btn-sm" id="vdb-import-btn" type="button">导入文本库</button>
          <button class="btn btn-o btn-sm" id="vdb-bench" type="button">int8 精度测试</button>
          <button class="btn btn-o btn-sm" id="vdb-clear" type="button">清理旧索引</button>
          <input type="file" id="vdb-file" accept=".txt,.md,.json,.jsonl" style="display:none;" />
        </div>
      </div>
      <div style="display:flex;gap:8px;"><input class="input" id="vdb-q" placeholder="输入检索词测试混合召回..." style="flex:1;min-width:0;" /><button class="btn btn-p btn-sm" id="vdb-run" type="button" style="flex-shrink:0;">测试召回</button></div>
      <div id="vdb-res" style="display:flex;flex-direction:column;gap:6px;"></div>
    </div>`;
    sbody.appendChild(pane);

    const qEl = (s) => pane.querySelector(s);
    syncUI = function () {
      qEl("#vdb-cnt").textContent = String(docs.length);
      qEl("#vdb-st").textContent = cfg.model ? `Int8 混合 (${cfg.model})` : "离线 BM25+RRF";
      if (qEl("#vdb-url")) qEl("#vdb-url").value = cfg.url || "";
      if (qEl("#vdb-key") && cfg.key && !qEl("#vdb-key").value) qEl("#vdb-key").value = cfg.key;
      if (qEl("#vdb-chunk")) qEl("#vdb-chunk").value = String(cfg.chunkSize || 900);
      const sel = qEl("#vdb-model");
      if (sel && cfg.models?.length) {
        sel.innerHTML = `<option value="">(离线 BM25 模式)</option>` + cfg.models.map((m) => `<option value="${esc(m)}" ${m === cfg.model ? "selected" : ""}>${esc(m)}</option>`).join("");
      }
    };

    const onClick = async (e) => {
      await loadStatePromise;
      const id = e.target.id;
      const readKey = () => { const v = qEl("#vdb-key")?.value?.trim(); return v || cfg.key || ""; };
      if (id === "vdb-fetch-models") {
        cfg.url = qEl("#vdb-url")?.value?.trim() || ""; cfg.key = readKey();
        if (!cfg.url) return;
        try {
          const r = await fetch(`${cfg.url.replace(/\/+$/, "")}/models`, { headers: cfg.key ? { Authorization: `Bearer ${cfg.key}` } : {} });
          cfg.models = ((await r.json()).data || []).map((x) => x.id).filter(Boolean);
          if (cfg.models[0] && !cfg.model) cfg.model = cfg.models[0];
          await saveState(); syncUI();
        } catch {}
      } else if (id === "vdb-idx-card") {
        cfg.url = qEl("#vdb-url")?.value?.trim() || ""; cfg.key = readKey();
        cfg.model = qEl("#vdb-model")?.value || ""; cfg.chunkSize = Number(qEl("#vdb-chunk")?.value || 900);
        qEl("#vdb-res").innerHTML = `<div style="font-size:12px;color:var(--accent);">已完成 9 字段+世界书分块倒排+Int8 索引，共 ${await indexCurrentCard()} 个片段。</div>`;
      } else if (id === "vdb-idx-refs") {
        cfg.url = qEl("#vdb-url")?.value?.trim() || ""; cfg.key = readKey();
        cfg.model = qEl("#vdb-model")?.value || ""; cfg.chunkSize = Number(qEl("#vdb-chunk")?.value || 900);
        qEl("#vdb-res").innerHTML = `<div style="font-size:12px;color:var(--accent);">已完成工作区参考资料分块索引，当前总计 ${await indexWorkspaceRefs()} 个片段。</div>`;
      } else if (id === "vdb-bench") {
        const b = runInt8PrecisionBenchmark();
        qEl("#vdb-res").innerHTML = `<div class="mono" style="font-size:12px;padding:8px 10px;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-inset);">int8 量化精度测试 (512d×50)：avgDiff=${b.avgDiff} · maxDiff=${b.maxDiff} · avgCosErr=${b.avgCosErr}</div>`;
      } else if (id === "vdb-import-btn") qEl("#vdb-file")?.click();
      else if (id === "vdb-clear") {
        docs = []; dims = 0; int8Mat = new Int8Array(0); norms = new Float32Array(0); hasVec = new Uint8Array(0);
        rebuildBm25Index(); await saveState(); syncUI(); qEl("#vdb-res").innerHTML = "";
      } else if (id === "vdb-run") {
        const q = qEl("#vdb-q")?.value?.trim();
        let qVec = null;
        if (cfg.url && cfg.key && cfg.model && q) { try { qVec = (await fetchEmbedding([q]))?.[0] || null; } catch {} }
        const hits = hybridSearch(q, 6, qVec);
        qEl("#vdb-res").innerHTML = hits.length
          ? hits.map((h, i) => `<div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:8px 10px;background:var(--bg-card);"><div style="display:flex;justify-content:space-between;gap:8px;font-size:12px;"><strong>#${i + 1} ${esc(h.doc.title)}</strong><span class="mono" style="color:var(--accent);">BM25 ${h.bm25.toFixed(2)} · RRF ${h.rrfScore.toFixed(4)}</span></div><div style="font-size:12px;color:var(--tx2);margin-top:4px;white-space:pre-wrap;word-break:break-word;">${esc(h.doc.text.slice(0, 180))}</div></div>`).join("")
          : `<div style="font-size:12px;color:var(--tx3);">未命中相关片段</div>`;
      }
    };

    const onChange = async (e) => {
      await loadStatePromise;
      if (e.target.id === "vdb-file" && e.target.files?.[0]) {
        const f = e.target.files[0];
        await indexText(await f.text(), { idPrefix: `imp_${Date.now()}`, title: f.name, name: f.name, sourceType: "ref" });
        syncUI(); e.target.value = "";
      }
    };

    pane.addEventListener("click", onClick);
    pane.addEventListener("change", onChange);
    loadStatePromise = loadState().then(syncUI);
    ctx.registerDisposable(() => { pane.removeEventListener("click", onClick); pane.removeEventListener("change", onChange); tab.remove(); pane.remove(); });
    return { hybridSearch, searchRefs, indexCurrentCard, indexWorkspaceRefs, indexText, runInt8PrecisionBenchmark };
  });
})();
