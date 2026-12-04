export function canUseBlobWorker() {
  return typeof Worker === "function" && typeof Blob === "function" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function";
}

export function runInComputeWorker(workerFn, payload, fallbackFn) {
  if (!canUseBlobWorker()) {
    return Promise.resolve().then(() => fallbackFn(payload));
  }
  return new Promise((resolve) => {
    let url = null, worker = null, settled = false;
    const finish = (val, usedFallback = false) => {
      if (settled) return;
      settled = true;
      try { worker?.terminate(); } catch {}
      try { if (url) URL.revokeObjectURL(url); } catch {}
      resolve(usedFallback ? fallbackFn(payload) : val);
    };
    try {
      const code = `"use strict"; const fn = ${workerFn.toString()}; self.onmessage = (e) => { try { const out = fn(e.data); self.postMessage({ ok: true, out }); } catch (err) { self.postMessage({ ok: false, error: String(err && err.message || err) }); } };`;
      url = URL.createObjectURL(new Blob([code], { type: "application/javascript" }));
      worker = new Worker(url);
      const timer = setTimeout(() => finish(null, true), 8000);
      worker.onmessage = (e) => {
        clearTimeout(timer);
        if (e.data?.ok) finish(e.data.out, false);
        else finish(null, true);
      };
      worker.onerror = () => { clearTimeout(timer); finish(null, true); };
      worker.postMessage(payload);
    } catch {
      finish(null, true);
    }
  });
}
