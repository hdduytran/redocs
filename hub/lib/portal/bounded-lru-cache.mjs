// A Map with a size cap that evicts the least recently used entry. Enough for the hub's in-memory
// indexes: everything cached is derived from immutable versions on disk and can be rebuilt.

/**
 * @template V
 * @param {number} maxEntries
 */
export function createLruCache(maxEntries) {
  const map = new Map();
  return {
    get size() { return map.size; },
    /** @returns {V|undefined} */
    get(key) {
      if (!map.has(key)) return undefined;
      const value = map.get(key);
      map.delete(key);
      map.set(key, value);
      return value;
    },
    /** Cached value, or the result of `make()` stored under `key`. */
    getOrCreate(key, make) {
      const hit = this.get(key);
      if (hit !== undefined) return hit;
      const value = make();
      this.set(key, value);
      return value;
    },
    set(key, value) {
      map.delete(key);
      map.set(key, value);
      while (map.size > maxEntries) map.delete(map.keys().next().value);
    },
    /** Drop every key for which `test(key)` is true. */
    deleteWhere(test) {
      for (const key of [...map.keys()]) if (test(key)) map.delete(key);
    },
    clear: () => map.clear(),
  };
}
