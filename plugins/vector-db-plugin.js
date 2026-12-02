(function () {
  if (!window.CWPluginHost) throw new Error("CWPluginHost not found");

  // Orama-inspired Hybrid Search (BM25 + Cosine Vector + RRF) with 9-field chunking, dedup, and int8 precision benchmark
  window.CWPluginHost.register("vector-db", function activateVectorDb(ctx) {
    let docs = [];
    let cfg = { enabled: true, url: "", key: "", model: "", models: [], chunkSize: 900 };

    function esc(s) {
      return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }

    function tokenize(text) {
      const s = String(text || "").toLowerCase();
      const tokens = [];
      for (const w of s.match(/[a-z0-9_]+/g) || []) tokens.push(w);
      for (const run of s.match(/[\u4e00-\u9fff]+/g) || []) {
        if (run.length === 1) tokens.push(run);
        else for (let i = 0; i < run.length - 1; i++) tokens.push(run.slice(i, i + 2));
      }
      return tokens;
    }

    function splitChunks(text, size = 900) {
      const s = String(text || "").trim();
      if (!s) return [];
      const limit = Math.min(2400, Math.max(200, Number(size) || 900));
      if (s.length <= limit) return [s];
      const out = [];
      for (let i = 0; i < s.length; i += limit - 80) out.push(s.slice(i, i + limit));
      return out;
    }

    function cosine(a, b) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 0;
      let dot = 0, na = 0, nb = 0;
      for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
      return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
    }

    function runInt8PrecisionBenchmark() {
      const dims = 512, count = 50;
      let totalDiff = 0, maxDiff = 0, totalCosErr = 0;
      for (let k = 0; k < count; k++) {
        const f32 = Array.from({ length: dims }, () => Math.random() * 2 - 1);
        const maxAbs = Math.max(...f32.map(Math.abs), 1e-6);
        const deq = f32.map((v) => (Math.round((v / maxAbs) * 127) / 127) * maxAbs);
        for (let i = 0; i < dims; i++) {
          const d = Math.abs(f32[i] - deq[i]);
          totalDiff += d;
          if (d > maxDiff) maxDiff = d;
        }
        totalCosErr += Math.abs(1 - cosine(f32, deq));
      }
      return {
        avgDiff: (totalDiff / (dims * count)).toFixed(5),
        maxDiff: maxDiff.toFixed(5),
        avgCosErr: (totalCosErr / count).toFixed(6),
      };
    }

    async function fetchEmbedding(inputList) {
      if (!cfg.url || !cfg.key || !cfg.model) return null;
      const base = cfg.url.replace(/\/+$/, "");
      const res = await fetch(`${base}/embeddings`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.key}` },
        body: JSON.stringify({ model: cfg.model, input: inputList }),
      });
      if (!res.ok) throw new Error(`Embedding HTTP ${res.status}`);
      const data = await res.json();
      return (data.data || []).map((d) => d.embedding);
    }

    function hybridSearch(query, topK = 6, queryVec = null) {
      const qTokens = tokenize(query);
      if (!docs.length || (!qTokens.length && !queryVec)) return [];
      const N = docs.length;
      const avgDl = docs.reduce((s, d) => s + (d.tokens?.length || 1), 0) / N;
      const df = Object.create(null);
      for (const d of docs) for (const t of new Set(d.tokens || [])) df[t] = (df[t] || 0) + 1;

      const bm25List = docs.map((d, idx) => {
        const tf = Object.create(null);
        for (const t of d.tokens || []) tf[t] = (tf[t] || 0) + 1;
        const dl = d.tokens?.length || 1;
        let score = 0;
        for (const qt of qTokens) {
          const f = tf[qt] || 0;
          if (!f) continue;
          const idf = Math.log(1 + (N - (df[qt] || 0) + 0.5) / ((df[qt] || 0) + 0.5));
          score += idf * ((f * 2.2) / (f + 1.2 * (0.25 + 0.75 * (dl / avgDl))));
        }
        return { idx, score };
      }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score);

      const vecList = queryVec
        ? docs.map((d, idx) => ({ idx, score: cosine(queryVec, d.vec) })).filter((x) => x.score > 0).sort((a, b) => b.score - a.score)
        : [];

      const rrf = new Map();
      bm25List.forEach((it, r) => rrf.set(it.idx, (rrf.get(it.idx) || 0) + 1 / (60 + r + 1)));
      vecList.forEach((it, r) => rrf.set(it.idx, (rrf.get(it.idx) || 0) + 1 / (60 + r + 1)));

      return [...rrf.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, topK)
        .map(([idx, rrfScore]) => ({
          doc: docs[idx],
          rrfScore,
          bm25: bm25List.find((x) => x.idx === idx)?.score || 0,
          cosine: vecList.find((x) => x.idx === idx)?.score || 0,
        }));
    }

    async function loadState() {
      const savedDocs = await ctx.kv.get("vector", "docs");
      if (Array.isArray(savedDocs)) docs = savedDocs;
      const savedCfg = await ctx.kv.get("vector", "cfg");
      if (savedCfg && typeof savedCfg === "object") cfg = { ...cfg, ...savedCfg };
    }

    async function saveState() {
      await ctx.kv.set("vector", "docs", docs);
      await ctx.kv.set("vector", "cfg", cfg);
    }

    const stabs = document.querySelector("#modal-settings .s-tabs");
    const sbody = document.querySelector("#modal-settings .modal-body");
    if (!stabs || !sbody) throw new Error("Settings modal not found");

    const tab = document.createElement("div");
    tab.className = "s-tab";
    tab.dataset.stab = "vector";
    tab.textContent = "向量数据库";
    const plugTab = stabs.querySelector("[data-stab='plugins']");
    stabs.insertBefore(tab, plugTab || null);

    const pane = document.createElement("div");
    pane.className = "s-pane";
    pane.id = "sp-vector";
    pane.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:10px;">
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <div style="padding:8px 10px;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-inset);"><div style="font-size:11px;color:var(--tx3);">状态</div><strong id="vdb-st" style="font-size:13px;">离线 BM25 就绪</strong></div>
          <div style="padding:8px 10px;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-inset);"><div style="font-size:11px;color:var(--tx3);">Chunk 片段</div><strong id="vdb-cnt" class="mono" style="font-size:13px;">0</strong></div>
        </div>
        <div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:10px 12px;background:var(--bg-card);display:flex;flex-direction:column;gap:8px;">
          <div style="font-size:12px;font-weight:700;">Embedding API & 分块设置（留空则纯离线 BM25+RRF）</div>
          <input class="input input-sm mono" id="vdb-url" placeholder="https://api.example.com/v1" />
          <input class="input input-sm mono" id="vdb-key" type="password" placeholder="sk-..." />
          <div style="display:flex;gap:6px;">
            <select class="select select-sm mono" id="vdb-model" style="flex:1;"><option value="">(离线 BM25 模式 / 可拉取 Embedding 模型)</option></select>
            <input class="input input-sm mono" id="vdb-chunk" type="number" min="200" max="2400" value="900" title="分块字数" style="width:82px;" />
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn btn-o btn-sm" id="vdb-fetch-models" type="button">获取向量模型</button>
            <button class="btn btn-p btn-sm" id="vdb-idx-card" type="button">全字段分块索引</button>
            <button class="btn btn-o btn-sm" id="vdb-import-btn" type="button">导入文本库</button>
            <button class="btn btn-o btn-sm" id="vdb-bench" type="button">int8 精度测试</button>
            <button class="btn btn-o btn-sm" id="vdb-clear" type="button">清理旧索引</button>
            <input type="file" id="vdb-file" accept=".txt,.md,.json,.jsonl" style="display:none;" />
          </div>
        </div>
        <div style="display:flex;gap:8px;">
          <input class="input" id="vdb-q" placeholder="输入检索词测试混合召回..." style="flex:1;min-width:0;" />
          <button class="btn btn-p btn-sm" id="vdb-run" type="button" style="flex-shrink:0;">测试召回</button>
        </div>
        <div id="vdb-res" style="display:flex;flex-direction:column;gap:6px;"></div>
      </div>
    `;
    sbody.appendChild(pane);

    function syncUI() {
      pane.querySelector("#vdb-cnt").textContent = String(docs.length);
      pane.querySelector("#vdb-st").textContent = cfg.model ? `混合 (${cfg.model})` : "离线 BM25+RRF";
      if (pane.querySelector("#vdb-url")) pane.querySelector("#vdb-url").value = cfg.url || "";
      if (pane.querySelector("#vdb-chunk")) pane.querySelector("#vdb-chunk").value = String(cfg.chunkSize || 900);
      const sel = pane.querySelector("#vdb-model");
      if (sel && cfg.models?.length) {
        sel.innerHTML = `<option value="">(离线 BM25 模式)</option>` + cfg.models.map((m) => `<option value="${esc(m)}" ${m === cfg.model ? "selected" : ""}>${esc(m)}</option>`).join("");
      }
    }

    async function indexCurrentCard() {
      const metas = await ctx.cards.listMeta();
      const activeRow = document.querySelector("#char-list-m .sidebar-item.active, #char-list-d .sidebar-item.active");
      const cid = activeRow?.dataset?.cardId || metas[0]?.id;
      const card = cid ? await ctx.cards.read(cid) : null;
      if (!card) return 0;
      const next = [];
      const seen = new Set();
      const FIELDS = [
        ["name", "名称"], ["description", "描述"], ["personality", "性格"],
        ["scenario", "场景"], ["first_mes", "开场白"], ["mes_example", "对话示例"],
        ["creator_notes", "作者注释"], ["system_prompt", "系统提示"], ["post_history_instructions", "后续指令"],
      ];
      const pushChunk = (id, title, txt) => {
        const fp = txt.slice(0, 120) + "::" + txt.length;
        if (seen.has(fp)) return;
        seen.add(fp);
        next.push({ id, title, text: txt, tokens: tokenize(txt), vec: null });
      };
      for (const [f, lbl] of FIELDS) {
        for (const [ci, ch] of splitChunks(card.data[f], cfg.chunkSize).entries()) {
          pushChunk(`${cid}:${f}:${ci}`, `${card.data.name || "角色"} · ${lbl}${ci ? `#${ci + 1}` : ""}`, ch);
        }
      }
      for (const [i, e] of (card.data.worldInfo || []).entries()) {
        const body = `${e.comment || ""} ${(e.keys || []).join(" ")} ${e.content || ""}`.trim();
        for (const [ci, ch] of splitChunks(body, cfg.chunkSize).entries()) {
          pushChunk(`${cid}:wi:${i}:${ci}`, `世界书 · ${e.comment || "#" + (i + 1)}`, ch);
        }
      }
      if (cfg.url && cfg.key && cfg.model && next.length) {
        try {
          const vecs = await fetchEmbedding(next.map((d) => d.text.slice(0, 1200)));
          if (vecs) next.forEach((d, i) => { d.vec = vecs[i] || null; });
        } catch {}
      }
      docs = next;
      await saveState();
      syncUI();
      return docs.length;
    }

    const onClick = async (e) => {
      const t = e.target;
      if (t.id === "vdb-fetch-models") {
        cfg.url = pane.querySelector("#vdb-url")?.value?.trim() || "";
        cfg.key = pane.querySelector("#vdb-key")?.value?.trim() || "";
        if (!cfg.url) return;
        try {
          const r = await fetch(`${cfg.url.replace(/\/+$/, "")}/models`, { headers: cfg.key ? { Authorization: `Bearer ${cfg.key}` } : {} });
          const d = await r.json();
          cfg.models = (d.data || []).map((x) => x.id).filter(Boolean);
          if (cfg.models[0] && !cfg.model) cfg.model = cfg.models[0];
          await saveState();
          syncUI();
        } catch {}
      } else if (t.id === "vdb-idx-card") {
        cfg.url = pane.querySelector("#vdb-url")?.value?.trim() || "";
        cfg.key = pane.querySelector("#vdb-key")?.value?.trim() || "";
        cfg.model = pane.querySelector("#vdb-model")?.value || "";
        cfg.chunkSize = Number(pane.querySelector("#vdb-chunk")?.value || 900);
        const n = await indexCurrentCard();
        pane.querySelector("#vdb-res").innerHTML = `<div style="font-size:12px;color:var(--accent);">已完成 9 字段+世界书分块去重索引，共 ${n} 个片段。</div>`;
      } else if (t.id === "vdb-bench") {
        const b = runInt8PrecisionBenchmark();
        pane.querySelector("#vdb-res").innerHTML = `<div class="mono" style="font-size:12px;padding:8px 10px;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-inset);">int8 量化精度测试 (512d×50)：avgDiff=${b.avgDiff} · maxDiff=${b.maxDiff} · avgCosErr=${b.avgCosErr}</div>`;
      } else if (t.id === "vdb-import-btn") {
        pane.querySelector("#vdb-file")?.click();
      } else if (t.id === "vdb-clear") {
        docs = [];
        await saveState();
        syncUI();
        pane.querySelector("#vdb-res").innerHTML = "";
      } else if (t.id === "vdb-run") {
        const q = pane.querySelector("#vdb-q")?.value?.trim();
        let qVec = null;
        if (cfg.url && cfg.key && cfg.model && q) {
          try { const vs = await fetchEmbedding([q]); qVec = vs?.[0] || null; } catch {}
        }
        const hits = hybridSearch(q, 6, qVec);
        pane.querySelector("#vdb-res").innerHTML = hits.length
          ? hits.map((h, i) => `
              <div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:8px 10px;background:var(--bg-card);">
                <div style="display:flex;justify-content:space-between;gap:8px;font-size:12px;">
                  <strong>#${i + 1} ${esc(h.doc.title)}</strong>
                  <span class="mono" style="color:var(--accent);">BM25 ${h.bm25.toFixed(2)} · RRF ${h.rrfScore.toFixed(4)}</span>
                </div>
                <div style="font-size:12px;color:var(--tx2);margin-top:4px;white-space:pre-wrap;word-break:break-word;">${esc(h.doc.text.slice(0, 180))}</div>
              </div>`).join("")
          : `<div style="font-size:12px;color:var(--tx3);">未命中相关片段</div>`;
      }
    };

    const onChange = async (e) => {
      if (e.target.id === "vdb-file" && e.target.files?.[0]) {
        const txt = await e.target.files[0].text();
        const chunks = splitChunks(txt, cfg.chunkSize);
        chunks.forEach((c, i) => docs.push({ id: `imp_${Date.now()}_${i}`, title: `${e.target.files[0].name} #${i + 1}`, text: c, tokens: tokenize(c), vec: null }));
        await saveState();
        syncUI();
        e.target.value = "";
      }
    };

    pane.addEventListener("click", onClick);
    pane.addEventListener("change", onChange);
    loadState().then(syncUI);

    ctx.registerDisposable(() => pane.removeEventListener("click", onClick));
    ctx.registerDisposable(() => pane.removeEventListener("change", onChange));
    ctx.registerDisposable(() => tab.remove());
    ctx.registerDisposable(() => pane.remove());

    return { hybridSearch, indexCurrentCard, runInt8PrecisionBenchmark };
  });
})();
