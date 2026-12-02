// Fine-grained glitch-free reactive Signal runtime (push-dirty / pull-validated computed, cycle guard, full cleanup, dispose, batch, untrack)

const MAX_SIGNAL_FLUSH_ITERATIONS = 1000;

let activeObserver = null;
let batchDepth = 0;
let flushing = false;
const pendingEffects = new Set();

function hasChangedDependency(eff) {
  if (eff.depVersions.size === 0) return true;
  for (const [src, seenVer] of eff.depVersions.entries()) {
    if (src.kind === "computed") src.ensureFresh();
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
    iterations += 1;
    if (iterations > MAX_SIGNAL_FLUSH_ITERATIONS) {
      pendingEffects.clear();
      throw new Error("SIGNAL_CYCLE_DETECTED: reactive effect exceeded maximum flush iterations");
    }
    const toRun = [...pendingEffects];
    pendingEffects.clear();
    let firstErr = null;
    for (const eff of toRun) {
      if (eff.disposed) continue;
      try {
        if (!hasChangedDependency(eff)) continue;
        eff.run();
      } catch (err) {
        if (!firstErr) firstErr = err;
      }
    }
    if (firstErr) {
      if (typeof console !== "undefined" && console.error) console.error("[signal] effect error:", firstErr);
    }
  }
  } finally {
    flushing = false;
  }
}

function notifySubscribers(subs) {
  batchDepth++;
  try {
    const snapshot = [...subs];
    for (const obs of snapshot) {
      if (obs.disposed) continue;
      if (obs.kind === "computed") obs.markDirty();
      else pendingEffects.add(obs);
    }
  } finally {
    batchDepth--;
    flushBatch();
  }
}

export function signal(initial) {
  let value = initial;
  const subs = new Set();
  const source = { kind: "signal", version: 0 };

  function read() {
    if (activeObserver && !activeObserver.disposed) {
      subs.add(activeObserver);
      activeObserver.deps.add(subs);
      if (activeObserver.depVersions) activeObserver.depVersions.set(source, source.version);
    }
    return value;
  }

  read.peek = () => value;

  function assign(resolved) {
    if (Object.is(resolved, value)) return value;
    value = resolved;
    source.version += 1;
    notifySubscribers(subs);
    return value;
  }

  read.set = (next) => assign(typeof next === "function" ? next(value) : next);

  read.update = (fn) => assign(fn(value));
  return read;
}

export function effect(fn) {
  const obs = {
    kind: "effect",
    deps: new Set(),
    depVersions: new Map(),
    disposed: false,
    cleanup() {
      for (const depSet of obs.deps) depSet.delete(obs);
      obs.deps.clear();
      obs.depVersions.clear();
    },
    run() {
      if (obs.disposed) return;
      obs.cleanup();
      const prev = activeObserver;
      activeObserver = obs;
      try {
        fn();
      } finally {
        activeObserver = prev;
      }
    },
  };
  try {
    obs.run();
  } catch (err) {
    obs.disposed = true;
    obs.cleanup();
    pendingEffects.delete(obs);
    throw err;
  }
  return function dispose() {
    obs.disposed = true;
    obs.cleanup();
    pendingEffects.delete(obs);
  };
}

export function computed(fn) {
  let value;
  let hasValue = false;
  let dirty = true;
  let computing = false;
  const subs = new Set();

  const node = {
    kind: "computed",
    version: 0,
    deps: new Set(),
    depVersions: new Map(),
    disposed: false,
    cleanup() {
      for (const depSet of node.deps) depSet.delete(node);
      node.deps.clear();
      node.depVersions.clear();
    },
    markDirty() {
      if (dirty || node.disposed) return;
      dirty = true;
      notifySubscribers(subs);
    },
    ensureFresh() {
      if (!dirty || node.disposed) return value;
      if (hasValue && !hasChangedDependency(node)) {
        dirty = false;
        return value;
      }
      return node.recompute();
    },
    recompute() {
      if (!dirty || node.disposed) return value;
      if (computing) throw new Error("SIGNAL_CYCLE_DETECTED: circular computed dependency");
      computing = true;
      node.cleanup();
      const prev = activeObserver;
      activeObserver = node;
      try {
        const nextVal = fn();
        if (!hasValue || !Object.is(nextVal, value)) {
          value = nextVal;
          hasValue = true;
          node.version += 1;
        }
        dirty = false;
      } finally {
        computing = false;
        activeObserver = prev;
      }
      return value;
    },
  };

  function read() {
    if (node.disposed) return value;
    if (dirty) node.ensureFresh();
    if (activeObserver && !activeObserver.disposed) {
      subs.add(activeObserver);
      activeObserver.deps.add(subs);
      if (activeObserver.depVersions) activeObserver.depVersions.set(node, node.version);
    }
    return value;
  }

  read.peek = () => (dirty && !node.disposed ? node.ensureFresh() : value);
  read.dispose = () => {
    node.disposed = true;
    node.cleanup();
    subs.clear();
  };
  return read;
}

export function batch(fn) {
  batchDepth++;
  try {
    return fn();
  } finally {
    batchDepth--;
    flushBatch();
  }
}

export function untrack(fn) {
  const prev = activeObserver;
  activeObserver = null;
  try {
    return fn();
  } finally {
    activeObserver = prev;
  }
}
