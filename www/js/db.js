// IndexedDB storage for PAPER. Everything stays in this browser on this device.
const DB_NAME = 'paper';
const DB_VERSION = 1;
const STORES = {
  books: { keyPath: 'id' },        // metadata, progress, settings, cover blob
  files: { keyPath: 'id' },        // { id, blob } — the book itself
  annotations: { keyPath: 'id', index: 'bookId' },
  bookmarks: { keyPath: 'id', index: 'bookId' },
  collections: { keyPath: 'id' },
  sessions: { keyPath: 'id', index: 'bookId' },
  fonts: { keyPath: 'id' },        // imported fonts { id, name, blob, latin, bengali }
  kv: { keyPath: 'key' },          // app settings
};

let dbPromise = null;
function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const [name, def] of Object.entries(STORES)) {
        if (db.objectStoreNames.contains(name)) continue;
        const s = db.createObjectStore(name, { keyPath: def.keyPath });
        if (def.index) s.createIndex(def.index, def.index);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(store, mode, fn) {
  return open().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let result;
    Promise.resolve(fn(s)).then((r) => { result = r; });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}
const wrap = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

export const db = {
  get: (store, key) => tx(store, 'readonly', (s) => wrap(s.get(key))),
  all: (store) => tx(store, 'readonly', (s) => wrap(s.getAll())),
  byIndex: (store, index, value) => tx(store, 'readonly', (s) => wrap(s.index(index).getAll(value))),
  put: (store, value) => tx(store, 'readwrite', (s) => wrap(s.put(value))),
  del: (store, key) => tx(store, 'readwrite', (s) => wrap(s.delete(key))),
  async delWhere(store, index, value) {
    const items = await db.byIndex(store, index, value);
    await tx(store, 'readwrite', (s) => Promise.all(items.map((i) => wrap(s.delete(i.id)))));
  },
  async update(store, key, patch) {
    const cur = await db.get(store, key);
    if (!cur) return null;
    const next = { ...cur, ...(typeof patch === 'function' ? patch(cur) : patch) };
    await db.put(store, next);
    return next;
  },
};

export const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

/** Ask the browser not to evict the library when storage runs low (installed apps usually get this). */
export async function requestPersistence() {
  try { if (navigator.storage && navigator.storage.persist) return await navigator.storage.persist(); } catch (e) { /* ignore */ }
  return false;
}
