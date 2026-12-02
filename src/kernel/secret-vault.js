export function createSecretVault(initial = {}) {
  const store = new Map(Object.entries(initial));
  return Object.freeze({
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
}
