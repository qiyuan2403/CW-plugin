export function createEventBus() {
  const listeners = new Map(), hooks = new Map();

  function on(event, fn) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(fn);
    return () => listeners.get(event)?.delete(fn);
  }

  function emit(event, payload) {
    const set = listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) { try { fn(payload); } catch {} }
  }

  function addHook(name, fn, priority = 100) {
    if (!hooks.has(name)) hooks.set(name, []);
    const entry = { fn, priority }, list = hooks.get(name);
    list.push(entry);
    list.sort((a, b) => a.priority - b.priority);
    return () => { const idx = list.indexOf(entry); if (idx >= 0) list.splice(idx, 1); };
  }

  async function runHooks(name, ctx, { onBeforeInvoke, onAfterInvoke, onSyncAfterInvoke } = {}) {
    let cur = ctx;
    for (const entry of (hooks.get(name) || []).slice()) {
      let ret;
      onBeforeInvoke?.();
      try {
        try {
          ret = entry.fn(cur);
        } finally {
          onSyncAfterInvoke?.();
        }
        if (ret && typeof ret.then === "function") {
          ret = await ret;
        }
      } finally {
        onAfterInvoke?.();
      }
      if (ret !== undefined) cur = ret;
    }
    return cur;
  }

  const hasHooks = (name) => (hooks.get(name)?.length || 0) > 0;

  return Object.freeze({ on, emit, addHook, registerHook: addHook, hasHooks, runHooks });
}
