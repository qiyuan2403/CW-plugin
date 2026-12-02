const MAX_SIGNAL_FLUSH_ITERATIONS = 1000;
let activeObserver = null, batchDepth = 0, flushing = false;
const pendingEffects = new Set();

function hasChangedDependency(eff) {
  if (!eff.depVersions.size) return true;
  for (const [src, seenVer] of eff.depVersions.entries()) {
    if (src.kind === "computed") {
      try { src.ensureFresh(); } catch { return true; }
    }
    if (src.version !== seenVer) return true;
  }
  return false;
}

function flushBatch() {
  if (batchDepth > 0 || flushing) return;
  flushing = true;
  let iterations = 0;
  try {
    while (pendingEffects.size > 0) {
      if (++iterations > MAX_SIGNAL_FLUSH_ITERATIONS) {
        pendingEffects.clear();
        throw new Error("SIGNAL_CYCLE_DETECTED: reactive effect exceeded maximum flush iterations");
      }
      const toRun = [...pendingEffects];
      pendingEffects.clear();
      let firstErr = null;
      for (const eff of toRun) {
        if (eff.disposed) continue;
        try { if (hasChangedDependency(eff)) eff.run(); } catch (err) { if (!firstErr) firstErr = err; }
      }
      if (firstErr && typeof console !== "undefined" && console.error) console.error("[signal] effect error:", firstErr);
    }
  } finally { flushing = false; }
}

function notifySubscribers(subs) {
  batchDepth++;
  try {
    for (const obs of [...subs]) {
      if (obs.disposed) continue;
      if (obs.kind === "computed") obs.markDirty();
      else pendingEffects.add(obs);
    }
  } finally { batchDepth--; flushBatch(); }
}

const trackDep = (subs, source) => {
  if (activeObserver && !activeObserver.disposed) {
    subs.add(activeObserver);
    activeObserver.deps.add(subs);
    if (activeObserver.depVersions) activeObserver.depVersions.set(source, source.version);
  }
};

const cleanupNode = (node) => {
  for (const depSet of node.deps) depSet.delete(node);
  node.deps.clear();
  node.depVersions.clear();
};

export function signal(initial) {
  let value = initial;
  const subs = new Set(), source = { kind: "signal", version: 0 };
  const read = () => { trackDep(subs, source); return value; };
  read.peek = () => value;
  const assign = (resolved) => {
    if (Object.is(resolved, value)) return value;
    value = resolved; source.version += 1; notifySubscribers(subs);
    return value;
  };
  read.set = (next) => assign(typeof next === "function" ? next(value) : next);
  read.update = (fn) => assign(fn(value));
  return read;
}

export function effect(fn) {
  const obs = {
    kind: "effect", deps: new Set(), depVersions: new Map(), disposed: false,
    run() {
      if (obs.disposed) return;
      cleanupNode(obs);
      const prev = activeObserver;
      activeObserver = obs;
      try { fn(); } finally { activeObserver = prev; }
    },
  };
  const dispose = () => { obs.disposed = true; cleanupNode(obs); pendingEffects.delete(obs); };
  try { batch(() => obs.run()); } catch (err) { dispose(); throw err; }
  return dispose;
}

export function computed(fn) {
  let value, hasValue = false, hasError = false, lastError = null, dirty = true, computing = false, checking = false;
  const subs = new Set();
  const node = {
    kind: "computed", version: 0, deps: new Set(), depVersions: new Map(), disposed: false,
    markDirty() { if (!dirty && !node.disposed) { dirty = true; notifySubscribers(subs); } },
    ensureFresh() {
      if (computing || checking) throw new Error("SIGNAL_CYCLE_DETECTED: circular computed dependency");
      if (!dirty || node.disposed) {
        if (hasError && !node.disposed) throw lastError;
        return value;
      }
      if (hasValue && !hasError) {
        checking = true;
        let changed = true;
        try { changed = hasChangedDependency(node); } finally { checking = false; }
        if (!changed) { dirty = false; return value; }
      }
      return node.recompute();
    },
    recompute() {
      if (!dirty || node.disposed) return value;
      if (computing) throw new Error("SIGNAL_CYCLE_DETECTED: circular computed dependency");
      computing = true; cleanupNode(node);
      const prev = activeObserver;
      activeObserver = node;
      try {
        const nextVal = fn();
        if (!hasValue || hasError || !Object.is(nextVal, value)) {
          value = nextVal; hasValue = true; hasError = false; lastError = null; node.version += 1;
        }
        dirty = false;
      } catch (err) {
        hasError = true; lastError = err; node.version += 1; dirty = false;
        throw err;
      } finally { computing = false; activeObserver = prev; }
      return value;
    },
  };
  const read = () => {
    if (node.disposed) return value;
    try {
      if (dirty) node.ensureFresh();
      else if (hasError) throw lastError;
    } finally {
      trackDep(subs, node);
    }
    return value;
  };
  read.peek = () => {
    if (node.disposed) return value;
    if (dirty) return node.ensureFresh();
    if (hasError) throw lastError;
    return value;
  };
  read.dispose = () => { node.disposed = true; cleanupNode(node); subs.clear(); };
  return read;
}

export function batch(fn) {
  batchDepth++;
  try { return fn(); } finally { batchDepth--; flushBatch(); }
}

export function untrack(fn) {
  const prev = activeObserver;
  activeObserver = null;
  try { return fn(); } finally { activeObserver = prev; }
}
