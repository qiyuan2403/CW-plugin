export function createSecretVault(initial = {}) {
  const store = new Map();
  const api = Object.freeze({
    set(key, value) {
      if (key == null || key === "") return;
      if (value == null || value === "") store.delete(String(key));
      else store.set(String(key), String(value));
    },
    delete: (key) => { if (key != null && key !== "") store.delete(String(key)); },
    has: (key) => store.has(String(key)),
    getInternal: (key) => store.get(String(key)) || "",
    keys: () => [...store.keys()],
    clear: () => store.clear(),
  });
  for (const [k, v] of Object.entries(initial || {})) api.set(k, v);
  return api;
}
