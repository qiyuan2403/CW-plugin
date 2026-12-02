export function createSecretVault(initial = {}) {
  const store = new Map(Object.entries(initial));
  return Object.freeze({
    set(key, value) {
      if (key === undefined || key === null || key === "") return;
      const k = String(key);
      if (value == null || value === "") store.delete(k);
      else store.set(k, String(value));
    },
    delete(key) {
      if (key !== undefined && key !== null && key !== "") store.delete(String(key));
    },
    has(key) {
      return store.has(String(key));
    },
    getInternal(key) {
      return store.get(String(key)) || "";
    },
    keys() {
      return Array.from(store.keys());
    },
    clear() {
      store.clear();
    },
  });
}
