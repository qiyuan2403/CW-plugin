export function canUseBlobWorker() {
  return typeof Worker === "function" && typeof Blob === "function" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function";
}

export function runInComputeWorker(workerFn, payload, fallbackFn = null, { timeoutMs = 2500 } = {}) {
  if (!canUseBlobWorker()) {
    if (typeof fallbackFn === "function") return Promise.resolve().then(() => fallbackFn(payload));
    return Promise.reject(new Error("WORKER_UNAVAILABLE"));
  }
  return new Promise((resolve, reject) => {
    let url = null, worker = null, settled = false, booted = false;
    const cleanup = () => {
      try { worker?.terminate(); } catch {}
      try { if (url) URL.revokeObjectURL(url); } catch {}
    };
    const settleOk = (val) => { if (!settled) { settled = true; cleanup(); resolve(val); } };
    const settleErr = (err) => { if (!settled) { settled = true; cleanup(); reject(err instanceof Error ? err : new Error(String(err))); } };
    const settleCspFallback = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (typeof fallbackFn === "function") Promise.resolve().then(() => fallbackFn(payload)).then(resolve, reject);
      else reject(err instanceof Error ? err : new Error(String(err)));
    };
    try {
      const code = `"use strict"; const fn = ${workerFn.toString()}; self.postMessage({ __cwBoot: true }); self.onmessage = (e) => { try { const out = fn(e.data); self.postMessage({ ok: true, out }); } catch (err) { self.postMessage({ ok: false, error: String(err && err.message || err) }); } };`;
      url = URL.createObjectURL(new Blob([code], { type: "application/javascript" }));
      worker = new Worker(url);
      const timer = setTimeout(() => {
        // Hard circuit-breaker: NEVER fall back to main thread on timeout (prevents ReDoS main-thread freeze)
        settleErr(new Error(`WORKER_TIMEOUT: 后台任务超过 ${timeoutMs}ms 已熔断终止`));
      }, Math.max(50, Number(timeoutMs) || 2500));
      worker.onmessage = (e) => {
        if (e.data?.__cwBoot) { booted = true; return; }
        clearTimeout(timer);
        if (e.data?.ok) settleOk(e.data.out);
        else settleErr(new Error(e.data?.error || "WORKER_EXECUTION_ERROR"));
      };
      worker.onerror = (ev) => {
        clearTimeout(timer);
        // Only fall back if the Blob Worker itself was blocked from booting (e.g. strict CSP / file:// policy)
        if (!booted) settleCspFallback(ev?.message || "WORKER_BOOT_BLOCKED");
        else settleErr(new Error(ev?.message || "WORKER_RUNTIME_ERROR"));
      };
      worker.postMessage(payload);
    } catch (err) {
      settleCspFallback(err);
    }
  });
}
