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

  async function runHooks(name, ctx) {
    let cur = ctx;
    for (const entry of (hooks.get(name) || []).slice()) {
      const res = await entry.fn(cur);
      if (res !== undefined) cur = res;
    }
    return cur;
  }

  return Object.freeze({ on, emit, addHook, registerHook: addHook, runHooks });
}
