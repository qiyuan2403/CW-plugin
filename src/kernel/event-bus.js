export function createEventBus() {
  const listeners = new Map();
  const hooks = new Map();

  function on(event, fn) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(fn);
    return () => listeners.get(event)?.delete(fn);
  }

  function emit(event, payload) {
    const set = listeners.get(event);
    if (!set) return;
    for (const fn of Array.from(set)) {
      try {
        fn(payload);
      } catch (_err) {}
    }
  }

  function addHook(name, fn, priority = 100) {
    if (!hooks.has(name)) hooks.set(name, []);
    const entry = { fn, priority };
    const list = hooks.get(name);
    list.push(entry);
    list.sort((a, b) => a.priority - b.priority);
    return () => {
      const idx = list.indexOf(entry);
      if (idx >= 0) list.splice(idx, 1);
    };
  }

  async function runHooks(name, ctx) {
    const list = hooks.get(name) || [];
    let current = ctx;
    for (const entry of list.slice()) {
      const res = await entry.fn(current);
      if (res !== undefined) current = res;
    }
    return current;
  }

  return Object.freeze({ on, emit, addHook, registerHook: addHook, runHooks });
}
